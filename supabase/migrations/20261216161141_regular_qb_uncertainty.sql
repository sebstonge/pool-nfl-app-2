-- Participant read model only. Never use the frozen view to authorize a decision.
begin;
set local lock_timeout = '3s';

-- Shared with the Admin view. A NULL cutoff keeps the original live semantics.
-- For a frozen badge the clock stops just before kickoff, including the 3h TTL.
create or replace function qb_observation.regular_qb_projection_at(
  p_entry qb_observation.entries, p_cutoff timestamptz
) returns boolean language sql stable set search_path = '' as $$
  select p_entry.decision->>'reason' in ('nflverse_projection','sleeper_unavailable','sleeper_return_review',
    'source_conflict','source_missing')
    and p_entry.dismissed_at is null
    and qb_observation.regular_qb_resolved_signal(p_entry) is null
    and exists (
      select 1 from public.settings s
      join qb_observation.runs r on r.run_id = p_entry.run_id
      join public.qb_selection_weeks w on w.season = r.season and w.week = r.week
      where s.id = 1 and s.phase = 'regular' and not s.regular_writes_paused and s.regular_finalized_at is null
        and r.season = s.current_season and r.week = s.current_week and r.revision = s.revision
        and r.opened_at = w.started_at and r.status = 'completed'
        and r.observed_at >= r.opened_at and r.observed_at < r.first_kickoff_at
        and r.observed_at > coalesce(p_cutoff - interval '1 microsecond', statement_timestamp()) - interval '3 hours'
        and case when p_cutoff is null then statement_timestamp() < r.first_kickoff_at
          else r.harvested_at < p_cutoff and r.observed_at < p_cutoff end
        and not exists (
          select 1 from qb_observation.runs newer where newer.season = r.season and newer.week = r.week
            and newer.opened_at = r.opened_at and newer.revision = r.revision and newer.status = 'completed'
            and newer.dispatched_at > r.dispatched_at
            and (p_cutoff is null or newer.harvested_at < p_cutoff)
        )
    )
$$;
revoke all on function qb_observation.regular_qb_projection_at(qb_observation.entries,timestamptz)
  from public, anon, authenticated, service_role, authenticator;

create or replace function qb_observation.current_projection(p_entry qb_observation.entries) returns boolean
language sql stable set search_path = '' as $$
  select qb_observation.regular_qb_projection_at(p_entry, null)
$$;

-- Return only the catalogue slot / athlete pairs to mark. In particular, a
-- reserved slot is still relevant to the participant who already picked it.
create or replace function qb_observation.regular_qb_uncertainty(p_season integer, p_week integer)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  v_context record;
  v_cutoff timestamptz;
  v_run qb_observation.runs;
begin
  if not exists (select 1 from public.season_participants p
    where p.user_id = (select auth.uid()) and p.season = p_season and p.confirmed) then
    return '{}'::jsonb;
  end if;
  select * into v_context from qb_observation.regular_menu_context();
  if not found or not v_context.regular_active or v_context.first_kickoff_at is null
    or p_season is distinct from v_context.season or p_week is distinct from v_context.week then
    return '{}'::jsonb;
  end if;
  if statement_timestamp() >= v_context.first_kickoff_at then
    v_cutoff := v_context.first_kickoff_at;
  elsif not v_context.can_check then
    return '{}'::jsonb;
  end if;

  select r.* into v_run from qb_observation.runs r
  join public.qb_selection_weeks w on w.season=r.season and w.week=r.week and w.started_at=r.opened_at
  where r.season=p_season and r.week=p_week and r.revision=v_context.revision
    and r.status='completed' and r.harvested_at < v_context.first_kickoff_at
  order by r.dispatched_at desc limit 1;
  if not found or v_run.observed_at > statement_timestamp() then return '{}'::jsonb; end if;

  return coalesce((
    select jsonb_object_agg(c.qb_id::text, c.athlete_id)
    from qb_observation.regular_qb_catalog_choices(p_season,p_week) c
    join public.games g on g.id=c.game_id
    join qb_observation.entries e on e.season=p_season and e.week=p_week
      and e.team=c.abbr and e.event_id=g.external_game_id
      and e.decision->'previousQB'->>'id'=c.athlete_id
    where c.qb_id is not null and v_run.baseline->c.abbr->>'id'=c.athlete_id
      and qb_observation.parse_iso(e.decision->'match'->>'kickoffAt') >= v_context.first_kickoff_at
      and case
        when e.run_id=v_run.run_id then qb_observation.regular_qb_projection_at(e,v_cutoff)
        -- A late identical upsert may have moved an existing journal key.
        -- Only replay a signal already present in the last timely signed report.
        when v_cutoff is not null and e.first_detected_at <= v_run.observed_at
          -- There is at most one structured signal per team per report.
          -- An intact, different candidate from that report always wins.
          and not exists (select 1 from qb_observation.entries last_entry
            where last_entry.run_id=v_run.run_id and last_entry.team=e.team and last_entry.event_id=e.event_id)
          and exists (select 1 from qb_observation.runs late where late.run_id=e.run_id
            and late.harvested_at >= v_cutoff and late.opened_at=v_run.opened_at and late.revision=v_run.revision)
          and exists (select 1 from jsonb_array_elements(v_run.source_state->'signals') s
            where s->>'team'=c.abbr and s->>'key' in ('review:' || (e.decision->>'reason'),
              'exclude:' || (e.decision->>'reason')))
        then qb_observation.regular_qb_projection_at(
          jsonb_populate_record(e, jsonb_build_object('run_id',v_run.run_id)),v_cutoff)
        else false end
  ), '{}'::jsonb);
end
$$;

-- The invoker wrapper binds the private function at creation. No schema USAGE,
-- journal access, arbitrary user parameter or privileged client key is needed.
create or replace function public.read_regular_qb_uncertainty(p_season integer, p_week integer)
returns jsonb language sql stable security invoker set search_path = ''
return qb_observation.regular_qb_uncertainty(p_season,p_week);

revoke all on function qb_observation.regular_qb_uncertainty(integer,integer),
  public.read_regular_qb_uncertainty(integer,integer)
  from public, anon, authenticated, service_role, authenticator;
grant execute on function qb_observation.regular_qb_uncertainty(integer,integer),
  public.read_regular_qb_uncertainty(integer,integer) to authenticated;
commit;
