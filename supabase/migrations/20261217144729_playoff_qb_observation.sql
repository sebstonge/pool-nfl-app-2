-- After playoff_integrity. Extend the signed journal, not the regular calendar.
-- A playoff observation has an actual round FK and *no* regular week. No flag,
-- schedule, existing decision, starter or sporting record is changed on install.
begin;
set local lock_timeout = '3s';
set local statement_timeout = '30s';

alter table public.playoff_rounds add column qb_observation_opened_at timestamptz;
create function qb_observation.stamp_playoff_open() returns trigger
language plpgsql set search_path='' as $$
begin
  if new.status = 'open' and (tg_op = 'INSERT' or old.status = 'draft') then
    new.qb_observation_opened_at := clock_timestamp();
  elsif tg_op = 'UPDATE' then
    new.qb_observation_opened_at := old.qb_observation_opened_at;
  else
    new.qb_observation_opened_at := null;
  end if;
  return new;
end $$;
create trigger stamp_playoff_observation_open before insert or update on public.playoff_rounds
  for each row execute function qb_observation.stamp_playoff_open();

alter table qb_observation.runs
  add column playoff_round_id bigint references public.playoff_rounds(id),
  alter column week drop not null,
  add constraint observation_scope check ((week is null) = (playoff_round_id is not null));
create unique index qb_playoff_period on qb_observation.runs(playoff_round_id,period)
  where playoff_round_id is not null;
-- The run carries the round. Null weeks keep observations immutable per run
-- rather than overwriting a previously signed signal after the first kickoff.
alter table qb_observation.entries alter column week drop not null;
create unique index qb_playoff_entry on qb_observation.entries(run_id,team) where week is null;

alter table qb_observation.regular_qb_manual_decisions
  add column playoff_game_id bigint references public.playoff_games(id),
  alter column week drop not null, alter column game_id drop not null,
  add constraint decision_scope check (
    (game_id is not null and week is not null and playoff_game_id is null) or
    (game_id is null and week is null and playoff_game_id is not null)
  );

create function qb_observation.playoff_context()
returns table (season integer, revision bigint, round_id bigint, round_key text, round_name text,
  opened_at timestamptz, first_kickoff_at timestamptz, event_ids text[], event_teams jsonb, can_check boolean)
language sql stable set search_path='' as $$
  with active as (
    select s.current_season, s.revision, r.id, r.round_key, r.round_name, r.status,
      r.qb_observation_opened_at as opened_at, count(*) over () as n
    from public.settings s join public.playoff_rounds r on r.season = s.current_season
    where s.id=1 and s.phase='playoffs' and not s.regular_writes_paused
      and r.status in ('open','locked','scored')
  ), games as (
    select g.*, qb_observation.regular_team_abbr(a.espn_abbr) as away,
      qb_observation.regular_team_abbr(h.espn_abbr) as home
    from public.playoff_games g join active r on r.id=g.round_id
    left join public.teams h on h.id=qb_observation.regular_team_id(g.home_team)
    left join public.teams a on a.id=qb_observation.regular_team_id(g.away_team)
  ), calendar as (
    select count(*) as count, min(game_date) as first_at,
      array_agg(external_game_id order by external_game_id) as ids,
      jsonb_object_agg(external_game_id, jsonb_build_array(away,home))
        filter(where external_game_id is not null) as teams,
      bool_and(isfinite(game_date) and external_game_id ~ '^[0-9]{1,18}$'
        and qb_observation.source_team(home) and qb_observation.source_team(away)
        and game_status is not distinct from 'pre' and home_score is null and away_score is null)
        and count(game_date)=count(*) and count(distinct external_game_id)=count(*)
        and (select count(distinct v.team) from games g
          cross join lateral (values(g.home),(g.away)) v(team))=count(*)*2 as pristine
    from games
  )
  select r.current_season, r.revision, r.id, r.round_key, r.round_name, r.opened_at,
    least(c.first_at,proof.deadline), c.ids, c.teams,
    coalesce(r.status='open' and c.pristine and r.opened_at <= statement_timestamp()
      and statement_timestamp()<least(c.first_at,proof.deadline),false)
  from active r cross join calendar c
  cross join lateral (
    select min(o.first_kickoff_at) deadline from qb_observation.runs o
    where o.playoff_round_id=r.id and o.observed_at is not null
  ) proof
  where r.n=1 and r.opened_at is not null and c.count = case r.round_key
    when 'wild_card' then 6 when 'divisional' then 4 when 'conference' then 2 when 'super_bowl' then 1 end
$$;

create function qb_observation.playoff_baseline(p_season integer, p_teams jsonb)
returns jsonb language sql stable set search_path='' as $$
  select coalesce(jsonb_object_agg(b.key,b.value),'{}')
  from jsonb_each(qb_observation.baseline(p_season,null)) b
  where exists(select 1 from jsonb_each(p_teams) f where f.value ? b.key)
$$;

-- Preserve the 24h source budget globally, even when a new round opens.
-- Do not import a week or a previous round's signals/absence episodes.
create function qb_observation.playoff_source_state(p_round_id bigint)
returns jsonb language sql stable set search_path='' as $$
  select source_state from qb_observation.runs where playoff_round_id=p_round_id
    and source_state is not null order by dispatched_at desc limit 1
$$;

create or replace function qb_observation.latest_source_state(p_season integer) returns jsonb
language sql stable set search_path = '' as $$
  select r.source_state from qb_observation.runs r
  where r.season=p_season and r.playoff_round_id is null and r.source_state is not null
  order by r.observed_at desc, r.dispatched_at desc, r.run_id desc limit 1
$$;

-- The existing HMAC, replay, size, global advisory lock and report timeout
-- checks of qb_observer_exchange remain the sole worker entry point.
alter function qb_observation.claim_push() rename to claim_regular_push;
create function qb_observation.claim_push() returns jsonb
language plpgsql set search_path='' set lock_timeout='750ms' as $$
declare
  c record;
  v_now timestamptz;
  v_period integer;
  v_allowed boolean;
  v_backoff jsonb;
  v_run qb_observation.runs;
begin
  if not exists(select 1 from public.settings where id=1 and phase='playoffs') then
    return qb_observation.claim_regular_push();
  end if;
  if not exists(select 1 from qb_observation.transport_control where singleton and dispatch_enabled) then
    return jsonb_build_object('status','inactive');
  end if;
  perform pg_advisory_xact_lock(20260924,(select current_season from public.settings where id=1));
  lock table public.qbs,public.teams,public.playoff_rounds,public.playoff_games in share mode;
  perform 1 from public.settings where id=1 for share;
  select * into c from qb_observation.playoff_context();
  if not found or not c.can_check then return jsonb_build_object('status','outside_window'); end if;

  update qb_observation.runs set status='response_failed', reason='report_missing', harvested_at=clock_timestamp()
    where status='pending' and request_id is null and dispatched_at < clock_timestamp()-interval '2 minutes';
  select coalesce(jsonb_object_agg(origin,qb_observation.iso(retry_at)),'{}') into v_backoff
    from qb_observation.origin_backoff where retry_at>clock_timestamp();
  v_now:=clock_timestamp();
  if v_now>=c.first_kickoff_at then return jsonb_build_object('status','outside_window'); end if;
  v_period:=floor(extract(epoch from v_now-c.opened_at)/7200)::integer;
  if exists(select 1 from qb_observation.runs r where r.playoff_round_id=c.round_id
            and (r.period=v_period or r.status='pending')) then
    return jsonb_build_object('status','already_dispatched');
  end if;
  v_allowed:=not exists(select 1 from qb_observation.runs
    where sleeper_requested_at>v_now-interval '24 hours'
       or qb_observation.parse_iso(source_state->'sleeper'->>'attemptedAt')>v_now-interval '24 hours');
  insert into qb_observation.runs (season,playoff_round_id,revision,opened_at,period,first_kickoff_at,
    dispatched_at,status,event_ids,baseline,sleeper_requested_at)
  values(c.season,c.round_id,c.revision,c.opened_at,v_period,c.first_kickoff_at,v_now,'pending',
    c.event_ids,qb_observation.playoff_baseline(c.season,c.event_teams),case when v_allowed then v_now end)
  returning * into v_run;
  return jsonb_build_object('status','claimed','payload',jsonb_build_object(
    'runId',v_run.run_id,'season',c.season,'revision',c.revision,
    'round',jsonb_build_object('id',c.round_id,'key',c.round_key,'teams',c.event_teams),
    'openedAt',qb_observation.iso(c.opened_at),'dispatchedAt',qb_observation.iso(v_now),
    'firstKickoffAt',qb_observation.iso(c.first_kickoff_at),'eventIds',c.event_ids,
    'baseline',v_run.baseline,'seenUrls','[]'::jsonb,'retryAfterByOrigin',v_backoff,
    'sourceState',qb_observation.playoff_source_state(c.round_id),'allowSleeperFetch',v_allowed));
end $$;

alter function qb_observation.harvest(qb_observation.runs,jsonb,timestamptz,integer) rename to journal_report;
create function qb_observation.harvest(
  p_run qb_observation.runs, p_body jsonb, p_worker_started_at timestamptz, p_http_status integer
) returns void language plpgsql set search_path='' as $$
declare
  c record;
  v_current jsonb;
  v_stale text[];
  v_run qb_observation.runs;
  v_state jsonb;
begin
  if p_run.playoff_round_id is null then
    if p_body ?| array['roundId','roundKey'] then raise exception 'Invalid scope' using errcode='22023'; end if;
    perform qb_observation.journal_report(p_run,p_body,p_worker_started_at,p_http_status);
    return;
  end if;
  if p_body ? 'week' or p_body->'roundId' is distinct from to_jsonb(p_run.playoff_round_id)
    or not exists(select 1 from public.playoff_rounds r where r.id=p_run.playoff_round_id
      and r.season=p_run.season and p_body->>'roundKey'=r.round_key)
    or exists(select 1 from jsonb_array_elements(p_body->'decisions') d
      where d->>'team' is null or not exists(
        select 1 from public.playoff_games g where g.round_id=p_run.playoff_round_id
          and g.external_game_id=d->'match'->>'id'
          and qb_observation.regular_team_id(d->>'team') in
            (qb_observation.regular_team_id(g.home_team),qb_observation.regular_team_id(g.away_team))
          and qb_observation.regular_team_id(d->'match'->>'opponent') in
            (qb_observation.regular_team_id(g.home_team),qb_observation.regular_team_id(g.away_team))
      )) then raise exception 'Invalid round' using errcode='22023'; end if;
  perform pg_advisory_xact_lock(20260924,p_run.season);
  lock table public.qbs,public.teams,public.playoff_rounds,public.playoff_games in share mode;
  perform 1 from public.settings where id=1 for share;
  -- The common journal validates signed facts and backoff. Authorize the private
  -- cache separately under the round lock. Null weeks cannot target regular offers.
  perform qb_observation.journal_report(p_run,p_body-'sourceState',p_worker_started_at,p_http_status);
  select * into strict v_run from qb_observation.runs where run_id=p_run.run_id for update;
  select * into c from qb_observation.playoff_context();
  if not found or not c.can_check or c.round_id<>p_run.playoff_round_id or c.season<>p_run.season
    or c.revision<>p_run.revision or c.opened_at<>p_run.opened_at or c.event_ids<>p_run.event_ids
    or v_run.status<>'completed' or v_run.observed_at<p_run.opened_at
    or v_run.observed_at>=least(c.first_kickoff_at,v_run.first_kickoff_at)
    or clock_timestamp()>=least(c.first_kickoff_at,v_run.first_kickoff_at)
    or p_body->'sourceState' is null then return; end if;
  v_current:=qb_observation.playoff_baseline(c.season,c.event_teams);
  select coalesce(array_agg(b.key),'{}') into v_stale from jsonb_each(p_run.baseline) b
    where v_current->b.key->>'id' is distinct from b.value->>'id';
  v_state:=qb_observation.normalize_source_state(p_body->'sourceState',v_run.observed_at,
    qb_observation.playoff_source_state(c.round_id),p_run.opened_at,p_run.baseline,true,v_stale);
  if exists(select 1 from jsonb_array_elements(v_state->'signals') s
    where not exists(select 1 from jsonb_each(c.event_teams) f where f.value ? (s->>'team'))) then
    raise exception 'Signal outside round' using errcode='22023';
  end if;
  if clock_timestamp()<least(c.first_kickoff_at,v_run.first_kickoff_at) then
    update qb_observation.runs set source_state=v_state,harvested_at=clock_timestamp() where run_id=p_run.run_id;
  end if;
end $$;

-- Reuse the regular evidence comparator, including absence episode timestamps
-- and legacy confirmations. A round decision belongs to an actual playoff game.
create or replace function qb_observation.regular_qb_resolved_signal(p_entry qb_observation.entries)
returns text language sql stable set search_path = '' as $$
  with last_review as (
    select d.*
    from qb_observation.regular_qb_manual_decisions d
    where d.season = p_entry.season and (
        (d.week=p_entry.week and exists(select 1 from public.games g
          where g.id=d.game_id and g.external_game_id=p_entry.event_id))
        or (d.week is null and p_entry.week is null and exists(
          select 1 from public.playoff_games g
          join qb_observation.runs r on r.playoff_round_id=g.round_id
          where g.id=d.playoff_game_id and g.external_game_id=p_entry.event_id and r.run_id=p_entry.run_id))
      )
      and d.team_id = qb_observation.regular_team_id(p_entry.team)
    order by (d.entry_id = p_entry.id and d.run_id = p_entry.run_id) desc,
      d.confirmed_at desc, d.entry_id, d.run_id
    limit 1
  )
  select case when d.previous_athlete_id = d.athlete_id then 'maintained' else 'confirmed' end
  from last_review d
  join qb_observation.entries old_entry on old_entry.id = d.entry_id
  join qb_observation.runs previous on previous.run_id = d.run_id
  join qb_observation.runs current on current.run_id = p_entry.run_id
  cross join lateral (values (
    qb_observation.regular_qb_signal_evidence(p_entry.decision, current.source_state, p_entry.team, d.athlete_id)
  )) latest(facts)
  cross join lateral (values (coalesce(d.signal_evidence,
    qb_observation.regular_qb_signal_evidence(p_entry.decision, previous.source_state, p_entry.team, d.athlete_id)
  ))) reviewed(facts)
  where (d.entry_id = p_entry.id and d.run_id = p_entry.run_id) or (
    -- A decision has authority only while the named QB is the current baseline.
    d.athlete_id = p_entry.decision->'previousQB'->>'id'
    and (latest.facts->>'availability')::integer <= (reviewed.facts->>'availability')::integer
    and not coalesce(qb_observation.parse_iso(latest.facts->>'absence_since') > coalesce(
      qb_observation.parse_iso(reviewed.facts->>'absence_since'),
      qb_observation.parse_iso(previous.source_state->>'observedAt'),
      d.confirmed_at
    ), false)
    and case when d.signal_evidence is null then
      qb_observation.stable_structured_qb_key(old_entry.source_key)
        = qb_observation.stable_structured_qb_key(p_entry.source_key)
      or (
        -- A legacy swap changes the key even when the collector only repeats
        -- the outgoing QB's same signed, sticky absence on the new baseline.
        d.previous_athlete_id <> d.athlete_id
        and p_entry.decision->>'reason' = 'sleeper_return_review'
        and p_entry.decision->'newQB'->>'id' is null
        and qb_observation.regular_qb_absence_since(previous.source_state, p_entry.team, d.previous_athlete_id)
          = qb_observation.regular_qb_absence_since(current.source_state, p_entry.team, d.previous_athlete_id)
      )
    else
      (not (latest.facts->>'conflict')::boolean or (reviewed.facts->>'conflict')::boolean)
      and (
        latest.facts->>'candidate' is null or (
          latest.facts->>'candidate' = reviewed.facts->>'candidate'
          and (latest.facts->>'candidate_strength')::integer <= (reviewed.facts->>'candidate_strength')::integer
        )
      )
    end
  )
$$;

-- The current catalogue row is a slot. Never reserve it for a participant.
create function qb_observation.playoff_slots(p_round_id bigint)
returns table(team_id uuid, game_id bigint, external_game_id text, abbr text, team_name text,
  qb_id uuid, qb_name text, athlete_id text, review_state text)
language sql stable set search_path='' set timezone='UTC' as $$
  select t.id,g.id,g.external_game_id,qb_observation.regular_team_abbr(t.espn_abbr),t.name,
    q.id,q.name,q.espn_athlete_id,
    encode(sha256(convert_to(jsonb_build_array(
      c.season,c.revision,c.round_id,c.opened_at,c.first_kickoff_at,c.event_ids,
      g.id,g.xmin::text,t.id,t.xmin::text,q.id,q.xmin::text,q.espn_athlete_id,
      (select cfg.xmin::text from qb_observation.regular_menu_config cfg where singleton),
      (select max(d.confirmed_at) from qb_observation.regular_qb_manual_decisions d
        where d.playoff_game_id=g.id and d.team_id=t.id)
    )::text,'UTF8')),'hex')
  from qb_observation.playoff_context() c join public.playoff_games g on g.round_id=c.round_id
  join public.teams t on t.id in (qb_observation.regular_team_id(g.home_team),qb_observation.regular_team_id(g.away_team))
  left join public.qbs q on q.catalogue_team_id=t.id and q.active and q.is_active_starter
    and q.espn_athlete_id ~ '^[0-9]{1,18}$' and q.name ~ '[^[:space:]]'
  where c.round_id=p_round_id
$$;

create function qb_observation.playoff_projection(e qb_observation.entries)
returns boolean language sql stable set search_path='' as $$
  select e.week is null and e.dismissed_at is null and e.decision->>'status'='ambiguous'
    and qb_observation.regular_qb_resolved_signal(e) is null
    and exists(
      select 1 from qb_observation.playoff_context() c
      join qb_observation.runs r on r.playoff_round_id=c.round_id and r.run_id=e.run_id
      join public.playoff_games g on g.round_id=c.round_id and g.external_game_id=e.event_id
      where c.can_check and r.season=c.season and r.revision=c.revision and r.event_ids=c.event_ids
        and r.opened_at=c.opened_at and r.status='completed' and r.harvested_at<c.first_kickoff_at
        and r.observed_at>=c.opened_at and r.observed_at<c.first_kickoff_at
        and r.observed_at>statement_timestamp()-interval '3 hours'
        and exists(select 1 from jsonb_to_recordset(r.source_state->'signals') s(team text,key text)
          where s.team=e.team and split_part(s.key,':',1) in ('review','exclude')
            and split_part(s.key,':',2)=e.decision->>'reason')
        and not exists(select 1 from qb_observation.runs n where n.playoff_round_id=c.round_id
          and n.status='completed' and n.dispatched_at>r.dispatched_at)
    )
$$;

-- Restrict each journal to the current mode and keep the latest occurrence
-- per signal. In-flight telemetry never creates a fresh actionable entry.
create or replace function public.read_qb_observation_log(p_limit integer default 20) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_playoffs boolean := exists(select 1 from public.settings where id=1 and phase='playoffs');
  v_limit integer := least(greatest(coalesce(p_limit, 20), 1), 100);
begin
  if not exists (select 1 from public.users u where u.id = (select auth.uid()) and u.is_admin is true) then
    raise exception 'Administrator required' using errcode = '42501';
  end if;
  return jsonb_build_object(
    'runs', coalesce((
      select jsonb_agg(jsonb_build_object(
        'roundId',r.playoff_round_id, 'roundName', pr.round_name, 'runId', r.run_id, 'season', r.season, 'week', r.week, 'revision', r.revision,
        'openedAt', qb_observation.iso(r.opened_at), 'firstKickoffAt', qb_observation.iso(r.first_kickoff_at),
        'dispatchedAt', qb_observation.iso(r.dispatched_at), 'observedAt', qb_observation.iso(r.observed_at),
        'harvestedAt', qb_observation.iso(r.harvested_at), 'status', r.status, 'reason', r.reason,
        'errors', r.errors, 'counts', r.counts, 'httpRequests', r.http_requests, 'httpStatus', r.http_status,
        'sourceState', r.source_state
      ) order by r.dispatched_at desc, r.run_id)
      from (select * from qb_observation.runs where (playoff_round_id is not null)=v_playoffs
        order by dispatched_at desc, run_id limit v_limit) r
      left join public.playoff_rounds pr on pr.id=r.playoff_round_id
    ), '[]'),
    'entries', coalesce((
      select jsonb_agg(e.decision || jsonb_build_object(
        'entryId', e.id, 'dismissedAt', qb_observation.iso(e.dismissed_at),
        'roundId',r.playoff_round_id,'roundName',pr.round_name,
        'currentSignal',coalesce(case when v_playoffs then qb_observation.playoff_projection(e)
          else qb_observation.current_projection(e) end,false),
        'runId', e.run_id, 'season', e.season, 'week', e.week, 'revision', r.revision,
        'firstDetectedAt', qb_observation.iso(e.first_detected_at), 'lastDetectedAt', qb_observation.iso(e.last_detected_at),
        'proposalEligible', e.scoped_before_freeze and e.decision->>'status' = 'proposed' and not exists (
          select 1 from qb_observation.entries newer
          where newer.season = e.season and newer.week = e.week and newer.team = e.team and newer.event_id = e.event_id
            and newer.url <> e.url and newer.scoped_before_freeze
            and (newer.published_at > e.published_at or (newer.published_at = e.published_at and (
              newer.decision->>'espnAthleteId' is distinct from e.decision->>'espnAthleteId'
              or newer.decision->>'status' = 'ambiguous' or newer.url < e.url
            )))
        )
      ) order by e.first_detected_at desc, e.season desc, e.week desc, e.url)
      from (
        select latest.* from (
          select distinct on (x.season,x.week,o.playoff_round_id,x.source_key) x.*
          from qb_observation.entries x join qb_observation.runs o on o.run_id=x.run_id
          where (o.playoff_round_id is not null)=v_playoffs
          order by x.season,x.week,o.playoff_round_id,x.source_key,o.dispatched_at desc
        ) latest order by first_detected_at desc,season desc,week desc,url limit v_limit
      ) e join qb_observation.runs r using (run_id)
      left join public.playoff_rounds pr on pr.id=r.playoff_round_id
    ), '[]')
  );
end
$$;

-- Keep the Admin session and server-side ESPN checks on the same endpoint.
-- The active mode comes exclusively from settings, never from the client.
create or replace function public.read_regular_qb_menu_admin() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_context record;
  v_config qb_observation.regular_menu_config;
  v_manual boolean;
begin
  if not exists (select 1 from public.users where id = (select auth.uid()) and is_admin) then
    raise exception 'Administrator required' using errcode = '42501';
  end if;
  select * into v_config from qb_observation.regular_menu_config;
  if exists(select 1 from public.settings where id=1 and phase='playoffs') then
    select * into v_context from qb_observation.playoff_context();
    v_manual := coalesce(v_config.manual_admin_enabled and not v_config.enabled and not v_config.automation_enabled,false);
    return jsonb_build_object('enabled',false,'season',v_context.season,'week',null,'open',false,
      'roundId',v_context.round_id,'roundName',v_context.round_name,
      'manualEnabled',v_manual,'manualOpen',v_manual and coalesce(v_context.can_check,false),
      'canCheck',coalesce(v_context.can_check,false),'firstKickoffAt',qb_observation.iso(v_context.first_kickoff_at),
      'reviewed',coalesce((
        select jsonb_agg(jsonb_build_object('entryId',e.id,'runId',e.run_id,'outcome',review.outcome))
        from qb_observation.entries e join qb_observation.runs r using(run_id)
        cross join lateral (values(qb_observation.regular_qb_resolved_signal(e))) review(outcome)
        where r.playoff_round_id=v_context.round_id and review.outcome is not null
      ),'[]'::jsonb),
      'teams',coalesce((
        select jsonb_agg(jsonb_build_object(
          'abbr',t.abbr,'name',t.team_name,'qbId',t.qb_id,'qbName',t.qb_name,'qbEspnId',t.athlete_id,
          'available',t.qb_id is not null,'reserved',false,
          'reviewState',case when v_manual and v_context.can_check and t.qb_id is not null then t.review_state end
        ) order by t.team_name) from qb_observation.playoff_slots(v_context.round_id) t
      ),'[]'::jsonb));
  end if;
  select * into v_context from qb_observation.regular_menu_context();
  v_manual := coalesce(v_config.manual_admin_enabled and not v_config.enabled and not v_config.automation_enabled, false);
  return jsonb_build_object('enabled', coalesce(v_config.enabled, false), 'season', v_context.season,
    'week', v_context.week, 'open', coalesce(v_config.enabled and v_context.can_change, false),
    'manualEnabled', v_manual,
    'manualOpen', v_manual and coalesce(v_context.can_change, false),
    'reviewed', coalesce((
      select jsonb_agg(jsonb_build_object('entryId', e.id, 'runId', e.run_id, 'outcome', review.outcome))
      from qb_observation.entries e
      cross join lateral (values (qb_observation.regular_qb_resolved_signal(e))) review(outcome)
      where e.season = v_context.season and e.week = v_context.week and review.outcome is not null
    ), '[]'::jsonb),
    'canCheck', coalesce(v_context.can_check, false),
    'firstKickoffAt', qb_observation.iso(v_context.first_kickoff_at), 'teams', coalesce((
      select jsonb_agg(jsonb_build_object(
        'abbr', c.abbr, 'name', c.team_name, 'qbId', c.qb_id, 'qbName', c.qb_name, 'qbEspnId', c.athlete_id,
        'available', c.qb_id is not null and not c.reserved, 'reserved', c.reserved,
        'reviewState', case when v_manual and v_context.can_change and c.qb_id is not null
          then qb_observation.regular_qb_review_state(v_context.season, v_context.week, v_context.revision,
            v_context.first_kickoff_at, c.team_id, c.game_id, c.qb_id, c.athlete_id, c.reserved) end
      ) order by c.team_name)
      from (
        select team_id, game_id, abbr, team_name, qb_id, qb_name, athlete_id, reserved
        from qb_observation.regular_menu_choices(v_context.season, v_context.week)
        where v_config.enabled
        union all
        select team_id, game_id, abbr, team_name, qb_id, qb_name, athlete_id, reserved
        from qb_observation.regular_qb_catalog_choices(v_context.season, v_context.week)
        where not coalesce(v_config.enabled, false)
      ) c
    ), '[]'::jsonb));
end
$$;

create or replace function public.manage_regular_qb_recommendation(
  p_actor_id uuid, p_selection text, p_entry_id uuid, p_run_id uuid, p_expected_state text,
  p_team text, p_confirmed boolean, p_athlete_id text, p_athlete_name text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_config qb_observation.regular_menu_config;
  v_round_id bigint;
  v_week integer;
  v_regular_game uuid;
  v_playoff_game bigint;
  v_context record;
  v_choice record;
  v_entry qb_observation.entries;
  v_previous public.qbs;
  v_target public.qbs;
  v_duplicate_id uuid;
  v_team text := qb_observation.regular_team_abbr(p_team);
  v_outcome text;
  v_stale constant text := 'Recommandation QB périmée. Rafraîchis la page.';
begin
  if not exists (select 1 from public.users where id = p_actor_id and is_admin) then
    raise exception 'Administrator required' using errcode = '42501';
  end if;
  if p_confirmed is distinct from true or p_selection is null or p_selection not in ('current','suggested','other')
    or p_entry_id is null or p_run_id is null or coalesce(p_expected_state,'') !~ '^[0-9a-f]{64}$'
    or not qb_observation.source_team(v_team)
    or (p_selection = 'current' and (p_athlete_id is not null or p_athlete_name is not null))
    or (p_selection <> 'current' and (coalesce(p_athlete_id,'') !~ '^[0-9]{1,18}$'
      or coalesce(p_athlete_name,'') !~ '[^[:space:]]' or length(p_athlete_name) > 120)) then
    raise exception 'Confirmation et identité QB valides requises' using errcode = '22023';
  end if;

  select playoff_round_id into v_round_id from qb_observation.runs where run_id=p_run_id;
  if v_round_id is not null then
    perform pg_advisory_xact_lock(20260924,(select season from public.playoff_rounds where id=v_round_id));
    lock table public.qb_picks in share mode;
    lock table public.qbs in share row exclusive mode;
    lock table public.teams,public.playoff_rounds,public.playoff_games,
      public.playoff_qb_picks,public.playoff_round_results in share mode;
    perform 1 from public.settings where id=1 for share;
    perform 1 from public.users where id=p_actor_id and is_admin for share;
    if not found then raise exception 'Administrator required' using errcode='42501'; end if;
    select * into v_config from qb_observation.regular_menu_config for share;
    if not coalesce(v_config.manual_admin_enabled and not v_config.enabled and not v_config.automation_enabled,false) then
      raise exception 'Actions manuelles QB désactivées' using errcode='42501';
    end if;
    select * into v_context from qb_observation.playoff_context();
    if not found or v_context.round_id<>v_round_id or not v_context.can_check then
      raise exception '%',v_stale using errcode='40001';
    end if;
    select e.* into v_entry from qb_observation.entries e
      where e.id=p_entry_id and e.run_id=p_run_id and e.team=v_team
        and qb_observation.playoff_projection(e) for update;
    if not found then raise exception '%',v_stale using errcode='40001'; end if;
    select * into v_choice from qb_observation.playoff_slots(v_round_id) c
      where c.abbr=v_team and c.qb_id is not null and c.external_game_id=v_entry.event_id;
    if not found or v_choice.review_state is distinct from p_expected_state
      or v_entry.decision->'previousQB'->>'id' is distinct from v_choice.athlete_id
      or v_entry.decision->'previousQB'->>'name' is distinct from btrim(v_choice.qb_name) then
      raise exception '%',v_stale using errcode='40001';
    end if;
    v_playoff_game:=v_choice.game_id;
  else
    -- Match publication and lifecycle's sources-before-settings order. Take
    -- the picks table before qbs so an in-flight snapshot either commits first
    -- or sees the new starter. Do not add an advisory lock before these tables.
    lock table public.games in share mode;
    lock table public.qb_picks in share mode;
    lock table public.qbs in share row exclusive mode;
    lock table public.teams in share mode;
    lock table public.playoff_qb_picks, public.playoff_round_results in share mode;
    select * into v_config from qb_observation.regular_menu_config for share;
    if not coalesce(v_config.manual_admin_enabled and not v_config.enabled and not v_config.automation_enabled, false) then
      raise exception 'Actions manuelles QB désactivées' using errcode = '42501';
    end if;

    select * into v_entry from qb_observation.entries where id = p_entry_id;
    if not found or v_entry.run_id is distinct from p_run_id or v_entry.team is distinct from v_team then
      raise exception '%', v_stale using errcode = '40001';
    end if;
    perform pg_advisory_xact_lock(1654741114, v_entry.season * 100 + v_entry.week);
    perform 1 from public.settings where id = 1 for share;
    perform 1 from public.users where id = p_actor_id and is_admin for share;
    if not found then
      raise exception 'Administrator required' using errcode = '42501';
    end if;
    perform 1 from public.qb_selection_weeks where season = v_entry.season and week = v_entry.week for share;
    perform 1 from qb_observation.regular_menu_reservations r where r.season = v_entry.season and r.week = v_entry.week
      order by r.team_id for share;

    select * into v_context from qb_observation.regular_menu_context();
    if not coalesce(v_context.can_change, false)
      or v_context.season is distinct from v_entry.season or v_context.week is distinct from v_entry.week
      or qb_observation.regular_menu_frozen(v_entry.season, v_entry.week, v_context.first_kickoff_at) then
      raise exception '%', v_stale using errcode = '40001';
    end if;

    select e.* into v_entry from qb_observation.entries e
      join qb_observation.runs r on r.run_id = e.run_id
      cross join qb_observation.calendar(v_context.season, v_context.week) cal
      where e.id = p_entry_id and r.run_id = p_run_id and e.team = v_team and qb_observation.current_projection(e)
        and r.event_ids = cal.event_ids and r.observed_at > clock_timestamp() - interval '3 hours'
        and e.first_detected_at < v_context.first_kickoff_at and e.decision->>'status' = 'ambiguous'
      for update of e;
    if not found then
      raise exception '%', v_stale using errcode = '40001';
    end if;

    select c.* into v_choice from qb_observation.regular_qb_catalog_choices(v_context.season,v_context.week) c
      join public.games g on g.id = c.game_id and g.external_game_id = v_entry.event_id
      where c.abbr = v_team and c.qb_id is not null;
    if not found or v_entry.decision->'previousQB'->>'id' is distinct from v_choice.athlete_id
      or v_entry.decision->'previousQB'->>'name' is distinct from btrim(v_choice.qb_name)
      or p_expected_state is distinct from qb_observation.regular_qb_review_state(
        v_context.season, v_context.week, v_context.revision, v_context.first_kickoff_at,
        v_choice.team_id, v_choice.game_id, v_choice.qb_id, v_choice.athlete_id, v_choice.reserved
      ) then
      raise exception '%', v_stale using errcode = '40001';
    end if;

    v_week:=v_context.week;
    v_regular_game:=v_choice.game_id;
  end if;

  select * into strict v_previous from public.qbs q where q.id = v_choice.qb_id;
  v_target := v_previous;
  if p_selection <> 'current' then
    if p_selection = 'suggested' and (
      v_entry.decision->>'reason' = 'source_conflict'
      or (v_entry.decision->>'reason' = 'source_missing' and (
        coalesce(v_entry.decision->>'title','') not in (
          'Titulaire projeté selon nflverse', 'Dernier titulaire connu selon nflverse'
        )
        or v_entry.url is distinct from 'https://github.com/nflverse/nflverse-data/releases/download/schedules/games.csv.gz'
      ))
      or v_entry.decision->'newQB'->>'id' is distinct from p_athlete_id
      or v_entry.decision->>'espnAthleteId' is distinct from p_athlete_id
      or regexp_replace(lower(v_entry.decision->'newQB'->>'name'),'[^a-z0-9]','','g') is distinct from
        regexp_replace(lower(p_athlete_name),'[^a-z0-9]','','g')
    ) then
      raise exception '%', v_stale using errcode = '40001';
    end if;
    if p_athlete_id is distinct from v_previous.espn_athlete_id then
      select q.id into v_duplicate_id from public.qbs q
        where q.id <> v_previous.id and q.espn_athlete_id = p_athlete_id;
      -- Regular results use the immutable selected/actual athlete snapshots.
      -- Older playoff rows without complete snapshots must still block a swap.
      if exists (
        select 1 from public.qb_picks p where p.qb_id = v_previous.id
          and (coalesce(p.selected_espn_athlete_id,'') !~ '^[0-9]{1,18}$'
            or coalesce(p.selected_qb_name,'') !~ '[^[:space:]]'
            or coalesce(p.selected_team,'') !~ '[^[:space:]]')
      ) then
        raise exception 'Une sélection historique de cette fiche QB n’a pas d’identité complète.'
          using errcode = '23514';
      end if;
      if exists (select 1 from public.playoff_qb_picks p where p.qb_id = v_previous.id
          and (coalesce(p.selected_espn_athlete_id,'') !~ '^[0-9]{1,18}$'
            or coalesce(p.selected_qb_name,'') !~ '[^[:space:]]'
            or coalesce(p.selected_team,'') !~ '[^[:space:]]'))
        or exists (select 1 from public.playoff_round_results r where r.selected_qb_id = v_previous.id and (
          coalesce(r.qb_result->>'actual_espn_athlete_id','') !~ '^[0-9]{1,18}$'
          or coalesce(r.qb_result->>'actual_qb_name','') !~ '[^[:space:]]'
          or not exists(select 1 from public.playoff_qb_picks p where p.qb_id=r.selected_qb_id
            and p.round_id=r.round_id and p.user_id=r.user_id
            and p.selected_espn_athlete_id=r.qb_result->>'selected_espn_athlete_id'))) then
        raise exception 'Cette fiche QB est utilisée par l’historique des séries.' using errcode = '23514';
      end if;
    end if;
  end if;

  if clock_timestamp() >= least(v_context.first_kickoff_at, v_entry.last_detected_at + interval '3 hours')
    or (v_round_id is null and qb_observation.regular_menu_frozen(v_entry.season, v_entry.week, v_context.first_kickoff_at)) then
    raise exception '%', v_stale using errcode = '40001';
  end if;

  -- The UUID and team still represent the same offer. Changing its
  -- athlete can never free an already-reserved team or rewrite a snapshot.
  if p_selection <> 'current' and p_athlete_id is distinct from v_previous.espn_athlete_id then
    if v_duplicate_id is not null and v_round_id is not null then
      raise exception 'Identité ESPN déjà affectée à une autre équipe.' using errcode='23514';
    end if;
    if v_duplicate_id is not null then
      perform qb_observation.remove_unreferenced_qb_duplicate(v_duplicate_id, v_choice.team_id);
    end if;
    update public.qbs set name = btrim(p_athlete_name), espn_athlete_id = p_athlete_id
      where id = v_previous.id returning * into strict v_target;
    v_outcome := 'confirmed';
  else
    v_outcome := 'maintained';
  end if;

  insert into qb_observation.regular_qb_manual_decisions
    (entry_id, run_id, season, week, team_id, game_id, playoff_game_id, actor_id, selection,
      previous_athlete_id, previous_qb_name, qb_id, athlete_id, qb_name, confirmed_at)
  values
    (v_entry.id, v_entry.run_id, v_context.season, v_week, v_choice.team_id, v_regular_game, v_playoff_game,
      p_actor_id, p_selection, v_previous.espn_athlete_id, v_previous.name,
      v_target.id, v_target.espn_athlete_id, v_target.name, clock_timestamp());
  return jsonb_build_object('season', v_context.season, 'week', v_week, 'team', v_team,
    'selection', p_selection, 'qbId', v_target.id, 'qbName', v_target.name,
    'espnAthleteId', v_target.espn_athlete_id, 'outcome', v_outcome);
end
$$;

-- Recheck the wall clock when a blocked transaction finally commits.
create function qb_observation.guard_playoff_observation_freeze() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  if not exists(
    select 1 from qb_observation.runs r join qb_observation.playoff_context() c
      on c.round_id=r.playoff_round_id and r.revision=c.revision
    where r.run_id=new.run_id and c.can_check
      and clock_timestamp()<least(c.first_kickoff_at,r.first_kickoff_at,r.observed_at+interval '3 hours')
  ) then raise exception 'Gel des recommandations des séries' using errcode='40001'; end if;
  return null;
end $$;
create constraint trigger manual_playoff_qb_freeze after insert on qb_observation.regular_qb_manual_decisions
  deferrable initially deferred for each row when (new.playoff_game_id is not null)
  execute function qb_observation.guard_playoff_observation_freeze();
create constraint trigger playoff_qb_signal_freeze after update of source_state on qb_observation.runs
  deferrable initially deferred for each row when (new.playoff_round_id is not null and new.source_state is not null)
  execute function qb_observation.guard_playoff_observation_freeze();

-- Q uses signed pre-freeze reports through the individual kickoff. A missing
-- source cannot settle a previous warning. Admin freshness remains three hours.
create function qb_observation.playoff_qb_uncertainty(p_round_id bigint) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare c record;
begin
  select * into c from qb_observation.playoff_context();
  if not found or c.round_id is distinct from p_round_id
    or (statement_timestamp()<c.first_kickoff_at and not c.can_check)
    or not exists(select 1 from public.season_participants p
      where p.season=c.season and p.confirmed and p.user_id=(select auth.uid()))
  then return '{}'::jsonb; end if;
  return (
    with last_evidence as (
      select distinct on (s.team) s.team,s.key,r.run_id,r.baseline->s.team->>'id' as athlete_id
      from qb_observation.runs r
      cross join lateral jsonb_to_recordset(r.source_state->'signals') s(team text,key text)
      where r.playoff_round_id=p_round_id and r.opened_at=c.opened_at
        and r.status='completed' and r.observed_at>=r.opened_at and r.observed_at<=statement_timestamp()
        and r.observed_at<least(r.first_kickoff_at,c.first_kickoff_at) and r.harvested_at<c.first_kickoff_at
        and (s.key in ('review:nflverse_projection','review:source_missing','review:source_conflict',
                       'exclude:sleeper_unavailable','exclude:sleeper_return_review','exclude:source_conflict')
          or (s.key='retain:unchanged' and r.errors='[]'::jsonb))
      order by s.team,r.dispatched_at desc,r.run_id
    )
    select coalesce(jsonb_object_agg(q.id::text,jsonb_build_object(
      'athlete',l.athlete_id,'kickoff',floor(extract(epoch from g.game_date)*1000)
    )),'{}'::jsonb)
    from last_evidence l
    join public.qbs q on q.catalogue_team_id=qb_observation.regular_team_id(l.team)
    join qb_observation.entries e on e.run_id=l.run_id and e.team=l.team
      and e.decision->'previousQB'->>'id'=l.athlete_id and e.decision->>'reason'=split_part(l.key,':',2)
    join public.playoff_games g on g.round_id=p_round_id and g.external_game_id=e.event_id
      and q.catalogue_team_id in (qb_observation.regular_team_id(g.home_team),qb_observation.regular_team_id(g.away_team))
    where l.key<>'retain:unchanged' and g.game_date>statement_timestamp()
      and g.game_status='pre' and g.home_score is null and g.away_score is null
      and (e.dismissed_at is null or e.dismissed_at>=c.first_kickoff_at)
      and (statement_timestamp()>=c.first_kickoff_at
        or (q.active and q.is_active_starter and q.espn_athlete_id=l.athlete_id))
      and qb_observation.regular_qb_resolved_signal(e) is null
  );
end $$;
create function public.read_playoff_qb_uncertainty(p_round_id bigint)
returns jsonb language sql stable security invoker set search_path=''
return qb_observation.playoff_qb_uncertainty(p_round_id);

revoke all on function qb_observation.stamp_playoff_open(),qb_observation.playoff_context(),
  qb_observation.playoff_baseline(integer,jsonb),qb_observation.playoff_source_state(bigint),
  qb_observation.claim_push(),qb_observation.harvest(qb_observation.runs,jsonb,timestamptz,integer),
  qb_observation.playoff_slots(bigint),qb_observation.playoff_projection(qb_observation.entries),
  qb_observation.guard_playoff_observation_freeze(),qb_observation.playoff_qb_uncertainty(bigint),
  public.read_playoff_qb_uncertainty(bigint) from public,anon,authenticated,service_role,authenticator;
grant execute on function qb_observation.playoff_qb_uncertainty(bigint),
  public.read_playoff_qb_uncertainty(bigint) to authenticated;
commit;
