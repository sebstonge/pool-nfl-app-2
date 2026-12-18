import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { member, other, quoteSql, withNativeQbFixture } from './qb_native_fixture.mjs';

const native = { skip: !process.env.QB_TEST_PG_BIN };
const migration = new URL('../migrations/20261217144709_playoff_integrity.sql', import.meta.url);

async function withPlayoffs(task) {
  await withNativeQbFixture(async db => {
    await db.sql(await readFile(migration, 'utf8'));
    await db.sql(`
      update public.settings set phase='playoffs' where id=1;
      insert into public.playoff_rounds(id,season,round_key,round_name,round_order,status)
        values(1,2026,'wild_card','Wild Card',1,'open');
      insert into public.playoff_games(id,round_id,external_game_id,game_date,home_team,away_team,game_status) values
        (11,1,'5011',now()+interval '1 day','Chiefs','Broncos','pre'),
        (12,1,'5012',now()+interval '2 days','Bills','Commanders','pre');`);
    const qb = await db.scalar("select id from public.qbs where espn_athlete_id='123';");
    const before = await db.criticalState();
    await task(db, qb);
    assert.deepEqual(await db.criticalState(), before);
  });
}

function submission(qb, user, { late = false, spread = 3 } = {}) {
  const picks = [{ game_id: 12, picked_team: 'Bills', predicted_spread: spread }];
  if (!late) picks.unshift({ game_id: 11, picked_team: 'Chiefs', predicted_spread: 2 });
  return `set local request.jwt.claim.sub=${quoteSql(user)}; set local role authenticated;
    select public.submit_playoff_round(1,${quoteSql(qb)},'Bills',${quoteSql(JSON.stringify(picks))}::jsonb,null,'123');`;
}

async function receipt(db, user) {
  return JSON.parse(await db.sql(`select jsonb_build_object(
    'predictions', (select jsonb_agg(jsonb_build_array(game_id,predicted_spread) order by game_id)
      from public.playoff_picks where user_id='${user}'),
    'path', (select jsonb_agg(team) from public.playoff_team_paths where user_id='${user}'),
    'quarterback', (select jsonb_agg(jsonb_build_array(qb_id,selected_qb_name,selected_espn_athlete_id,selected_team,missed_game_ids))
      from public.playoff_qb_picks where user_id='${user}')); `));
}

const expected = (qb, late = false) => ({
  predictions: late ? [[12, 3]] : [[11, 2], [12, 3]],
  path: ['Bills'], quarterback: [[qb, 'Bills QB', '123', 'Bills', late ? [11] : []]],
});
const empty = { predictions: null, path: null, quarterback: null };

async function observe(db, condition) {
  for (let attempt = 0; attempt < 120; attempt++) {
    if (await db.scalar(`select exists(select from pg_stat_activity a where ${condition});`) === 't') return;
    await pause(20);
  }
  assert.fail(`Concurrent session not observed: ${condition}`);
}

// Separate psql processes and an independent observer prove real contention.
// A scheduler that starts the second submission too late must fail the test.
async function race(db, holder, contender) {
  const start = (label, sql) => db.startSql(`set application_name='${label}';
    begin; ${sql} commit;`).done.catch(error => error);
  const first = start('series_first', holder);
  await observe(db, "a.application_name='series_first' and a.wait_event='PgSleep'");
  const second = start('series_second', contender);
  await observe(db, `a.application_name='series_second' and a.wait_event_type='Lock'
    and (select pid from pg_stat_activity where application_name='series_first')=any(pg_blocking_pids(a.pid))
    and clock_timestamp() < (select game_date from public.playoff_games where id=11)`);
  const [held, result] = await Promise.all([first, second]);
  if (held instanceof Error) throw held;
  return result;
}

test('two concurrent participants may select the same playoff QB independently', native, async () => {
  await withPlayoffs(async (db, qb) => {
    const result = await race(db, `${submission(qb, member)} select pg_sleep(2);`, submission(qb, other));
    if (result instanceof Error) throw result;
    for (const user of [member, other]) assert.deepEqual(await receipt(db, user), expected(qb));
  });
});

test('two simultaneous submissions by one participant preserve only the first complete ballot', native, async () => {
  await withPlayoffs(async (db, qb) => {
    const error = await race(db, `${submission(qb, member)} select pg_sleep(2);`,
      submission(qb, member, { spread: 9 }));
    assert.match(error.message, /Submission already exists/);
    assert.deepEqual(await receipt(db, member), expected(qb));
    assert.deepEqual(await receipt(db, other), empty);
  });
});

test('a submission waiting across kickoff must be reviewed before submitting only the remaining games', native, async () => {
  await withPlayoffs(async (db, qb) => {
    await db.sql("update public.playoff_games set game_date=clock_timestamp()+interval '3 seconds' where id=11;");
    const error = await race(db, `select pg_advisory_xact_lock(20260924,2026);
      select pg_sleep_until((select game_date from public.playoff_games where id=11));`, submission(qb, member));
    assert.match(error.message, /Matchs disponibles modifiés/);
    assert.deepEqual(await receipt(db, member), empty);
    await db.sql(`begin; ${submission(qb, member, { late: true })} commit;`);
    assert.deepEqual(await receipt(db, member), expected(qb, true));
  });
});

test('an accepted statement committed after kickoff rolls back the predictions, QB and path together', native, async () => {
  await withPlayoffs(async (db, qb) => {
    await db.sql("update public.playoff_games set game_date=clock_timestamp()+interval '2 seconds' where id=11;");
    await assert.rejects(db.sql(`begin; ${submission(qb, member)}
      reset role; select pg_sleep_until((select game_date from public.playoff_games where id=11));
      commit;`), /Un match a commencé/);
    assert.deepEqual(await receipt(db, member), empty);
  });
});
