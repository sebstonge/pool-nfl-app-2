-- Assign one durable catalogue slot per NFL team. Existing surplus rows are
-- left untouched and cannot become starters. This migration never removes data.
begin;

lock table public.qbs in access exclusive mode;
lock table public.teams in share mode;

alter table public.qbs
  add column catalogue_team_id uuid unique references public.teams(id);

do $$
begin
  if exists (
    select 1 from public.qbs q
    group by qb_observation.regular_team_id(q.team)
    having qb_observation.regular_team_id(q.team) is null
      or (count(*) > 1 and count(*) filter (where q.active and q.is_active_starter) <> 1)
  ) then
    raise exception 'Catalogue QB ambigu : chaque équipe doit avoir une fiche canonique.' using errcode = '23514';
  end if;
end
$$;

with slots as (
  select q.id, qb_observation.regular_team_id(q.team) as team_id,
    count(*) over (partition by qb_observation.regular_team_id(q.team)) as team_rows,
    q.active and q.is_active_starter as starter
  from public.qbs q
)
update public.qbs q set catalogue_team_id = s.team_id
from slots s where s.id = q.id and (s.team_rows = 1 or s.starter);

create function qb_observation.guard_qb_catalogue_team() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if tg_op = 'INSERT' then
    new.catalogue_team_id := qb_observation.regular_team_id(new.team);
    if new.catalogue_team_id is null then
      raise exception 'Équipe NFL non reconnue dans le catalogue QB.' using errcode = '23514';
    end if;
  elsif new.team is distinct from old.team
    or new.catalogue_team_id is distinct from old.catalogue_team_id
    or (old.catalogue_team_id is null and new.active and new.is_active_starter) then
    raise exception 'Modifie le titulaire sur la fiche existante de son équipe.' using errcode = '23514';
  end if;
  return new;
end
$$;

create trigger guard_qb_catalogue_team
before insert or update of team, catalogue_team_id, active, is_active_starter on public.qbs
for each row execute function qb_observation.guard_qb_catalogue_team();

-- The Admin operation holds the catalogue lock and preserves the starter UUID.
-- Only an unreferenced same-team surplus row may release its unique ESPN ID.
-- The foreign keys remain a final check, including concurrently added references.
create function qb_observation.remove_unreferenced_qb_duplicate(p_id uuid, p_team_id uuid) returns void
language plpgsql set search_path = '' as $$
begin
  delete from public.qbs q
    where q.id = p_id and q.catalogue_team_id is null
      and not coalesce(q.active and q.is_active_starter, false)
      and qb_observation.regular_team_id(q.team) = p_team_id
      and exists (select 1 from public.qbs slot where slot.catalogue_team_id = p_team_id)
      and not exists (select 1 from public.qb_picks p where p.qb_id = q.id)
      and not exists (select 1 from public.qb_ratings r where r.qb_id = q.id)
      and not exists (select 1 from public.qb_history h where h.qb_id = q.id)
      and not exists (select 1 from public.playoff_qb_picks p where p.qb_id = q.id)
      and not exists (select 1 from public.playoff_round_results r where r.selected_qb_id = q.id)
      and not exists (select 1 from qb_observation.regular_menu_overrides o where o.qb_id = q.id)
      and not exists (select 1 from qb_observation.regular_qb_manual_decisions d where d.qb_id = q.id);
  if not found then
    raise exception 'Cet identifiant ESPN est lié à une autre fiche QB du catalogue.' using errcode = '23514';
  end if;
end
$$;

revoke all on function qb_observation.guard_qb_catalogue_team(),
  qb_observation.remove_unreferenced_qb_duplicate(uuid,uuid)
  from public, anon, authenticated, service_role, authenticator;

-- A historical surplus UUID cannot bypass the existing team's reservation.
create or replace function public.capture_regular_qb_selection_snapshot() returns trigger
language plpgsql security definer set search_path='' as $$
declare selected public.qbs;
begin
 select * into selected from public.qbs where id=new.qb_id for share;
 if selected.id is null or coalesce(selected.name,'') !~ '[^[:space:]]' or
   coalesce(selected.espn_athlete_id,'') !~ '[^[:space:]]' or coalesce(selected.team,'') !~ '[^[:space:]]' then
  raise exception 'Selected QB identity unavailable' using errcode='23514';
 end if;
 if selected.catalogue_team_id is null then
  raise exception 'Cette ancienne fiche QB n’est plus sélectionnable. Recharge la page.'
    using errcode='23514';
 end if;
 -- A confirmed catalogue swap keeps the same team-slot UUID. Require
 -- the athlete observed by the participant so a stale menu cannot book
 -- the replacement without a new, explicit choice.
 if new.selected_espn_athlete_id is distinct from selected.espn_athlete_id and exists(
   select 1 from qb_observation.regular_qb_manual_decisions d where d.qb_id=new.qb_id
     and d.previous_athlete_id<>d.athlete_id and (d.season,d.week)<=(new.season,new.week)
 ) then
  raise exception 'Le titulaire de cette équipe a changé. Recharge la page et confirme ton choix.'
    using errcode='23514';
 end if;
 -- Always replace client values, including nonempty spoofed values.
 new.selected_qb_name:=selected.name;
 new.selected_espn_athlete_id:=selected.espn_athlete_id;
 new.selected_team:=selected.team;
 return new;
end $$;

create or replace function public.manage_regular_qb_recommendation(
  p_actor_id uuid, p_selection text, p_entry_id uuid, p_run_id uuid, p_expected_state text,
  p_team text, p_confirmed boolean, p_athlete_id text, p_athlete_name text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_config qb_observation.regular_menu_config;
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
      -- Playoff selections and results still dereference the catalogue UUID.
      if exists (
        select 1 from public.qb_picks p where p.qb_id = v_previous.id
          and (coalesce(p.selected_espn_athlete_id,'') !~ '^[0-9]{1,18}$'
            or coalesce(p.selected_qb_name,'') !~ '[^[:space:]]'
            or coalesce(p.selected_team,'') !~ '[^[:space:]]')
      ) then
        raise exception 'Une sélection historique de cette fiche QB n’a pas d’identité complète.'
          using errcode = '23514';
      end if;
      if exists (select 1 from public.playoff_qb_picks p where p.qb_id = v_previous.id)
        or exists (select 1 from public.playoff_round_results r where r.selected_qb_id = v_previous.id) then
        raise exception 'Cette fiche QB est utilisée par l’historique des séries.' using errcode = '23514';
      end if;
    end if;
  end if;

  if clock_timestamp() >= least(v_context.first_kickoff_at, v_entry.last_detected_at + interval '3 hours')
    or qb_observation.regular_menu_frozen(v_entry.season, v_entry.week, v_context.first_kickoff_at) then
    raise exception '%', v_stale using errcode = '40001';
  end if;

  -- The UUID and team still represent the same offer. Changing its
  -- athlete can never free an already-reserved team or rewrite a snapshot.
  if p_selection <> 'current' and p_athlete_id is distinct from v_previous.espn_athlete_id then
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
    (entry_id, run_id, season, week, team_id, game_id, actor_id, selection,
      previous_athlete_id, previous_qb_name, qb_id, athlete_id, qb_name, confirmed_at)
  values
    (v_entry.id, v_entry.run_id, v_context.season, v_context.week, v_choice.team_id, v_choice.game_id,
      p_actor_id, p_selection, v_previous.espn_athlete_id, v_previous.name,
      v_target.id, v_target.espn_athlete_id, v_target.name, clock_timestamp());
  return jsonb_build_object('season', v_context.season, 'week', v_context.week, 'team', v_team,
    'selection', p_selection, 'qbId', v_target.id, 'qbName', v_target.name,
    'espnAthleteId', v_target.espn_athlete_id, 'outcome', v_outcome);
end
$$;

alter function public.manage_regular_qb_recommendation(uuid,text,uuid,uuid,text,text,boolean,text,text) owner to postgres;
revoke all on function public.manage_regular_qb_recommendation(uuid,text,uuid,uuid,text,text,boolean,text,text)
  from public, anon, authenticated, service_role, authenticator;
grant execute on function public.manage_regular_qb_recommendation(uuid,text,uuid,uuid,text,text,boolean,text,text)
  to service_role;

commit;
