-- Manual, transactional. No backfill of mutable catalogue identities.
begin;
set local lock_timeout='4s';
create schema if not exists playoff_private;
revoke all on schema playoff_private from public, anon, authenticated;

alter table public.playoff_rounds add column if not exists publication_pending boolean not null default false;
alter table public.playoff_qb_picks
  add column if not exists selected_qb_name text,
  add column if not exists selected_espn_athlete_id text,
  add column if not exists selected_team text,
  add column if not exists created_at timestamptz,
  add column if not exists missed_game_ids bigint[] not null default '{}';

-- Never infer a legacy identity from today's starter. Installation before WC
-- requires empty active rounds or complete, already migrated submissions.
do $$ begin
  if exists(select from public.playoff_qb_picks p join public.playoff_rounds r on r.id=p.round_id
    where r.status<>'finalized' and (p.selected_qb_name is null or p.selected_team is null or p.selected_espn_athlete_id is null))
  then raise exception 'Unresolved Playoffs identities. Preserve existing submissions.'; end if;
end $$;

-- Called only by the RPC and the deferred trigger, under the same season lock.
create or replace function playoff_private.remaining(p_round bigint, p_now timestamptz)
returns bigint[] language sql stable set search_path='' as $$
 select coalesce(array_agg(id order by id),'{}'::bigint[])
 from public.playoff_games where round_id=p_round and game_date>p_now and game_status='pre'
$$;
revoke all on function playoff_private.remaining(bigint,timestamptz) from public,anon,authenticated;

create or replace function public.playoff_round_clock(p_round_id bigint)
returns jsonb language sql stable security invoker set search_path='' as $$
 select jsonb_build_object('now_ms',floor(extract(epoch from statement_timestamp())*1000),
  'eligible_game_ids',coalesce((
   select jsonb_agg(g.id order by g.id) from public.playoff_games g
    join public.playoff_rounds r on r.id=g.round_id
    join public.settings s on s.id=1 and s.current_season=r.season and s.phase='playoffs'
   where r.id=p_round_id and r.status in('open','locked') and g.game_status='pre'
     and g.game_date>statement_timestamp()
     and exists(select from public.season_participants m where m.season=r.season and m.user_id=auth.uid() and m.confirmed)
  ),'[]'::jsonb))
$$;
revoke all on function public.playoff_round_clock(bigint) from public,anon;
grant execute on function public.playoff_round_clock(bigint) to authenticated;

-- The privileged predicate must see the caller's own receipt without recursively
-- invoking the policy on playoff_qb_picks. It cannot inspect a supplied user ID.
create or replace function playoff_private.revealed(p_round bigint,p_game bigint)
returns boolean language sql stable security definer set search_path='' as $$
 select exists (
  select from public.playoff_rounds r
   join public.season_participants m on m.season=r.season and m.confirmed and m.user_id=auth.uid()
   where r.id=p_round and (
     exists(select from public.playoff_qb_picks q where q.round_id=r.id and q.user_id=auth.uid())
     or (p_game is not null and exists(select from public.playoff_games g
       where g.id=p_game and g.round_id=r.id and (g.game_date<=statement_timestamp() or g.game_status in ('in','post'))))
     or (p_game is null and exists(select from public.playoff_games g where g.round_id=r.id)
       and not exists(select from public.playoff_games g where g.round_id=r.id
         and (g.game_date is null or g.game_date>statement_timestamp()) and coalesce(g.game_status,'pre') not in ('in','post')))
   )
 )
$$;
revoke all on function playoff_private.revealed(bigint,bigint) from public,anon;
grant execute on function playoff_private.revealed(bigint,bigint) to authenticated;

-- Additional restrictive policies intersect the existing read policies.
alter table public.playoff_picks enable row level security;
alter table public.playoff_qb_picks enable row level security;
alter table public.playoff_team_paths enable row level security;
revoke all on public.playoff_picks, public.playoff_qb_picks, public.playoff_team_paths from anon,public;
revoke insert, update, delete, truncate on public.playoff_picks,public.playoff_qb_picks,public.playoff_team_paths from authenticated;
drop policy if exists playoff_match_visibility on public.playoff_picks;
create policy playoff_match_visibility on public.playoff_picks as restrictive for select to authenticated
 using (playoff_private.revealed((select g.round_id from public.playoff_games g where g.id=game_id),game_id));
drop policy if exists playoff_qb_visibility on public.playoff_qb_picks;
create policy playoff_qb_visibility on public.playoff_qb_picks as restrictive for select to authenticated
 using (playoff_private.revealed(round_id,null));
drop policy if exists playoff_path_visibility on public.playoff_team_paths;
create policy playoff_path_visibility on public.playoff_team_paths as restrictive for select to authenticated
 using (playoff_private.revealed(round_id,null));

create or replace function playoff_private.check_receipt()
returns trigger language plpgsql security definer set search_path='' as $$
declare submitted bigint[];
begin
 select array_agg(p.game_id order by p.game_id) into submitted
 from public.playoff_picks p join public.playoff_games g on g.id=p.game_id
 where p.user_id=new.user_id and g.round_id=new.round_id;
 if submitted is distinct from playoff_private.remaining(new.round_id,clock_timestamp()) then
   raise exception 'Un match a commencé. Actualise les matchs disponibles et confirme de nouveau.' using errcode='40001';
 end if;
 return new;
end $$;
revoke all on function playoff_private.check_receipt() from public,anon,authenticated;
drop trigger if exists playoff_receipt_deadline on public.playoff_qb_picks;
create constraint trigger playoff_receipt_deadline after insert on public.playoff_qb_picks
 deferrable initially deferred for each row execute function playoff_private.check_receipt();

-- Retire both old signatures. An obsolete tab must reload rather than select
-- the successor of the displayed athlete by the same catalogue slot.
drop function if exists public.submit_playoff_round(bigint,uuid,text,jsonb);
drop function if exists public.submit_playoff_round(bigint,uuid,text,jsonb,integer);
create or replace function public.submit_playoff_round(
 p_round_id bigint,p_qb_id uuid,p_team text,p_picks jsonb,p_super_bowl_total integer,p_expected_espn_id text
) returns void language plpgsql security definer set search_path='' as $$
declare
 uid uuid:=auth.uid(); r public.playoff_rounds; previous public.playoff_round_results;
 chosen public.qbs; played integer:=0; continued boolean:=false; chosen_game bigint;
 at_time timestamptz; available bigint[]; missed bigint[]; used text[];
begin
 if uid is null then raise exception 'Authentication required'; end if;
 select * into r from public.playoff_rounds where id=p_round_id;
 if not found then raise exception 'Round missing'; end if;
 perform pg_catalog.pg_advisory_xact_lock(20260924,r.season);
 -- Same order as scoring, advancement and starter changes.
 lock table public.qbs in share mode;
 lock table public.playoff_rounds,public.playoff_games,public.playoff_picks,public.playoff_qb_picks,
   public.playoff_team_paths,public.playoff_round_runs,public.playoff_round_results in share row exclusive mode;
 select * into r from public.playoff_rounds where id=p_round_id;
 if r.id is null or r.status not in ('open','locked') or not exists(
   select from public.settings s where s.id=1 and s.phase='playoffs' and s.current_season=r.season
   and not s.regular_writes_paused for share
 ) then raise exception 'Ronde inactive.'; end if;
 if not exists(select from public.season_participants m where m.season=r.season and m.user_id=uid and m.confirmed for share)
 then raise exception 'Participant non admissible.'; end if;
 if (r.round_key='super_bowl' and (p_super_bowl_total is null or p_super_bowl_total<0))
    or (r.round_key<>'super_bowl' and p_super_bowl_total is not null) then raise exception 'Super Bowl total required only in Super Bowl'; end if;
 if exists(select from public.playoff_qb_picks where round_id=r.id and user_id=uid)
    or exists(select from public.playoff_team_paths where round_id=r.id and user_id=uid)
    or exists(select from public.playoff_picks p join public.playoff_games g on g.id=p.game_id where g.round_id=r.id and p.user_id=uid)
 then raise exception 'Submission already exists'; end if;
 if (select count(*) from public.playoff_rounds where season=r.season and round_order<r.round_order and status='finalized')<>r.round_order-1
 then raise exception 'Previous rounds must be finalized'; end if;
 if exists(select from public.playoff_games where round_id=r.id and (game_date is null or game_status is null))
 then raise exception 'Horaire ou statut incomplet.'; end if;
 at_time:=clock_timestamp();
 available:=playoff_private.remaining(r.id,at_time);
 if cardinality(available)=0 then raise exception 'Tous les matchs ont commencé.'; end if;
 if jsonb_typeof(p_picks) is distinct from 'array' or
    (select array_agg((p->>'game_id')::bigint order by (p->>'game_id')::bigint) from jsonb_array_elements(p_picks) p)
    is distinct from available
 then raise exception 'Matchs disponibles modifiés. Actualise tes choix et confirme de nouveau.'; end if;
 if exists(select from jsonb_array_elements(p_picks) p where not exists(
   select from public.playoff_games g where g.id=(p->>'game_id')::bigint and p->>'picked_team' in (g.home_team,g.away_team))
     or coalesce(p->>'predicted_spread','') !~ '^[0-9]+$')
 then raise exception 'Invalid game pick'; end if;
 select coalesce(array_agg(id order by id),'{}'::bigint[]) into missed
 from public.playoff_games where round_id=r.id and not (id=any(available));

 select * into chosen from public.qbs q where q.id=p_qb_id and q.active and q.is_active_starter
  and exists(select from public.playoff_games g where g.id=any(available) and q.team in(g.home_team,g.away_team));
 if not found or chosen.espn_athlete_id::text is distinct from p_expected_espn_id
    or coalesce(p_expected_espn_id,'') !~ '^[0-9]{1,18}$' or nullif(trim(chosen.name),'') is null
 then raise exception 'QB indisponible ou titulaire modifié. Actualise tes choix.'; end if;
 select coalesce(array_agg(s.qb_result->>'actual_espn_athlete_id'),'{}'::text[]) into used
 from public.playoff_round_results s join public.playoff_rounds pr on pr.id=s.round_id
 where pr.season=r.season and pr.round_order<r.round_order and s.user_id=uid and s.qb_consumed;
 if p_expected_espn_id=any(used) and exists(
   select from public.qbs q where q.active and q.is_active_starter and q.espn_athlete_id::text ~ '^[0-9]{1,18}$'
    and not(q.espn_athlete_id::text=any(used))
    and exists(select from public.playoff_games g where g.id=any(available) and q.team in(g.home_team,g.away_team)))
 then raise exception 'QB already used; unused eligible QB remains'; end if;

 select s.* into previous from public.playoff_round_results s join public.playoff_rounds pr on pr.id=s.round_id
  where pr.season=r.season and pr.round_order<r.round_order and s.user_id=uid order by pr.round_order desc limit 1;
 if previous.round_id is not null and previous.round_order<>r.round_order-1 then raise exception 'Missing previous participant result'; end if;
 if previous.path_alive then
   if p_team is distinct from previous.path_team then raise exception 'Surviving path is locked'; end if;
   continued:=true; played:=previous.path_games_played;
 end if;
 select id into chosen_game from public.playoff_games where round_id=r.id and p_team in(home_team,away_team);
 if chosen_game is null then
   if r.round_key<>'wild_card' or not exists(select from public.playoff_seeds where season=r.season and team=p_team and seed=1 and finalized_at is not null)
   then raise exception 'Team not eligible for path'; end if;
 elsif chosen_game=any(available) then
   if not exists(select from jsonb_array_elements(p_picks) p where (p->>'game_id')::bigint=chosen_game and p->>'picked_team'=p_team)
   then raise exception 'Path team must be picked to win'; end if;
 elsif not continued then
   raise exception 'Le nouveau parcours doit commencer par un match disponible.';
 end if;
 insert into public.playoff_team_paths(user_id,round_id,team,multiplier,continues_previous_path)
   values(uid,r.id,p_team,played+1,continued);
 insert into public.playoff_picks(user_id,game_id,picked_team,predicted_spread)
   select uid,(p->>'game_id')::bigint,p->>'picked_team',(p->>'predicted_spread')::integer from jsonb_array_elements(p_picks) p;
 insert into public.playoff_qb_picks(user_id,round_id,qb_id,super_bowl_total,created_at,
   selected_qb_name,selected_espn_athlete_id,selected_team,missed_game_ids)
   values(uid,r.id,chosen.id,p_super_bowl_total,at_time,chosen.name,chosen.espn_athlete_id,chosen.team,missed);
end $$;
revoke all on function public.submit_playoff_round(bigint,uuid,text,jsonb,integer,text) from public,anon;
grant execute on function public.submit_playoff_round(bigint,uuid,text,jsonb,integer,text) to authenticated;

-- Retain the existing canonical transitions, reseeding and receipts.
create or replace function public.publish_playoff_scoring(p_season integer,p_round_id bigint,p_action text,p_expected jsonb,p_updates jsonb,p_publication jsonb)
returns void language plpgsql security definer set search_path='' as $$
declare r public.playoff_rounds; state jsonb; g record; participants integer; source jsonb;
begin
 perform pg_catalog.pg_advisory_xact_lock(20260924,p_season);
 lock table public.qbs,public.teams in share mode;
 lock table public.playoff_rounds,public.playoff_games,public.playoff_picks,public.playoff_qb_picks,public.playoff_team_paths,public.playoff_round_runs,public.playoff_round_results in share row exclusive mode;
 if not exists(select from public.settings where id=1 and phase='playoffs' and current_season=p_season and not regular_writes_paused for share)
 then raise exception 'Active playoffs season required'; end if;
 state:=public.playoff_scoring_state(p_season);
 if state is distinct from p_expected then raise exception 'Stale scoring snapshot; reload'; end if;
 select * into r from public.playoff_rounds where id=p_round_id and season=p_season;
 if r.id is null or r.status not in ('open','locked','scored') then raise exception 'Active non-finalized round required'; end if;
 if exists(select 1 from public.playoff_rounds x where season=p_season and round_order<r.round_order and (status<>'finalized' or not exists(select 1 from public.playoff_round_runs where round_id=x.id and finalized_at is not null))) or
    (select count(*) from public.playoff_rounds where season=p_season and round_order<r.round_order)<>r.round_order-1 or
    exists(select 1 from public.playoff_rounds where season=p_season and round_order>r.round_order and status<>'draft') then raise exception 'Invalid scored round chain'; end if;
 if p_action='finalize' then
   if r.publication_pending or r.status<>'scored' or not exists(select 1 from public.playoff_round_runs where round_id=r.id and playoff_round_runs.source=(state-'runs'-'results')) or
     not exists(select 1 from public.playoff_round_results where round_id=r.id) or
     exists(select 1 from public.playoff_games where round_id=r.id and game_status is distinct from 'post') then raise exception 'Complete current publication required before finalization'; end if;
   update public.playoff_round_runs set finalized_at=clock_timestamp() where round_id=r.id;
   update public.playoff_rounds set status='finalized',updated_at=clock_timestamp() where id=r.id;
   return;
 end if;
 if p_action is distinct from 'update' or jsonb_typeof(p_updates) is distinct from 'array' then raise exception 'Invalid scoring action'; end if;
 -- Keep the scores, rankings and ratings from the same successful run.
 -- Never finalize a cached run after a subsequent incomplete correction.
 if p_publication is null and r.status='scored' then
   update public.playoff_rounds set publication_pending=true,updated_at=clock_timestamp() where id=r.id;
   return;
 end if;
 for g in select * from jsonb_to_recordset(p_updates) as x(id bigint,external_game_id text,game_status text,home_score integer,away_score integer) loop
   if not exists(select 1 from public.playoff_games where id=g.id and round_id=r.id and external_game_id=g.external_game_id and external_game_id ~ '^[0-9]+$' and
      (game_status is distinct from 'post' or g.game_status='post') and (game_status is distinct from 'in' or g.game_status<>'pre')) or g.game_status is null or g.game_status not in ('pre','in','post') then raise exception 'Invalid ESPN update (TEST preserved)'; end if;
   update public.playoff_games set game_status=g.game_status,home_score=g.home_score,away_score=g.away_score,updated_at=clock_timestamp() where id=g.id;
 end loop;
 delete from public.playoff_round_results where round_id=r.id;
 delete from public.playoff_round_runs where round_id=r.id;
 if p_publication is null then
   update public.playoff_rounds set status=case when exists(select 1 from public.playoff_games where round_id=r.id and (game_date<=now() or game_status in('in','post'))) then 'locked' else 'open' end,updated_at=clock_timestamp() where id=r.id;
   return;
 end if;
 if jsonb_typeof(p_publication->'results') is distinct from 'array' or jsonb_typeof(p_publication->'standings') is distinct from 'array' or
   not exists(select 1 from public.playoff_games where round_id=r.id) or
   exists(select 1 from public.playoff_games where round_id=r.id and game_status is distinct from 'post') then raise exception 'FINAL games and complete results required'; end if;
 select count(*) into participants from (select user_id from public.playoff_qb_picks where round_id=r.id union select user_id from public.playoff_team_paths where round_id=r.id union select p.user_id from public.playoff_picks p join public.playoff_games gm on gm.id=p.game_id where gm.round_id=r.id) u;
 if participants=0 or jsonb_array_length(p_publication->'results')<>participants then raise exception 'Incomplete participants'; end if;
 update public.playoff_rounds set status='scored',publication_pending=false,updated_at=clock_timestamp() where id=r.id;
 source:=public.playoff_scoring_state(p_season)-'runs'-'results';
 insert into public.playoff_round_runs(round_id,source,standings) values(r.id,source,p_publication->'standings');
 if exists(select 1 from jsonb_array_elements(p_publication->'results') x where (x->>'round_id')::bigint is distinct from r.id) then raise exception 'Wrong publication round'; end if;
 insert into public.playoff_round_results select * from jsonb_populate_recordset(null::public.playoff_round_results,p_publication->'results');
 if exists(select 1 from public.playoff_round_results s where s.round_id=r.id and (s.round_order<>r.round_order or
   jsonb_array_length(s.pick_results)<>(select count(*) from public.playoff_games where round_id=r.id) or
   not exists(select from public.playoff_qb_picks q where q.round_id=r.id and q.user_id=s.user_id
     and q.qb_id=s.selected_qb_id and q.selected_espn_athlete_id is not null
     and q.selected_espn_athlete_id=s.qb_result->>'selected_espn_athlete_id'
     and s.qb_consumed=(s.qb_result->>'actual_espn_athlete_id'=q.selected_espn_athlete_id)
     and coalesce(s.qb_result->>'actual_espn_athlete_id','') ~ '^[0-9]{1,18}$'
     and jsonb_typeof(s.qb_result->'passer_rating')='number'
     and not exists(
       select from public.playoff_games gm where gm.round_id=r.id and not exists (
         select from jsonb_array_elements(s.pick_results) detail
         where (detail->>'game_id')::bigint=gm.id and
           case when gm.id=any(q.missed_game_ids) then
             detail @> '{"missed":true,"points":0,"adjusted_points":0}'::jsonb and not (detail ? 'pick_id')
           else exists(select from public.playoff_picks p where p.game_id=gm.id and p.user_id=s.user_id
             and p.id=(detail->>'pick_id')::bigint) end))) or
   not exists(select 1 from public.playoff_team_paths where round_id=r.id and user_id=s.user_id and team=s.path_team))) then raise exception 'Incoherent publication'; end if;
end $$;
revoke all on function public.publish_playoff_scoring(integer,bigint,text,jsonb,jsonb,jsonb) from public,anon,authenticated;
grant execute on function public.publish_playoff_scoring(integer,bigint,text,jsonb,jsonb,jsonb) to service_role;

create or replace function public.advance_playoff_round_atomic(
 p_season integer,p_round_key text,p_actor uuid,p_expected jsonb,p_games jsonb
) returns jsonb language plpgsql security definer set search_path='' as $$
declare
 s public.settings; src public.playoff_rounds; dest public.playoff_rounds;
 keys text[]:=array['wild_card','divisional','conference','super_bowl'];
 n integer:=array_position(keys,p_round_key); i integer; conf text; alive text[]; ranked text[];
 pairs jsonb; batch jsonb; state jsonb; pair jsonb; answer jsonb; receipt public.playoff_round_advances;
begin
 if p_season is null or n is null or n>=4 then raise exception 'No next round (Super Bowl refused)'; end if;
 perform pg_catalog.pg_advisory_xact_lock(20260924,p_season);
 -- Reference tables precede playoff tables, settings last, as in lifecycle 2B-1.
 lock table public.qbs,public.teams,public.users in share row exclusive mode;
 lock table public.playoff_seeds,public.playoff_rounds,public.playoff_games,public.playoff_picks,public.playoff_qb_picks,public.playoff_team_paths,public.playoff_round_runs,public.playoff_round_results,public.playoff_round_advances in share row exclusive mode;
 select * into s from public.settings where id=1 for update;
 if s.id is null or s.current_season is distinct from p_season or s.phase is distinct from 'playoffs' or s.regular_writes_paused is not false then raise exception 'Active playoffs season required'; end if;
 if not exists(select 1 from public.users where id=p_actor and is_admin=true) then raise exception 'Administrator required'; end if;
 select * into src from public.playoff_rounds where season=p_season and round_key=p_round_key;
 select * into receipt from public.playoff_round_advances where source_round_id=src.id;
 -- A source round is the stable idempotency key. Never advance a different round on retry.
 if receipt.source_round_id is not null then return receipt.result; end if;
 if src.id is null or src.status<>'scored' then raise exception 'Scored round required'; end if;
 state:=public.playoff_scoring_state(p_season);
 if p_expected is null or p_expected->'scoring' is distinct from state or
    p_expected->'context' is distinct from jsonb_build_object('id',s.id,'current_season',s.current_season,'current_week',s.current_week,'phase',s.phase,'revision',s.revision,'regular_finalized_at',s.regular_finalized_at,'playoff_reminders_enabled',s.playoff_reminders_enabled,'regular_writes_paused',s.regular_writes_paused)
 then raise exception 'Stale advance snapshot'; end if;
 if exists(select 1 from public.playoff_rounds where season=p_season and (round_order not between 1 and 4 or round_key is distinct from keys[round_order] or (round_order>n and status<>'draft'))) then raise exception 'Invalid round chain'; end if;
 if (select count(*)<>14 or count(finalized_at)<>14 or count(distinct finalized_at)<>1 from public.playoff_seeds where season=p_season) then raise exception 'Frozen seeds required'; end if;
 foreach conf in array array['AFC','NFC'] loop
  if (select array_agg(seed::integer order by seed) from public.playoff_seeds where season=p_season and conference=conf) is distinct from array[1,2,3,4,5,6,7] then raise exception 'Invalid seed slots'; end if;
 end loop;
 select array_agg(team) into alive from public.playoff_seeds where season=p_season;
 -- Reconstruct the full chain from original seeds, including the #1 bye without a fake game.
 for i in 1..n+1 loop
  pairs:='[]';
  if i=4 then
   select array_agg(team order by conference) into ranked from public.playoff_seeds where season=p_season and team=any(alive);
   if cardinality(ranked)<>2 or (select count(distinct conference) from public.playoff_seeds where season=p_season and team=any(alive))<>2 then raise exception 'Conference champions required'; end if;
   pairs:=jsonb_build_array(jsonb_build_object('home_team',ranked[1],'away_team',ranked[2]));
  else
   foreach conf in array array['AFC','NFC'] loop
    select array_agg(team order by seed) into ranked from public.playoff_seeds where season=p_season and conference=conf and team=any(alive);
    if cardinality(ranked) is distinct from (case i when 1 then 7 when 2 then 4 else 2 end) then raise exception 'Invalid survivors'; end if;
    if i=1 then
     pairs:=pairs||jsonb_build_array(jsonb_build_object('home_team',ranked[2],'away_team',ranked[7]),jsonb_build_object('home_team',ranked[3],'away_team',ranked[6]),jsonb_build_object('home_team',ranked[4],'away_team',ranked[5]));
    elsif i=2 then
     pairs:=pairs||jsonb_build_array(jsonb_build_object('home_team',ranked[1],'away_team',ranked[4]),jsonb_build_object('home_team',ranked[2],'away_team',ranked[3]));
    else pairs:=pairs||jsonb_build_array(jsonb_build_object('home_team',ranked[1],'away_team',ranked[2]));
    end if;
   end loop;
  end if;
  if i<=n then
   select coalesce(jsonb_agg(to_jsonb(g)),'[]') into batch from public.playoff_games g join public.playoff_rounds r on r.id=g.round_id where r.season=p_season and r.round_order=i;
   if exists(select 1 from jsonb_array_elements(batch) g where coalesce(g->>'external_game_id','') !~ '^[0-9]+$' or g->>'game_status' is distinct from 'post' or g->>'home_score' is null or g->>'away_score' is null or (g->>'home_score')::int<0 or (g->>'away_score')::int<0 or g->>'home_score'=g->>'away_score') then raise exception 'Official FINAL games required; TEST preserved'; end if;
  else
   batch:=p_games;
   if batch is null or jsonb_typeof(batch)<>'array' then raise exception 'Official next games required'; end if;
   if exists(select 1 from jsonb_array_elements(batch) g where g->>'game_status' is distinct from 'pre' or g->>'home_score' is not null or g->>'away_score' is not null) then raise exception 'Unstarted next games required'; end if;
  end if;
  if jsonb_array_length(batch)<>jsonb_array_length(pairs) then raise exception 'Incomplete matchups'; end if;
  for pair in select value from jsonb_array_elements(pairs) loop
   if (select count(*) from jsonb_array_elements(batch) g where
      (g->>'home_team'=pair->>'home_team' and g->>'away_team'=pair->>'away_team') or
      (i=4 and g->>'home_team'=pair->>'away_team' and g->>'away_team'=pair->>'home_team'))<>1 then raise exception 'Invalid survivors or reseeding'; end if;
  end loop;
  if i<=n then
   select array_agg(t) into alive from unnest(alive) t where not exists(select 1 from jsonb_array_elements(batch) g where t=case when (g->>'home_score')::int>(g->>'away_score')::int then g->>'away_team' else g->>'home_team' end);
  end if;
 end loop;
 select * into dest from public.playoff_rounds where season=p_season and round_order=n+1;
 if dest.id is not null and (dest.status<>'draft' or
   exists(select 1 from public.playoff_qb_picks where round_id=dest.id) or
   exists(select 1 from public.playoff_team_paths where round_id=dest.id) or
   exists(select 1 from public.playoff_round_runs where round_id=dest.id) or
   exists(select 1 from public.playoff_picks p join public.playoff_games g on g.id=p.game_id where g.round_id=dest.id) or
   exists(select 1 from public.playoff_games where round_id=dest.id and (game_status is distinct from 'pre' or game_date<=clock_timestamp() or home_score is not null or away_score is not null or coalesce(external_game_id,'') !~ '^[0-9]+$')))
 then raise exception 'Incompatible target; existing data preserved'; end if;
 -- Recheck every prepared kickoff after locks, using wall time (now() is frozen
 -- at transaction start). This covers new games as well as existing target games.
 if exists(select 1 from jsonb_array_elements(p_games) g
   where g->>'game_date' is null or (g->>'game_date')::timestamptz<=clock_timestamp())
 then raise exception 'Prepared kickoff reached; advance refused'; end if;
 -- Reuse canonical publication validation BEFORE target changes invalidate its source snapshot.
 perform public.publish_playoff_scoring(p_season,src.id,'finalize',state,'[]',null);
 state:=public.playoff_scoring_state(p_season);
 perform public.manage_playoff_round(p_season,'advance',p_round_key,p_games,jsonb_build_object('rounds',state->'rounds','games',state->'games'));
 select * into dest from public.playoff_rounds where season=p_season and round_order=n+1;
 answer:=jsonb_build_object('source_round_id',src.id,'target_round_id',dest.id,'source_status','finalized','target_status','open');
 insert into public.playoff_round_advances(source_round_id,target_round_id,actor,result) values(src.id,dest.id,p_actor,answer);
 return answer;
end $$;
revoke all on function public.advance_playoff_round_atomic(integer,text,uuid,jsonb,jsonb) from public,anon,authenticated;
grant execute on function public.advance_playoff_round_atomic(integer,text,uuid,jsonb,jsonb) to service_role;

create or replace function public.claim_pool_reminder(p_event_key text)
returns boolean language plpgsql security definer set search_path='' as $$
declare e public.push_notification_events; r public.playoff_rounds; kickoff timestamptz; local_clock time;
begin
 select * into e from public.push_notification_events where event_key=p_event_key for update;
 if e.event_key is null or e.notification_type not in('regular_five_hour','playoff_open','playoff_h24','playoff_morning') or
   e.reminder_context is null or e.status<>'pending' or e.sent_at is not null or e.reminder_attempted_at is not null or e.reminder_cancelled_at is not null or e.scheduled_for>now() then return false; end if;
 if not public.lifecycle_notification_allowed(e.notification_type) then return false; end if;
 if not exists(select 1 from public.users where id=e.user_id) then return false; end if;
 if e.notification_type='regular_five_hour' then
  if not exists(select 1 from public.settings where current_week=e.week and current_season=e.season) or not exists(select 1 from public.season_participants where season=e.season and user_id=e.user_id and confirmed) or
    not exists(select 1 from public.qb_selection_weeks where season=e.season and week=e.week and started_at=(e.reminder_context->>'cycle')::timestamptz) or
    exists(select 1 from public.qb_picks where season=e.season and week=e.week and user_id=e.user_id) or
    exists(select 1 from public.games where season=e.season and week=e.week and is_pool_eligible=true and game_date<=now()) then return false; end if;
  local_clock:=(now() at time zone 'America/Toronto')::time;
  if local_clock>='22:00'::time or local_clock<'08:30'::time then return false; end if;
 else
  select * into r from public.playoff_rounds where id=(e.reminder_context->>'round_id')::bigint for share;
  if r.id is null or r.season<>(select current_season from public.settings where id=1) or r.status<>'open' then return false; end if;
  select min(game_date) into kickoff from public.playoff_games where round_id=r.id and external_game_id ~ '^[0-9]+$';
  if kickoff is null or kickoff<=now() or exists(select 1 from public.playoff_games where round_id=r.id and game_status in('in','post')) then return false; end if;
  if e.notification_type='playoff_h24' and (kickoff-interval '24 hours'>now() or kickoff-interval '24 hours'<r.reminder_opened_at) then return false; end if;
  if e.notification_type='playoff_morning' and (((kickoff at time zone 'America/Toronto')::date+time '08:30') at time zone 'America/Toronto'>now() or
    ((kickoff at time zone 'America/Toronto')::date+time '08:30') at time zone 'America/Toronto'<r.reminder_opened_at) then return false; end if;
  -- A submission is atomic, even if some games were missed. Never send a
  -- delayed opening reminder to someone who has already submitted.
  if not exists(select from public.season_participants where season=r.season and user_id=e.user_id and confirmed)
    or exists(select from public.playoff_qb_picks where round_id=r.id and user_id=e.user_id)
    or kickoff<=clock_timestamp() then return false; end if;
 end if;
 update public.push_notification_events set reminder_attempted_at=clock_timestamp() where event_key=e.event_key;
 return true;
end $$;
revoke all on function public.claim_pool_reminder(text) from public,anon,authenticated;
grant execute on function public.claim_pool_reminder(text) to service_role;

commit;
