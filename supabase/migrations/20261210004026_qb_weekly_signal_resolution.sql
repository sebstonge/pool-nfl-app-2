-- Keep the material facts reviewed by the Admin in the existing private log.
-- Structured report rows are refreshed in place as the worker observes them.
begin;

-- Bound the wait for existing confirmations and leave a failed install atomic.
set local lock_timeout = '3s';
set local statement_timeout = '15s';

alter table qb_observation.regular_qb_manual_decisions add column if not exists signal_evidence jsonb;

create or replace function qb_observation.regular_qb_absence_since(
  p_source_state jsonb, p_team text, p_athlete text
) returns timestamptz language sql stable set search_path = '' as $$
  select max(qb_observation.parse_iso(absence->>'since'))
  from jsonb_array_elements(coalesce(p_source_state->'absences', '[]'::jsonb)) absence
  where absence->>'team' = p_team and absence->>'id' = p_athlete
$$;

-- Only the normalized start of an absence identifies a new episode. Polling
-- timestamps, run IDs and diagnostic prose are not evidence of a new episode.
create or replace function qb_observation.regular_qb_signal_evidence(
  p_signal jsonb, p_source_state jsonb, p_team text, p_confirmed_athlete text
) returns jsonb language sql stable set search_path = '' as $$
  select jsonb_build_object(
    'candidate', case when p_signal->>'reason' <> 'source_conflict' then p_signal->'newQB'->>'id' end,
    'candidate_strength', case
      when p_signal->'newQB'->>'id' is null then 0
      when p_signal->>'title' = 'Dernier titulaire connu selon nflverse' then 1
      when p_signal->>'title' = 'Titulaire projeté selon nflverse' then 2
      else 3 end,
    'conflict', p_signal->>'reason' = 'source_conflict',
    'absence_since', qb_observation.iso(qb_observation.regular_qb_absence_since(
      p_source_state, p_team, p_confirmed_athlete)),
    'availability', coalesce((
      select max(case
        when upper(btrim(p.value->>'status')) in ('OUT','IR','PUP','SUSPENDED')
          or upper(btrim(p.value->>'injuryStatus')) in ('OUT','IR','PUP','SUSPENDED') then 2
        when upper(btrim(p.value->>'status')) in ('QUESTIONABLE','DOUBTFUL','INACTIVE')
          or upper(btrim(p.value->>'injuryStatus')) in ('QUESTIONABLE','DOUBTFUL','INACTIVE') then 1
        else 0 end)
      from jsonb_array_elements(coalesce(p_source_state->'sleeper'->'players', '[]'::jsonb)) p
      where p.value->>'team' = p_team and p.value->>'id' = p_confirmed_athlete
        and qb_observation.parse_iso(p_source_state->'sleeper'->>'fetchedAt') >=
          qb_observation.parse_iso(p_source_state->>'observedAt') - interval '36 hours'
    ), 0)
  )
$$;

create or replace function qb_observation.snapshot_regular_qb_signal() returns trigger
language plpgsql set search_path = '' as $$
begin
  select qb_observation.regular_qb_signal_evidence(e.decision, r.source_state, e.team, new.athlete_id)
    into strict new.signal_evidence
  from qb_observation.entries e
  join qb_observation.runs r on r.run_id = e.run_id
  where e.id = new.entry_id and e.run_id = new.run_id;
  return new;
end
$$;

create or replace trigger snapshot_regular_qb_signal
  before insert on qb_observation.regular_qb_manual_decisions
  for each row execute function qb_observation.snapshot_regular_qb_signal();

-- The source key records the prior and candidate IDs and reason. Its optional
-- seventh component is a team-level timestamp. Compare athlete-level absence
-- episodes separately, using the immutable source state of the reviewed run.
create or replace function qb_observation.stable_structured_qb_key(p_key text) returns text
language sql immutable strict set search_path = '' as $$
  select case when split_part(p_key, ':', 1) = 'structured'
    then array_to_string((string_to_array(p_key, ':'))[1:6], ':')
    else p_key end
$$;

create or replace function qb_observation.regular_qb_resolved_signal(p_entry qb_observation.entries)
returns text language sql stable set search_path = '' as $$
  with last_review as (
    select d.*
    from qb_observation.regular_qb_manual_decisions d
    join public.games g on g.id = d.game_id and g.external_game_id = p_entry.event_id
    where d.season = p_entry.season and d.week = p_entry.week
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

revoke all on function qb_observation.regular_qb_absence_since(jsonb,text,text),
  qb_observation.regular_qb_signal_evidence(jsonb,jsonb,text,text),
  qb_observation.snapshot_regular_qb_signal(), qb_observation.stable_structured_qb_key(text),
  qb_observation.regular_qb_resolved_signal(qb_observation.entries)
  from public, anon, authenticated, service_role, authenticator;

create or replace function qb_observation.current_projection(p_entry qb_observation.entries) returns boolean
language sql stable set search_path = '' as $$
  select p_entry.decision->>'reason' in ('nflverse_projection','sleeper_unavailable','sleeper_return_review',
    'source_conflict','source_missing')
    and p_entry.dismissed_at is null
    and qb_observation.regular_qb_resolved_signal(p_entry) is null
    and exists (
    select 1
    from public.settings s
    join qb_observation.runs r on r.run_id = p_entry.run_id
    join public.qb_selection_weeks w on w.season = r.season and w.week = r.week
    where s.id = 1 and s.phase = 'regular' and not s.regular_writes_paused and s.regular_finalized_at is null
      and r.season = s.current_season and r.week = s.current_week and r.revision = s.revision
      and r.opened_at = w.started_at and r.status = 'completed'
      and r.observed_at >= r.opened_at and r.observed_at < r.first_kickoff_at
      and r.observed_at > statement_timestamp() - interval '3 hours'
      and statement_timestamp() < r.first_kickoff_at
      and not exists (
        select 1 from qb_observation.runs newer where newer.season = r.season and newer.week = r.week
          and newer.opened_at = r.opened_at and newer.revision = r.revision and newer.status = 'completed'
          and newer.dispatched_at > r.dispatched_at
      )
  )
$$;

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

commit;
