-- Participant read model only. Never use the frozen view to authorize a decision.
begin;
set local lock_timeout = '3s';

-- No Admin function or data is changed. Freshness for a manual action remains
-- governed by current_projection. A participant warning instead lasts until a
-- newer, conclusive team signal or a decision resolves the same athlete.
create or replace function qb_observation.regular_qb_uncertainty(p_season integer, p_week integer)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  v_context record;
begin
  if not exists (select 1 from public.season_participants p
    where p.user_id = (select auth.uid()) and p.season = p_season and p.confirmed) then
    return '{}'::jsonb;
  end if;
  select * into v_context from qb_observation.regular_menu_context();
  if not found or not v_context.regular_active or v_context.first_kickoff_at is null
    or p_season is distinct from v_context.season or p_week is distinct from v_context.week
    or (statement_timestamp() < v_context.first_kickoff_at and not v_context.can_check) then
    return '{}'::jsonb;
  end if;

  return (
    -- The signed cache has one diagnostic per team. No report, an outage,
    -- retain:source_missing or a late delivery cannot settle an open question.
    -- Rank BEFORE checking the decision, so a resolved signal stops the search.
    with last_evidence as (
      select distinct on (s.team) s.team, s.key, r.run_id, r.observed_at,
        r.baseline->s.team->>'id' as athlete_id
      from qb_observation.runs r
      join public.qb_selection_weeks w on w.season=r.season and w.week=r.week and w.started_at=r.opened_at
      cross join lateral jsonb_to_recordset(r.source_state->'signals') as s(team text, key text)
      where r.season=p_season and r.week=p_week and r.revision=v_context.revision
        and r.status='completed' and r.observed_at >= r.opened_at and r.observed_at <= statement_timestamp()
        and r.observed_at < least(r.first_kickoff_at, v_context.first_kickoff_at)
        and r.harvested_at < v_context.first_kickoff_at
        and (s.key in ('review:nflverse_projection','review:source_missing','review:source_conflict',
                       'exclude:sleeper_unavailable','exclude:sleeper_return_review','exclude:source_conflict')
          or (s.key='retain:unchanged' and r.errors='[]'::jsonb))
      order by s.team, r.dispatched_at desc, r.run_id
    )
    -- The league kickoff freezes evidence. Only this team's kickoff ends its Q.
    -- Expose the public deadline for expiry in open tabs, with no pick metadata.
    select coalesce(jsonb_object_agg(q.id::text, jsonb_build_object(
      'athlete', l.athlete_id, 'kickoff', floor(extract(epoch from g.game_date) * 1000)
    )), '{}'::jsonb)
    from last_evidence l
    join public.qbs q on q.catalogue_team_id=qb_observation.regular_team_id(l.team)
    join qb_observation.regular_menu_fixtures(p_season,p_week) f on f.team_id=q.catalogue_team_id
    join public.games g on g.id=f.game_id
    join qb_observation.entries e on e.season=p_season and e.week=p_week
      and e.team=l.team and e.event_id=g.external_game_id
      and e.decision->'previousQB'->>'id'=l.athlete_id
      and e.decision->>'reason'=split_part(l.key,':',2)
    where l.key <> 'retain:unchanged' and g.game_date > statement_timestamp()
      and g.home_score is null and g.away_score is null
      and (e.dismissed_at is null or e.dismissed_at >= v_context.first_kickoff_at)
      and (statement_timestamp() >= v_context.first_kickoff_at
        or (q.active and q.is_active_starter and q.espn_athlete_id=l.athlete_id))
      and qb_observation.parse_iso(e.decision->'match'->>'kickoffAt') >= v_context.first_kickoff_at
      and (e.run_id=l.run_id or (
        -- A late upsert can move an existing entry. Rebind only the same
        -- diagnostic from the last timely run, never a different candidate.
        e.first_detected_at <= l.observed_at
        and exists (select 1 from qb_observation.runs late where late.run_id=e.run_id
          and late.harvested_at >= v_context.first_kickoff_at and late.revision=v_context.revision)
        and not exists (select 1 from qb_observation.entries intact
          where intact.run_id=l.run_id and intact.team=l.team and intact.event_id=e.event_id)
      ))
      and qb_observation.regular_qb_resolved_signal(
        case when e.run_id=l.run_id then e
          else jsonb_populate_record(e, jsonb_build_object('run_id',l.run_id)) end
      ) is null
  );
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
