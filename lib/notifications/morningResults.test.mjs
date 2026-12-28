import test from 'node:test';
import assert from 'node:assert/strict';
import {morningResults,morningWindow} from './morningResults.mjs';
import {playoffNotices} from './playoffMorning.mjs';

const clock=()=>new Date('2026-12-28T13:00:00Z');
const context={current_season:2026,current_week:16,phase:'regular',regular_finalized_at:null};
const game={season:2026,season_type:'regular',week:16,game_date:'2026-12-28T01:20:00Z',
  is_pool_eligible:true,home_team:'Cowboys',away_team:'Jaguars',home_score:21,away_score:28,result_status:'final'};
const qb={id:78,event_key:'qb-final-week-16-user-u',season:2026,user_id:'u',notification_type:'qb_final',
  status:'pending',sent_at:null,qb_final_attempted_at:null,qb_final_payload:{actualQbName:'Caleb Williams',opponent:'Packers',passerRating:82.4}};
function mock(games=[game],events=[],state={}) {
  const messages=[];
  const tables={games,weekly_scores:[{week:16,season:2026,user_id:'u',final_score:'4.944000'}],push_notification_events:events};
  const client={
    async rpc(name,args){
      if(name==='playoff_scoring_state')return {data:state};
      assert.equal(name,'claim_regular_ranking');
      const e=events.find(e=>e.event_key===args.p_event_key);
      if(!e || e.ranking_attempted_at)return {data:false};
      e.ranking_attempted_at=clock().toISOString();return {data:true};
    },
    from(table){
      const filters=[];let patch,inserts,single=false,ignore=false;
      const q={select(){return q;},order(){return q;},single(){single=true;return q;},maybeSingle(){return q.single();},
        eq(k,v){filters.push(r=>r[k]===v);return q;},is(k,v){return q.eq(k,v);},
        in(k,v){filters.push(r=>v.includes(r[k]));return q;},
        like(k,v){filters.push(r=>r[k].startsWith(v.slice(0,-1)));return q;},
        lte(k,v){filters.push(r=>r[k]<=v);return q;},not(k,op,v){filters.push(r=>r[k]!==v);return q;},
        update(data){patch=data;return q;},
        insert(row){inserts=[row];return q;},
        upsert(data,options){assert.equal(options.onConflict,'event_key');ignore=options.ignoreDuplicates;inserts=data;return q;},
        then(resolve,reject){return Promise.resolve().then(()=>{
          let data=tables[table].filter(row=>filters.every(f=>f(row)));
          if(patch)for(const row of data)Object.assign(row,patch);
          if(inserts){
            data=[];
            for(const row of inserts){
              if(events.some(e=>e.event_key===row.event_key)){if(ignore)continue;return {error:{code:'23505'}};}
              const saved={id:events.length+100,ranking_attempted_at:null,sent_at:null,...row};
              events.push(saved);data.push(saved);
            }
          }
          return {data:structuredClone(single?data[0]:data)};
        }).then(resolve,reject);}
      };return q;
    },
  };
  const send=async v=>{messages.push(v);return {sent:1,results:[{success:true}]};};
  return {messages,tables,run:(settings=context,now=clock)=>morningResults(client,settings,send,send,now)};
}

test('Toronto dates include late games and follow both clock changes',()=>{
  for (const [date,day] of [['2026-11-01','2026-10-31'],['2027-03-14','2027-03-13'],['2027-01-01','2026-12-31']]) {
    assert.equal(morningWindow(new Date(date+'T12:30:00Z')).day,day);
    assert.equal(morningWindow(new Date(date+'T12:29:59Z')),null);
    assert.equal(morningWindow(new Date(date+'T17:01:00Z')),null);
  }
});

test('screenshot replay: a single eligible Sunday game, three versions, one daily push per person',async()=>{
  const old=[9,10,11].map(v=>({id:v,season:2026,week:16,user_id:'u',notification_type:'rankings_updated',
    event_key:'regular-rankings-2026-week-16-v'+v+'-user-u',status:'pending',sent_at:null,ranking_attempted_at:null,
    scheduled_for:'2026-12-28T12:30:00.000Z',ranking_payload:{version:v,score:v===11?4.944:4.120}}));
  const h=mock([game,{...game,is_pool_eligible:false},{...game,season:2025}],old);
  for(let i=0;i<7;i++)h.tables.weekly_scores.push({user_id:'p'+i,week:16,season:2026,final_score:10-i/2});
  await Promise.all([h.run(),h.run()]);
  h.tables.weekly_scores[0].final_score=6;
  await h.run();
  assert.equal(h.messages.length,8);
  assert.deepEqual(h.messages.filter(m=>m.userId==='u').map(m=>m.body),
    ['Après le match Jaguars @ Cowboys, tu es 8e cette semaine avec 4.944 pts.']);
  assert.ok(old.slice(0,3).every(e=>e.status==='superseded'));
});

test('one combined summary on Christmas, one separate unclaimed QB push, no turn change',async()=>{
  const turn={...qb,id:2,notification_type:'qb_turn',event_key:'turn'};
  const h=mock(['2026-12-25T18:00Z','2026-12-25T21:30Z','2026-12-26T01:15Z'].map(game_date=>({...game,game_date})),[{...qb},turn]);
  const run=()=>h.run(context,()=>new Date('2026-12-26T12:40Z'));
  await run();await run();
  assert.deepEqual(h.messages.map(m=>m.notificationLog.type),['qb_final','rankings_updated']);
  assert.match(h.messages[0].body,/82\.4/);
  assert.equal(h.messages[1].body,'Après les derniers matchs, tu es 1er cette semaine avec 4.944 pts.');
  assert.equal(turn.status,'pending');
});
test('new pool week, unchanged standings and Monday night use the previous week',async()=>{
  const h=mock([{...game,game_date:'2026-12-29T01:15Z'}]);
  await h.run({...context,current_week:17},()=>new Date('2026-12-29T13:00Z'));
  assert.equal(h.messages.length,1);
});
test('no standings for a postponed game, non-pool day, closed season, or mid-day publication',async()=>{
  for(const games of [[],[{...game,result_status:null}],[{...game,is_pool_eligible:false}],[{...game,season_type:'post'}]]) {
    const h=mock(games);await h.run();assert.deepEqual(h.messages,[]);
  }
  const h=mock();await h.run({...context,phase:'offseason'});await h.run(context,()=>new Date('2026-12-28T22:00Z'));
  assert.deepEqual(h.messages,[]);
});

function playoffs(){
 const round={round_key:'divisional',season:2026,round_order:2,id:20,status:'locked'};
 const first={id:1,round_id:20,external_game_id:'1234',game_status:'post',game_date:'2027-01-24T01:00Z',
  away_team:'Bears',home_team:'Lions',away_score:39,home_score:35};
 return {rounds:[round],games:[first,{...first,id:2,external_game_id:'1235',away_team:'Bills',home_team:'Jets',
   game_date:'2027-01-24T21:00Z',game_status:'pre',away_score:null,home_score:null}],
  qbPicks:[{user_id:'a',round_id:20,qb_id:'ca',selected_team:'Bears',selected_qb_name:'Caleb Williams',selected_espn_athlete_id:'5'},
    {user_id:'b',round_id:20,selected_team:'Jets',missed_game_ids:[1]}],
  paths:[{user_id:'a',round_id:20,team:'Bears'},{user_id:'b',round_id:20,team:'Jets'}],
  picks:[{user_id:'a',game_id:1,picked_team:'Bears',predicted_spread:4}],
  results:[{user_id:'a',round_order:1,path_alive:true,path_games_played:1}],runs:[],
  seeds:[{team:'Bears',espn_team_id:'3'},{team:'Lions',espn_team_id:'4'}],
  teams:[{name:'Bears',espn_abbr:'CHI'},{name:'Lions',espn_abbr:'DET'}]};
}
const offline=async()=>{throw Error('offline');};
test('provisional series use completed games and surviving path only, a missed game scores zero, no fake rating',async()=>{
 const state=playoffs(),before=structuredClone(state);
 const list=await playoffNotices(state,2026,'2027-01-23',offline);
 assert.equal(list.length,2);
 assert.match(list[0].title,/provisoire/);
 assert.match(list[0].body,/1er cette ronde avec 4.000 pts. Points avant/);
 assert.match(list[1].body,/2e cette ronde avec 0.000 pts/);
 assert.deepEqual(state,before);
 state.games[0].external_game_id='TEST-123';
 assert.deepEqual(await playoffNotices(state,2026,'2027-01-23',offline),[]);
});
test('confirmed passer receives a distinct zero rating, incomplete passing stats never create zero',async()=>{
 const state=playoffs();
 const provider=value=>async()=>({ok:true,json:async()=>({
  header:{id:'1234',season:{year:2026,type:3},competitions:[{status:{type:{state:'post',completed:true}},competitors:[
   {homeAway:'away',team:{id:'3',abbreviation:'CHI'},score:'39'},{homeAway:'home',team:{id:'4',abbreviation:'DET'},score:'35'}]}]},
  boxscore:{players:[{team:{id:'3',name:'Bears'},statistics:[{name:'passing',labels:['RTG'],athletes:[
   {athlete:{id:'5',displayName:'Caleb Williams'},stats:[value]}]}]}]}
 })});
 for(const value of ['0',null,'','--']){
   const list=await playoffNotices(state,2026,'2027-01-23',provider(value));
   assert.equal(list.filter(n=>n.type==='playoff_qb_final').length,value==='0'?1:0);
 }
});
test('published round uses stored ranks, no simultaneous duplicates and no second rating after a correction',async()=>{
 const state=playoffs();state.rounds[0].status='finalized';state.games.pop();state.runs=[{round_id:20}];
 state.results=[{user_id:'a',round_id:20,round_rank:1,final_score:3.7,qb_result:{
   actual_qb_name:'Caleb Williams',passer_rating:92.5,team:'Bears',game_id:1}}];
 const h=mock([],[],state),run=()=>h.run({...context,phase:'playoffs'},()=>new Date('2027-01-24T13:00Z'));
 await Promise.all([run(),run()]);state.results[0].final_score=4;await run();
 assert.equal(h.messages.length,2);
 assert.match(h.messages[1].body,/3.700 pts/);
 assert.ok(h.messages.every(m=>m.lifecycleScope==='playoffs'));
});

test('a deployment between two cron passes never duplicates a previously claimed version',async()=>{
 const h=mock([game],[{season:2026,week:16,user_id:'u',event_key:'regular-rankings-2026-week-16-v11-user-u',
   notification_type:'rankings_updated',ranking_attempted_at:'2026-12-28T12:54Z',status:'sent'}]);
 await h.run();assert.deepEqual(h.messages,[]);
});
