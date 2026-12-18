import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {loadLifecycle, requireActiveSeason} from './context.mjs';
import {ROUNDS, RoundError} from '../playoffs/rounds.mjs';

// Execute the real handlers with local auth/database dependencies; no network.
for (const name of ['playoff-seeds','playoff-rounds']) {
  test(name + ': only current Admin can read. Only active playoffs can update or advance', async () => {
    const source = (await readFile(new URL(`../../app/api/admin/${name}/route.js`,import.meta.url),'utf8'))
      .replace(/^import .*;\n/gm,'').replace('export async function POST','async function POST');
    const profile = {is_admin:true, must_change_password:false};
    const context = {id:1,current_season:2026,current_week:5,phase:'regular',revision:0,
      regular_finalized_at:null,playoff_reminders_enabled:false,regular_writes_paused:false};
    const calls = [];
    const client = {
      auth:{getUser:async()=>({data:{user:{id:'real-user'}}})},
      from(){return {select(){return this;},eq(){return this;},maybeSingle:async()=>({data:profile}),single:async()=>({data:context})};},
    };
    const handler = new Function('NextResponse','createClient','requireActiveSeason','loadLifecycle','readPlayoffSeeds',
      'manageRound','ROUNDS','RoundError',source+';return POST;')(
      {json:(body,options)=>({body,status:options?.status||200})},()=>client,requireActiveSeason,loadLifecycle,
      async()=>{calls.push('read');return [];},async(_,args)=>{calls.push(args);return {};},ROUNDS,RoundError);
    const request = async (action='read', season=2026, confirmed=true, token=true) =>
      (await handler({headers:{get:()=>token?'Bearer test':null},
        json:async()=>({action, season, roundKey:'wild_card', confirmed, regularSeasonComplete:true})})).status;

    assert.equal(await request('read',2026,true,false),401);
    assert.equal(await request(),200);
    profile.is_admin=false;
    assert.equal(await request(),403);
    profile.is_admin=true;
    profile.must_change_password=true;
    assert.equal(await request(),403);
    profile.must_change_password=false;
    assert.equal(await request('read',2099),409);
    for (const action of ['sync','prepare','finalize']) assert.equal(await request(action),400);
    assert.equal(calls.length,1);
    if (name==='playoff-rounds') {
      assert.equal(calls[0].withTracker,false);
      for (const phase of ['regular','offseason']) {
        context.phase=phase;
        for (const action of ['update','advance']) assert.equal(await request(action),409);
      }
      context.phase='playoffs';
      context.regular_writes_paused=true;
      assert.equal(await request('advance'),409);
      context.regular_writes_paused=false;
      assert.equal(await request('advance',2026,false),400);
      assert.equal(await request('update',2025),409);
      assert.equal(await request('finalize'),400);
      assert.equal(calls.length,1);
      for (const action of ['read','update','advance']) {
        assert.equal(await request(action),200);
        assert.deepEqual(calls.at(-1), {action,season:2026,roundKey:'wild_card',actor:'real-user',withTracker:true});
      }
    }
  });
}
