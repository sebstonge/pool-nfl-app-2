-- A pass grants a second opportunity only for this regular week. It never
-- creates a pick, changes the initial order or reserves an athlete.
begin;
set local lock_timeout = '3s';

create table public.regular_qb_turn_passes (
  season integer not null,
  week integer not null check (week between 1 and 18),
  user_id uuid not null,
  passed_at timestamptz not null default clock_timestamp(),
  passed_by uuid not null,
  next_user_id uuid not null check (next_user_id <> user_id),
  primary key (season, week, user_id)
);
alter table public.regular_qb_turn_passes enable row level security;
revoke all on public.regular_qb_turn_passes from public, anon, authenticated, service_role;
grant select (season, week, user_id, passed_at) on public.regular_qb_turn_passes to authenticated;
grant select on public.regular_qb_turn_passes to service_role;
create policy read_weekly_turn_passes on public.regular_qb_turn_passes for select to authenticated
using (
  exists (select 1 from public.season_participants p where p.user_id=(select auth.uid())
    and p.confirmed and p.season=regular_qb_turn_passes.season)
  or exists (select 1 from public.users u where u.id=(select auth.uid()) and u.is_admin)
);

create function public.pass_regular_qb_turn(
  p_season integer, p_week integer, p_user_id uuid, p_next_user_id uuid
) returns void language plpgsql security definer set search_path='' set lock_timeout='3s' as $$
declare
  actor uuid := auth.uid();
  queue uuid[];
  previous_week integer;
  kickoff timestamptz;
begin
  if actor is null or not exists (select 1 from public.users where id=actor and is_admin) then
    raise exception 'Accès administrateur requis.' using errcode='42501';
  end if;

  -- Serialize the rare Admin action with submissions, score changes and
  -- another Admin click. Never wait for an external service while locked.
  lock table public.games, public.qb_picks, public.weekly_scores, public.season_participants in share mode;
  lock table public.regular_qb_turn_passes in share row exclusive mode;
  perform 1 from public.settings where id=1 and phase='regular' and current_season=p_season
    and current_week=p_week and p_week between 1 and 18 and regular_finalized_at is null
    and regular_writes_paused is false for share;
  if not found then raise exception 'Semaine inactive ou en maintenance.'; end if;
  perform 1 from public.users where id=actor and is_admin for share;
  if not found then raise exception 'Accès administrateur requis.' using errcode='42501'; end if;
  perform 1 from public.qb_selection_weeks where season=p_season and week=p_week
    and started_at<=clock_timestamp() for share;
  if not found then raise exception 'La sélection n’est pas ouverte.'; end if;

  -- Reconstruct selectionOrder.mjs under lock. Week one uses initial_order.
  select array_agg(p.user_id order by p.initial_order, p.user_id) into queue
    from public.season_participants p where p.season=p_season and p.confirmed;
  for previous_week in 1..(p_week-1) loop
    select array_agg(m.id order by sc.final_score asc nulls last,
      (select sum(t.final_score) from public.weekly_scores t where t.user_id=m.id
        and t.season=p_season and t.week between 1 and previous_week) asc nulls last,
      case when previous_week>1 then q.created_at end asc nulls last, m.pos)
    into queue
    from unnest(queue) with ordinality as m(id,pos)
    left join public.weekly_scores sc on sc.season=p_season and sc.week=previous_week and sc.user_id=m.id
    left join public.qb_picks q on q.season=p_season and q.week=previous_week and q.user_id=m.id;
  end loop;
  select array_agg(m.id order by m.pos) into queue
  from unnest(queue) with ordinality as m(id,pos)
  where not exists (select from public.qb_picks q where q.season=p_season and q.week=p_week and q.user_id=m.id)
    and not exists (select from public.regular_qb_turn_passes d where d.season=p_season and d.week=p_week and d.user_id=m.id);
  if (queue[1]=p_user_id and queue[2]=p_next_user_id) is not true then
    raise exception 'L’ordre a changé. Actualise la file avant de continuer.';
  end if;
  select min(game_date) into kickoff from public.games where season=p_season and week=p_week;
  if kickoff is null or clock_timestamp()>=kickoff or
     qb_observation.regular_menu_frozen(p_season,p_week,kickoff) is not false then
    raise exception 'La sélection est verrouillée.';
  end if;
  insert into public.regular_qb_turn_passes(season,week,user_id,passed_by,next_user_id)
  values(p_season,p_week,p_user_id,actor,p_next_user_id);
end
$$;
revoke all on function public.pass_regular_qb_turn(integer,integer,uuid,uuid) from public, anon, service_role;
grant execute on function public.pass_regular_qb_turn(integer,integer,uuid,uuid) to authenticated;
commit;
