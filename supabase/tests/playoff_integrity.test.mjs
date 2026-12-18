import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {fixtureSchedule,response} from '../../lib/playoffs/roundFixtures.mjs';
import {scoringFixture,fixtureQBId} from '../../lib/playoffs/scoringFixtures.mjs';
import {completeUpdate} from '../../lib/playoffs/scoringOperations.mjs';
import {advanceRound} from '../../lib/playoffs/atomicAdvance.mjs';

const f=scoringFixture(2026), [actor,late,third]=f.users;
const qbs=Object.fromEntries(f.seeds.map(({team,espn_team_id},i)=>[team,{
 id:fixtureQBId(100+i),name:'QB '+team,athlete:String(500+i),teamId:espn_team_id
}]));
const read=file=>readFile(new URL(file,import.meta.url),'utf8');
const migration=file=>read('../migrations/'+file+'.sql');
const json=value=>value===null?null:JSON.stringify(value);
const eventId=game=>game.external_game_id.replace('TEST-','');

async function setup(db) {
 for(const file of ['lifecycle_fixture.sql','lifecycle_transition_fixture.sql'])await db.exec(await read(file));
 await db.exec('update settings set current_season=2026');
 for(const uid of f.users)await db.query('insert into users(id,is_admin) values($1,$2)',[uid,uid===actor]);
 for(const [team,q] of Object.entries(qbs)){
  await db.query('insert into qbs(id,name,team,espn_athlete_id) values($1,$2,$3,$4)',[q.id,q.name,team,q.athlete]);
  await db.query('insert into teams(name,espn_abbr) values($1,$1)',[team]);
 }
 for(const file of ['202609240001_playoff_seeds','202609250001_playoff_round_admin','202609290001_playoff_scoring',
   '202609300001_notification_reminders','202610010001_playoff_results_season_guard','202610040001_lifecycle_foundation',
   '202610050001_regular_final_publication','202610070001_lifecycle_transition','202610080001_playoff_atomic_advance',
   '202610090001_lifecycle_completion']){
  const source=await migration(file);
  if(file.startsWith('202610090001')){
   await db.exec(source.slice(0,source.indexOf('-- END REGULAR WRITE PAUSE BOOTSTRAP'))+'commit;');
   await db.exec('update settings set regular_writes_paused=true where id=1');
  }
  await db.exec(source);
 }
 await db.exec("update settings set regular_writes_paused=false where id=1; update settings set phase='playoffs' where id=1");
 await db.exec('insert into season_participants(season,user_id,confirmed) select 2026,id,true from users on conflict(season,user_id) do update set confirmed=true');
 await db.exec('grant select on settings,playoff_rounds,playoff_games to authenticated');
 for(const table of ['playoff_picks','playoff_qb_picks','playoff_team_paths']){
  await db.exec('grant select on '+table+' to authenticated; create policy baseline on '+table+' for select to authenticated using(true)');
 }
 const source=await migration('20261217144709_playoff_integrity');
 await db.exec(source);
 await db.exec(source);
 await db.query('select sync_playoff_seeds(2026,$1::jsonb)',[json(f.seeds)]);
 await db.exec('select finalize_playoff_seeds(2026,(select captured_at from playoff_seeds limit 1))');
 for(const {round:r} of f.batches)await db.query('insert into playoff_rounds(season,round_key,round_name,round_order,status) values(2026,$1,$2,$3,$4)',[r.round_key,r.round_name,r.round_order,r.round_order===1?'open':'draft']);
 for(const g of f.batches[0].games)await db.query("insert into playoff_games(round_id,external_game_id,game_date,home_team,away_team,game_status) values(1,$1,$2,$3,$4,'pre')",[eventId(g),g.game_date,g.home_team,g.away_team]);
}

test('four rounds through the current lifecycle, countdown, RLS, scoring and advances',{skip:!process.env.PGLITE_MODULE},async t=>{
 const {PGlite}=await import(pathToFileURL(process.env.PGLITE_MODULE).href);
 const db=new PGlite();
 const rows=async(s,args=[])=>(await db.query(s,args)).rows;
 const one=async(...args)=>(await rows(...args))[0];
 const sql=s=>db.exec(s);
 const state=async()=>(await one('select playoff_scoring_state(2026) data')).data;
 try{
  await setup(db);
  const client={
   from(table){
    return {
     select(columns){this.columns=columns;return this;},
     eq(_,value){this.id=value;return this;},
     async single(){assert.equal(table,'settings');return {data:await one('select '+this.columns+' from settings where id=1')};},
     async maybeSingle(){assert.equal(table,'playoff_round_advances');return {data:await one('select source_round_id from playoff_round_advances where source_round_id=$1',[this.id])};}
    };
   },
   async rpc(name,p){
    if(name==='playoff_scoring_state')return {data:await state()};
    try{
     if(name==='advance_playoff_round_atomic'){
      await one('select advance_playoff_round_atomic($1,$2,$3,$4,$5)',[p.p_season,p.p_round_key,p.p_actor,json(p.p_expected),json(p.p_games)]);
     }else{
      assert.equal(name,'publish_playoff_scoring');
      await one('select publish_playoff_scoring($1,$2,$3,$4,$5,$6)',[p.p_season,p.p_round_id,p.p_action,json(p.p_expected),json(p.p_updates),json(p.p_publication)]);
     }
     return {error:null};
    }catch(error){return {error};}
   }
  };
  const as=async(uid,fn)=>{
   await one("select set_config('request.jwt.claim.sub',$1,false)",[uid]);
   await sql('set role authenticated');
   try{return await fn();}finally{await sql('reset role');}
  };
  const clock=async id=>(await one('select playoff_round_clock($1) data',[id])).data.eligible_game_ids;
  const gamePicks=games=>games.map(g=>({game_id:g.id,picked_team:g.away_team==='AFC7'?'AFC7':g.home_team,predicted_spread:7}));
  const submit=(id,games,team,path='AFC7',athlete=qbs[team].athlete,total=id===4?42:null)=>
   one('select submit_playoff_round($1,$2,$3,$4,$5,$6)',[id,qbs[team].id,path,json(gamePicks(games)),total,athlete]);
  const gameCount=async(table)=>(await one('select count(*)::int n from '+table)).n;
  const first=(await state()).games;
  const thirdGame=first.find(g=>g.home_team==='NFC3');
  assert.equal(first.length,6);
  await as(actor,async()=>{
   assert.equal((await clock(1)).length,6);
   await assert.rejects(sql('delete from playoff_picks'),/permission denied/);
   await assert.rejects(submit(1,first.slice(1),'AFC7'),/disponibles/);
   await assert.rejects(submit(1,first,'AFC7','AFC7','12345'),/titulaire/);
  });
  // Commit past the deadline in one transaction. No partial picks or path.
  await sql('begin');
  await db.query("update playoff_games set game_date=clock_timestamp()+interval '400 ms' where id=$1",[thirdGame.id]);
  await as(third,()=>submit(1,first,'AFC7'));
  await sql('select pg_sleep(.45)');
  await assert.rejects(sql('commit'),/commencé/);
  assert.equal(await gameCount('playoff_picks'),0);
  assert.equal(await gameCount('playoff_team_paths'),0);
  await sql("update season_participants set confirmed=false where user_id='"+third+"'");
  await as(third,async()=>{
   assert.deepEqual(await clock(1),[]);
   await assert.rejects(submit(1,first,'AFC7'),/admissible/);
  });
  await sql("update season_participants set confirmed=true where user_id='"+third+"'");
  for(const [i,batch] of f.batches.entries()){
   const id=i+1,roundKey=batch.round.round_key;
   const games=(await state()).games.filter(g=>g.round_id===id);
   assert.equal(games.length,[6,4,2,1][i]);
   const team=['AFC7','NFC1','NFC3','AFC7'][i];
   await as(actor,async()=>{
    if(i===1)await assert.rejects(submit(id,games,'AFC7'),/already used/);
    if(i===3)await assert.rejects(submit(id,games,team,'AFC7',qbs[team].athlete,null),/Super Bowl/);
    await submit(id,games,team);
    await assert.rejects(submit(id,games,team),/already exists/);
   });
   await as(late,async()=>{
    for(const table of ['playoff_picks','playoff_qb_picks','playoff_team_paths'])
     assert.equal((await rows('select * from '+table)).filter(r=>r.round_id===id||games.some(g=>g.id===r.game_id)).length,0);
   });
   const missed=i===0?games.filter(g=>['NFC2','NFC3'].includes(g.home_team)):i<3?games.filter(g=>g.away_team==='AFC7'):[];
   if(missed.length){
    await db.query("update playoff_games set game_status='in' where id=$1",[missed[0].id]);
    if(i===0)await db.query("update playoff_games set game_date=now()-interval '1 hour' where id=$1",[missed[1].id]);
    await db.query("update playoff_rounds set status='locked' where id=$1",[id]);
   }
   const available=games.filter(g=>!missed.includes(g));
   await as(late,async()=>{
    assert.equal((await clock(id)).length,available.length);
    assert.equal((await rows('select p.id from playoff_picks p join playoff_games g on g.id=p.game_id where g.round_id=$1',[id])).length,missed.length);
    if(missed.length){
     await assert.rejects(submit(id,games,team),/disponibles/);
     await assert.rejects(submit(id,available,missed[0].home_team),/indisponible/);
    }
    if(i===0)await assert.rejects(submit(id,available,team,missed[0].home_team),/nouveau parcours/);
    if(i===1)await assert.rejects(submit(id,available,team,'NFC1'),/Surviving/);
    await submit(id,available,team);
    assert.equal((await rows('select * from playoff_qb_picks where round_id=$1',[id])).length,2);
   });
   const snap=await state();
   const receipt=snap.qbPicks.find(q=>q.round_id===id&&q.user_id===late);
   assert.equal(receipt.missed_game_ids.length,missed.length);
   assert.equal(receipt.selected_espn_athlete_id,qbs[team].athlete);
   assert.equal(snap.picks.filter(p=>p.user_id===late&&games.some(g=>g.id===p.game_id)).length,available.length);
   if(i===0)await sql("update qbs set espn_athlete_id='9000',name='Another starter' where team='AFC7'");
   await db.query("update playoff_games set game_status='in' where round_id=$1",[id]);
   await as(third,async()=>{
    assert.deepEqual(await clock(id),[]);
    await assert.rejects(submit(id,games,team),/commencé/);
   });
   const fetchGame=(rating='100')=>async url=>{
    const ext=new URL(url).searchParams.get('event');
    const g=batch.games.find(g=>eventId(g)===ext);
    const competitors=['away','home'].map(side=>{
     const key=g[side+'_team'];
     return {homeAway:side,team:{id:qbs[key].teamId,abbreviation:key},score:String(g[side+'_score'])};
    });
    const players=competitors.map(({team})=>{
     const q=qbs[team.abbreviation];
     return {team,statistics:[{name:'passing',labels:['RTG'],athletes:[{athlete:{id:q.athlete,displayName:q.name},stats:[rating]}]}]};
    });
    return response({header:{id:ext,season:{year:2026,type:3},competitions:[{status:{type:{state:'post',completed:true}},competitors}]},boxscore:{players}})();
   };
   const update=rating=>completeUpdate(client,{season:2026,roundKey},fetchGame(rating));
   const result=await update();
   assert.deepEqual(result.warnings,[],roundKey+': '+result.warnings.join(','));
   const scored=await state();
   const record=scored.results.find(r=>r.round_id===id&&r.user_id===late);
   assert.equal(record.qb_result.actual_espn_athlete_id,qbs[team].athlete);
   assert.equal(record.qb_result.selected_qb_name,qbs[team].name);
   assert.equal(record.qb_consumed,true);
   assert.equal(record.path_team,'AFC7');
   assert.equal(record.path_multiplier,id);
   if(i===1||i===2)assert.equal(record.path_adjusted_points,0);
   for(const g of missed)assert.deepEqual(record.pick_results.find(p=>p.game_id===g.id),
     {game_id:g.id,missed:true,points:0,adjusted_points:0,margin_error:null});
   if(!i){
    await sql("update qbs set espn_athlete_id='"+qbs.AFC7.athlete+"',name='QB AFC7' where team='AFC7'");
    assert.equal((await update(null)).warnings.length,1);
    const incomplete=await state();
    assert.deepEqual(incomplete.results,scored.results);
    assert.deepEqual(incomplete.games,scored.games);
    assert.equal(incomplete.rounds.find(r=>r.id===id).publication_pending,true);
    await assert.rejects(completeUpdate(client,{season:2026,roundKey,action:'finalize'}),/publication/);
    await assert.rejects(advanceRound(client,{season:2026,roundKey,actor}),/calculée/);
    assert.deepEqual((await update()).warnings,[]);
   }
   if(i<3){
    const next=f.batches[i+1];
    const schedule=fixtureSchedule(next.games,next.round.round_key);
    schedule.season.year=2026;
    schedule.events.forEach((event,n)=>{event.season.year=2026;event.id=eventId(next.games[n]);});
    await assert.rejects(advanceRound(client,{season:2026,roundKey,actor:late},response(schedule)),/Administrator/);
    await advanceRound(client,{season:2026,roundKey,actor},response(schedule));
   }else{
    assert.equal(record.super_bowl_total_error,1);
    await one("select manage_season_lifecycle('finish',2026,(select revision from settings where id=1),$1,'{}')",[actor]);
   }
   t.diagnostic(roundKey+' · '+games.length+' games · '+missed.length+' missed · path ×'+record.path_multiplier);
  }
  const end=await state();
  assert.equal(end.results.length,8);
  assert.equal(end.games.length,13);
  assert.ok(end.rounds.every(r=>r.status==='finalized'));
  assert.equal((await one('select phase from settings')).phase,'offseason');
  await assert.rejects(sql("update playoff_picks set predicted_spread=1"),/immutable/);
 }finally{await db.close();}
});
