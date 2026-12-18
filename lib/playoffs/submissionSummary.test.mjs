import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {readFile} from 'node:fs/promises';
import {submissionSummary,loadSubmissionSummary} from './submissionSummary.mjs';
import {readRoundData} from './roundOperations.mjs';

const now = Date.parse('2099-01-18T18:00:00Z');
const first = new Date(now - 1800000).toISOString();
const last = new Date(now + 3600000).toISOString();
const games = [
  {id:1, game_date:first, game_status:'pre'},
  {id:2, game_date:last, game_status:'in'},
  {id:3, game_date:last, game_status:'pre'},
];
const round = {round_order:3, id:17, status:'locked', round_key:'conference'};
const members = ['Alex', 'Béatrice', 'Charly', 'David', 'Émile'].map((name,i)=>({
  user_id:'private-'+i, users:{display_name:name,real_name:'hidden',email:'secret'},
}));
const receipts = [
  {user_id:'private-0', created_at:'2099-01-18T15:20:00Z', missed_game_ids:[], qb_id:'private'},
  {user_id:'private-1', created_at:'2099-01-18T17:55:00Z', missed_game_ids:[1,2]},
];
const history = [
  {user_id:'private-0', round_order:2},
  {user_id:'private-0', round_order:1},
  {user_id:'private-4', round_order:1}, // gap prevents returning
];
const fixture={round,games,members,receipts,history};

test('admin round tracker counts receipts, excludes previous gaps, lists first entrants without exposing selections',()=>{
  const status = submissionSummary(fixture, now);
  assert.deepEqual(status, {
    total:4,completed:2,onTime:1,late:1,percentage:50,remaining:1,nextKickoffInMs:3600000,
    pending:['Charly','David'],
    submitted:[{name:'Alex',missed:0,submittedAt:receipts[0].created_at},{name:'Béatrice',missed:2,submittedAt:receipts[1].created_at}],
  });
  assert.doesNotMatch(JSON.stringify(status),/private|hidden|secret|Émile|qb_id/);
  assert.equal(submissionSummary({...fixture, members:[], receipts:[]},now).percentage,0);
});

test('individual locks change pending eligibility, never classify on-time receipts as late after kickoff',()=>{
  const allFresh = games.map(g=>({...g,game_status:'pre'}));
  const at = t => submissionSummary({...fixture,games:allFresh}, t);
  assert.equal(at(Date.parse(first)-1).remaining,3);
  assert.equal(at(Date.parse(first)).remaining,2);
  assert.equal(at(Date.parse(last)-1).remaining,2);
  assert.equal(at(Date.parse(last)).remaining,0);
  assert.equal(at(Date.parse(last)).onTime,1);
  assert.deepEqual(at(Date.parse(last)).pending,['Charly','David']);
  assert.equal(submissionSummary({...fixture, games:[games[2]]},Date.parse(last)).remaining,0);
  assert.equal(submissionSummary({...fixture, round:{...round,status:'scored'}},now).remaining,0);
});

test('admin tracker scopes confirmed membership, current receipt and prior results to this season and round',async()=>{
  const queries=[];
  const tables={season_participants:members,playoff_qb_picks:receipts,playoff_round_results:history};
  const client={from(table){
    const filters=[];
    return {select(fields){queries.push([table,fields,filters]);return this;},
      eq(...args){filters.push(args);return this;},in(...args){filters.push(args);return this;},
      then(resolve){resolve({data:tables[table]});}};
  }};
  const result=await loadSubmissionSummary(client,2098,{current:round,games},[{round_order:1,id:14},{round_order:2,id:16},round,{round_order:4,id:18}]);
  assert.equal(result.total,4);
  assert.deepEqual(queries,[
    ['season_participants','user_id,users(display_name,real_name)',[['season',2098],['confirmed',true]]],
    ['playoff_qb_picks','user_id,created_at,missed_game_ids',[['round_id',17]]],
    ['playoff_round_results','user_id,round_order',[['round_id',[14,16]]]],
  ]);
});

test('tracker failure leaves the active round readable and never claims zero submissions',async()=>{
  const queried=[];
  const client={from(table){
    queried.push(table);
    const data=table==='playoff_rounds'?[round]:[];
    return {select(){return this;},eq(){return this;},in(){return this;},order(){return this;},
      then(resolve){resolve({data,error:table==='season_participants'?Error('denied'):null});}};
  }};
  const preview=await readRoundData(client,2098);
  assert.equal(queried.includes('season_participants'),false);
  assert.equal(preview.submissions,undefined);
  const result=await readRoundData(client,2098,true);
  assert.equal(result.submissionsUnavailable,true);
  assert.equal(result.submissions,undefined);
  assert.equal(result.rounds[0].id,17);
});

test('compact Admin status lists Toronto times, missed games and actionable or closed states',async()=>{
  const require=createRequire(import.meta.url), React=require('react');
  const {renderToStaticMarkup}=require('react-dom/server');
  const {code}=await require('next/dist/build/swc').transform(await readFile(new URL('../../app/admin/playoffs/SubmissionCard.js',import.meta.url),'utf8'),
    {filename:'SubmissionCard.jsx',jsc:{parser:{syntax:'ecmascript',jsx:true},transform:{react:{runtime:'automatic'}}},module:{type:'commonjs'}});
  const component={};
  new Function('require','exports',code)(id=>id.endsWith('.css')?{}:require(id),component);
  const render=t=>renderToStaticMarkup(React.createElement(component.default,{roundName:'Finales de conférence',summary:submissionSummary(fixture,t)}));
  const html=render(now);
  for (const word of ['50 %','2 matchs manqués','Heure de Toronto','Peuvent encore soumettre','Charly','Alex','1 match encore disponible'])assert.ok(html.includes(word),word);
  assert.match(html,/10\D+20/);
  const end=render(Date.parse(last));
  assert.match(end,/Soumissions fermées/);
  assert.doesNotMatch(end,/Peuvent encore soumettre/);
});
