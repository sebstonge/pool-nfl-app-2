import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout as wait } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import {
  admin, exchangeSql, member, other, prepareQbFixture, quoteSql, readQbCriticalState,
  signedExchange, withNativeQbFixture,
} from './qb_native_fixture.mjs';

import { createScheduledObservationHandler } from '../../scripts/qb-announcements/scheduled.mjs';
import { buildQbRecommendations } from '../../lib/qb-observation/recommendations.mjs';
import { manualQbDecision } from '../../lib/qb-observation/manualDecision.mjs';

const secondAdmin = '00000000-0000-0000-0000-000000000004';
const native = { skip: !process.env.QB_TEST_PG_BIN };
const embedded = { skip: !process.env.PGLITE_MODULE };
const catalogue = { skip: native.skip && embedded.skip };
const withCatalogueFixture = native.skip ? withEmbeddedQbFixture : withNativeQbFixture;
const stale = /périmée.*Rafraîchis/i;
const staleRpc = error => error.code === '40001' && stale.test(error.message);
const reasonOutlet = 'https://api.sleeper.app/v1/players/nfl?position=QB';
const schedulesOutlet = 'https://github.com/nflverse/nflverse-data/releases/download/schedules/games.csv.gz';
const resolutionMigration = new URL('../migrations/20261210004026_qb_weekly_signal_resolution.sql', import.meta.url);
const uncertaintyMigration = new URL('../migrations/20261216161141_regular_qb_uncertainty.sql', import.meta.url);
const uncertainty = async (db, week = 5, actor = member, season = 2026) => {
  const result = JSON.parse(await db.asRole(actor, `select public.read_regular_qb_uncertainty(${season},${week});`));
  return Object.fromEntries(Object.entries(result).map(([slot, row]) => {
    assert.deepEqual(Object.keys(row).sort(), ['athlete', 'kickoff']);
    assert.ok(Number.isSafeInteger(row.kickoff) && row.kickoff > 0);
    return [slot, row.athlete];
  }));
};
async function migrate(db, { resolution = true, participantQ = true } = {}) {
  const migration = new URL('../migrations/20261124102217_qb_manual_recommendation_review.sql', import.meta.url);
  const catalogue = new URL('../migrations/20261204041401_qb_catalogue_team_slots.sql', import.meta.url);
  await db.sql('create table public.qb_history(qb_id uuid not null references public.qbs(id));');
  const before = await db.criticalState();
  await db.sql(await readFile(migration, 'utf8'));
  await db.sql(await readFile(catalogue, 'utf8'));
  if (resolution) {
    await db.sql(await readFile(resolutionMigration, 'utf8'));
    if (participantQ) await db.sql(await readFile(uncertaintyMigration, 'utf8'));
  }
  const after = await db.criticalState();
  assert.deepEqual({ ...after, catalog: after.catalog.map(({ catalogue_team_id, ...row }) => row) }, before);
}

async function withEmbeddedQbFixture(task) {
  const moduleUrl = pathToFileURL(process.env.PGLITE_MODULE);
  const { PGlite } = await import(moduleUrl.href);
  const { pgcrypto } = await import(new URL('contrib/pgcrypto.js', moduleUrl).href);
  const instance = new PGlite({ extensions: { pgcrypto } });
  const sql = async text => {
    const result = await instance.exec(`reset role; set request.headers = '{"x-pool-regular-schema":"20261009"}';\n${text}`);
    const row = result.at(-1)?.rows[0];
    if (!row) return '';
    const [value] = Object.values(row);
    return value && typeof value === 'object' ? JSON.stringify(value) : String(value ?? '');
  };
  const asRole = (actor, text) => sql(
    `set request.jwt.claim.sub = ${quoteSql(actor)}; set role authenticated;\n${text}`
  );
  const secret = randomBytes(32).toString('hex');
  try {
    await prepareQbFixture(sql, secret);
    return await task({ sql, scalar: sql, asRole, criticalState: () => readQbCriticalState(sql), secret });
  } finally {
    await instance.close();
  }
}

const enableManual = db => db.sql(`update qb_observation.regular_menu_config
  set manual_admin_enabled = true where singleton;`);
const qbId = (db, espnId) => db.scalar(`select id from public.qbs where espn_athlete_id = ${quoteSql(espnId)};`);
const adminMenu = async db => JSON.parse(await db.asRole(admin, 'select public.read_regular_qb_menu_admin();'));
const team = menu => menu.teams.find(row => row.abbr === 'WAS');
const pick = (id, actor = member, expected = null, week = 5) => `insert into public.qb_picks
  (season,week,user_id,qb_id,selected_espn_athlete_id)
  values (2026,${week},${quoteSql(actor)},${quoteSql(id)},${expected == null ? 'null' : quoteSql(expected)}) returning id;`;
const business = ({ catalog, ...state }) => state;
const ledger = async db => JSON.parse(await db.sql(`select coalesce(jsonb_agg(to_jsonb(d) order by confirmed_at),'[]'::jsonb)
  from qb_observation.regular_qb_manual_decisions d;`));
const observationLog = async db => JSON.parse(await db.asRole(admin, 'select public.read_qb_observation_log();'));
const suggested = { name: 'Suggested QB', id: '101' };
const flags = async db => JSON.parse(await db.sql(`select jsonb_build_array(
  enabled, automation_enabled, manual_admin_enabled) from qb_observation.regular_menu_config;`));

async function claimObservation(db) {
  // Retain report history but make the next fake observation slot available.
  await db.sql(`update qb_observation.runs set period =
    (select least(coalesce(min(period),0),0)-1 from qb_observation.runs) where period >= 0;`);
  const claim = JSON.parse(await db.sql(exchangeSql(signedExchange(db.secret, 'claim'))));
  assert.equal(claim.status, 'claimed');
  return claim.payload;
}

function observationReport(db, claim, {
  candidate = null, priorState = null, reason = 'sleeper_unavailable', title = null, injuryStatus = 'Out',
} = {}) {
  const { runId, season, week, revision, firstKickoffAt, baseline } = claim;
  const { id, name } = baseline.WAS;
  const previousQB = { id, name };
  const observedAt = new Date().toISOString();
  const reportedQB = { ...previousQB, team: 'WAS', status: 'Active', injuryStatus };
  const newQB = candidate === true ? suggested : candidate;
  const absences = injuryStatus === 'Out'
    ? [{ ...previousQB, team: 'WAS', since: observedAt, reason: 'sleeper_unavailable' }]
    : [];
  const sleeper = priorState ? priorState.sleeper : {
    attemptedAt: observedAt, fetchedAt: observedAt, players: newQB
      ? [reportedQB, { ...newQB, team: 'WAS', status: 'Active', injuryStatus: null }]
      : [reportedQB],
  };
  const decisions = [{
    team: 'WAS', match: { id: claim.round ? claim.eventIds[0] : String(5000 + week), opponent: 'BUF', kickoffAt: firstKickoffAt },
    previousQB, newQB, espnAthleteId: newQB?.id ?? null, url: title ? schedulesOutlet : reasonOutlet,
    status: 'ambiguous', reason, title,
  }];
  const raw = JSON.stringify({
    mode: 'observation', runId, season, week, revision, firstKickoffAt,
    ...(claim.round && { roundId: claim.round.id, roundKey: claim.round.key }),
    status: 'completed', observedAt, errors: [],
    decisions,
    sourceState: {
      version: 1, observedAt, sleeper,
      absences: priorState?.absences ?? absences,
      signals: decisions.map(({ team }) => ({
        team, key: reason === 'sleeper_unavailable' ? `exclude:${reason}` : `review:${reason}`,
      })),
    },
  });
  return exchangeSql(signedExchange(db.secret, 'report', raw));
}

async function observe(db, { expectCurrent = true, ...options } = {}) {
  const claim = await claimObservation(db);
  const { runId, baseline } = claim;
  const report = JSON.parse(await db.sql(observationReport(db, claim, options)));
  assert.equal(report.status, 'stored');
  const log = JSON.parse(await db.asRole(admin, 'select public.read_qb_observation_log();'));
  const entry = log.entries.find(row => row.runId === runId);
  assert.equal(entry?.currentSignal, expectCurrent);
  const state = JSON.parse(await db.scalar(`select source_state from qb_observation.runs where run_id = ${quoteSql(runId)};`));
  return { entry, state, baseline };
}

const expireSleeperClaim = db => db.sql(`update qb_observation.runs
  set sleeper_requested_at = sleeper_requested_at - interval '25 hours',
      source_state = jsonb_set(jsonb_set(source_state, '{sleeper,attemptedAt}',
        to_jsonb(qb_observation.iso(clock_timestamp() - interval '25 hours'))), '{sleeper,fetchedAt}',
        to_jsonb(qb_observation.iso(clock_timestamp() - interval '25 hours')))
  where source_state is not null;`);

async function readCard(db, entry) {
  const menu = await adminMenu(db);
  const row = team(menu);
  assert.ok(row);
  if (menu.manualOpen) assert.match(row.reviewState, /^[a-f0-9]{64}$/);
  else assert.equal(row.reviewState, null);
  // A valid-looking forged token cannot open the gate.
  return { entryId: entry.entryId, runId: entry.runId, state: row.reviewState ?? '0'.repeat(64) };
}

const sqlText = value => value == null ? 'null' : quoteSql(value);
function actionSql(card, selection, { actor = admin, confirmed = true, athlete = null, team = 'WAS' } = {}) {
  return `select public.manage_regular_qb_recommendation(${quoteSql(actor)}, ${quoteSql(selection)},
    ${quoteSql(card.entryId)}, ${quoteSql(card.runId)}, ${quoteSql(card.state)}, ${quoteSql(team)},
    ${confirmed}, ${sqlText(athlete?.id)}, ${sqlText(athlete?.name)});`;
}
const apply = (db, card, selection, options) => db.sql(`set role service_role; ${actionSql(card, selection, options)}`);

async function reserveAndSeedHistory(db) {
  const current = await qbId(db, '99');
  const id = await db.asRole(member, pick(current));
  await db.sql(`insert into public.qb_ratings
      (season, week, qb_id, passer_rating, actual_qb_name, actual_espn_athlete_id)
    values (2026,4,${quoteSql(current)},98.2,'Current QB','99');
    insert into public.weekly_scores (season,week,user_id,base_points,multiplier,final_score)
    values (2026,4,${quoteSql(member)},2,1.5,3);`);
  const snapshot = await db.criticalState();
  assert.equal(snapshot.qb_picks[0].selected_espn_athlete_id, '99');
  assert.equal(snapshot.qb_picks[0].id, id);
  assert.equal(snapshot.reservations, null);
  assert.equal(team(await adminMenu(db)).reserved, true);
  return snapshot;
}

test('manual confirmation is service-only, Admin-authorized, opt-in and independent of the two disabled flags', embedded, async () => {
  await withEmbeddedQbFixture(async db => {
    await migrate(db);
    assert.deepEqual(await flags(db), [false, false, false]);
    const { entry } = await observe(db);
    const card = await readCard(db, entry);
    const before = await db.criticalState();
    await assert.rejects(apply(db, card, 'current', { actor: member }), /Administrator required/i);
    await assert.rejects(db.asRole(admin, actionSql(card, 'current')), /permission denied/i);
    await assert.rejects(db.sql(`set role anon; ${actionSql(card, 'current')}`), /permission denied/i);
    await assert.rejects(apply(db, card, 'current'), /désactivé/i);
    await enableManual(db);
    assert.deepEqual(await flags(db), [false, false, true]);
    assert.equal((await adminMenu(db)).manualOpen, true);
    const fresh = await readCard(db, entry);
    await assert.rejects(apply(db, fresh, 'current', { confirmed: false }), /confirmation/i);
    await assert.rejects(apply(db, fresh, 'current', { team: 'BUF' }), staleRpc);
    await assert.rejects(db.asRole(admin, 'select * from qb_observation.regular_qb_manual_decisions'), /permission denied/i);
    assert.deepEqual(await db.criticalState(), before);
    assert.deepEqual(await ledger(db), []);
  });
});

test('Admin permissions and participant Q migration survive rollback, reinstall and removal with previous decisions', catalogue, async () => {
  await withCatalogueFixture(async db => {
    await migrate(db, { participantQ: false });
    await enableManual(db);
    const { entry } = await observe(db);
    await apply(db, await readCard(db, entry), 'current');
    const before = await db.criticalState();
    const oldLog = await ledger(db);
    const protections = () => db.scalar(`select md5(jsonb_agg(jsonb_build_array(
      p.oid, pg_get_functiondef(p.oid), p.proacl) order by p.oid)::text)
      from pg_proc p where p.pronamespace in ('qb_observation'::regnamespace,'public'::regnamespace)
        and p.prokind='f' and p.proname not in ('regular_qb_uncertainty','read_regular_qb_uncertainty');`);
    const initial = await protections();
    const sql = await readFile(uncertaintyMigration, 'utf8');
    const count = () => db.scalar(`select count(*) from pg_proc where oid in (
      to_regprocedure('public.read_regular_qb_uncertainty(integer,integer)'),
      to_regprocedure('qb_observation.regular_qb_uncertainty(integer,integer)'));`);
    await db.sql(sql.replace(/commit;\s*$/i, 'rollback;'));
    assert.equal(await count(), '0');
    await db.sql(sql);
    await db.sql(sql);
    assert.equal(await count(), '2');
    assert.equal(await protections(), initial);
    assert.deepEqual(await uncertainty(db), {});
    const acl = JSON.parse(await db.scalar(`select jsonb_object_agg(r, jsonb_build_array(
      has_function_privilege(r,'public.read_regular_qb_uncertainty(integer,integer)','execute'),
      has_schema_privilege(r,'qb_observation','usage'),
      has_table_privilege(r,'qb_observation.runs','select'),
      has_table_privilege(r,'qb_observation.entries','select'),
      has_table_privilege(r,'qb_observation.regular_qb_manual_decisions','select')))
      from (values ('anon'), ('authenticated'), ('authenticator'), ('service_role')) roles(r);`));
    for (const [role, grants] of Object.entries(acl)) {
      assert.deepEqual(grants, [role === 'authenticated',false,false,false,false], role);
    }
    await db.sql(`begin;
      drop function public.read_regular_qb_uncertainty(integer,integer);
      drop function qb_observation.regular_qb_uncertainty(integer,integer);
      commit;`);
    assert.equal(await count(), '0');
    assert.equal(await protections(), initial);
    assert.deepEqual(await ledger(db), oldLog);
    assert.deepEqual(await db.criticalState(), before);
    assert.equal((await adminMenu(db)).reviewed[0].outcome,'maintained');
  });
});

test('participant Q returns only the starter identity to confirmed members, including on a submitted pick', catalogue, async () => {
  await withCatalogueFixture(async db => {
    await migrate(db);
    const slot = await qbId(db, '99');
    assert.deepEqual(await uncertainty(db), {});
    await observe(db, { candidate: true, injuryStatus: 'Questionable', reason: 'nflverse_projection' });
    assert.deepEqual(await uncertainty(db), { [slot]: '99' });
    const before = await reserveAndSeedHistory(db);
    assert.deepEqual(await uncertainty(db), { [slot]: '99' });
    assert.deepEqual(await uncertainty(db, 5, other), { [slot]: '99' });
    assert.deepEqual(await uncertainty(db, 5, secondAdmin), {});
    assert.deepEqual(await uncertainty(db, 4), {});
    assert.deepEqual(await uncertainty(db, 5, member, 2025), {});
    await assert.rejects(db.sql('set role anon; select public.read_regular_qb_uncertainty(2026,5);'), /permission denied/i);
    await assert.rejects(db.asRole(member, 'select * from qb_observation.entries;'), /permission denied/i);
    await assert.rejects(db.asRole(member, 'select * from qb_observation.regular_qb_manual_decisions;'), /permission denied/i);
    await assert.rejects(db.asRole(member, 'select public.read_qb_observation_log();'), /admin/i);
    assert.deepEqual(await flags(db), [false, false, false]);
    assert.deepEqual(await db.criticalState(), before);
  });
});

// The selected QB plays after the league opener. Neither game is eligible
// for predictions, just as in a real week with out-of-pool QB matchups.
const addThursdayGame = db => db.sql(`insert into public.teams(name,espn_abbr) values
    ('New York Giants','NYG'), ('Philadelphia Eagles','PHI');
  insert into public.games(external_game_id,season,week,home_team,away_team,game_date,is_pool_eligible)
    values ('5004',2026,5,'New York Giants','Philadelphia Eagles',now()+interval '4 hours',false);`);

test('participant Q freezes at the first kickoff, ignoring a repeated report received late', catalogue, async () => {
  await withCatalogueFixture(async db => {
    await migrate(db);
    await addThursdayGame(db);
    await enableManual(db);
    const slot = await qbId(db, '99');
    const initial = await observe(db, { reason: 'source_missing', injuryStatus: 'Questionable' });
    const pending = await claimObservation(db);
    const late = observationReport(db, pending, { priorState: initial.state, reason: 'source_missing' });
    assert.deepEqual(await uncertainty(db), { [slot]: '99' });
    await db.sql(`update public.games set game_date=clock_timestamp() where external_game_id='5004';`);
    assert.equal((await adminMenu(db)).manualOpen, false);
    assert.deepEqual(await uncertainty(db), { [slot]: '99' });
    assert.equal(JSON.parse(await db.sql(late)).status, 'stored');
    assert.deepEqual(await uncertainty(db), { [slot]: '99' });
    assert.equal((await observationLog(db)).entries[0].currentSignal, false);
    assert.deepEqual(await flags(db), [false, false, true]);
  });
});

test('a late report about a former candidate cannot reopen a different resolved recommendation', catalogue, async () => {
  await withCatalogueFixture(async db => {
    await migrate(db);
    await addThursdayGame(db);
    await enableManual(db);
    const original = await observe(db, { candidate: true, reason: 'source_missing', injuryStatus: null });
    const latest = await observe(db, {
      candidate: { name: 'Another QB', id: '102' }, priorState: original.state, reason: 'source_missing',
    });
    await apply(db, await readCard(db, latest.entry), 'current');
    assert.deepEqual(await uncertainty(db), {});
    const late = observationReport(db, await claimObservation(db), {
      candidate: true, priorState: latest.state, reason: 'source_missing',
    });
    await db.sql("update public.games set game_date=clock_timestamp() where external_game_id='5004';");
    assert.equal(JSON.parse(await db.sql(late)).status, 'stored');
    assert.deepEqual(await uncertainty(db), {});
  });
});

// Move the fixture clock, not the database clock or any production guard.
async function ageReport(db, hours) {
  await db.sql(`update public.qb_selection_weeks set started_at=now()-interval '16 hours';
    update qb_observation.runs set opened_at=(select started_at from public.qb_selection_weeks),
      dispatched_at=now()-interval '${hours} hours', observed_at=now()-interval '${hours} hours',
      harvested_at=now()-interval '${hours} hours';
    update qb_observation.entries set first_detected_at=now()-interval '${hours} hours',
      last_detected_at=now()-interval '${hours} hours';`);
}

test('six hours between collections keep the submitted Q but never extend Admin authority', catalogue, async () => {
  await withCatalogueFixture(async db => {
    await migrate(db);
    await addThursdayGame(db);
    await enableManual(db);
    const slot = await qbId(db, '99');
    await reserveAndSeedHistory(db);
    const { entry, state } = await observe(db);
    const card = await readCard(db, entry);
    assert.deepEqual(await uncertainty(db), { [slot]: '99' });
    const before = await db.criticalState();
    await ageReport(db, 6);
    assert.equal((await observationLog(db)).entries[0].currentSignal, false);
    await assert.rejects(apply(db, card, 'current'), stale);
    assert.deepEqual(await ledger(db), []);
    assert.deepEqual(await uncertainty(db), { [slot]: '99' });
    const next = await observe(db, { priorState: state });
    assert.deepEqual(await uncertainty(db), { [slot]: '99' });
    await apply(db, await readCard(db, next.entry), 'current');
    assert.deepEqual(await uncertainty(db), {});
    await db.sql("update public.games set game_date=clock_timestamp() where external_game_id='5004';");
    assert.deepEqual(await uncertainty(db), {});
    assert.deepEqual(await db.criticalState(), before);
  });
});

test('the participant deadline is the exact game kickoff and a QB in the opener loses Q at the weekly lock', catalogue, async () => {
  await withCatalogueFixture(async db => {
    await migrate(db);
    const slot = await qbId(db, '99');
    await observe(db);
    const kickoff = Number(await db.scalar(`select floor(extract(epoch from game_date)*1000)
      from public.games where external_game_id='5005';`));
    const read = () => db.asRole(member, 'select public.read_regular_qb_uncertainty(2026,5);').then(JSON.parse);
    assert.deepEqual(await read(), { [slot]: { athlete: '99', kickoff } });
    await db.sql("update public.games set game_date=clock_timestamp() where external_game_id='5005';");
    assert.deepEqual(await read(), {}, 'the opener must not keep Q until a score or rating arrives');
  });
});

test('a four-hour-old Q freezes on Thursday and expires only at the selected QB game, even outside the pool', catalogue, async () => {
  await withCatalogueFixture(async db => {
    await migrate(db);
    await addThursdayGame(db);
    await observe(db);
    const slot = await qbId(db, '99');
    await ageReport(db, 10);
    await db.sql("update public.games set game_date=now()-interval '6 hours', home_score=7, away_score=0 where external_game_id='5004';");
    const data = JSON.parse(await db.asRole(member, 'select public.read_regular_qb_uncertainty(2026,5);'));
    assert.equal(data[slot].kickoff, Number(await db.scalar(`select floor(extract(epoch from game_date)*1000)
      from public.games where external_game_id='5005';`)), 'an open tab must expire Q at the team game, not the league opener');
    assert.deepEqual(await uncertainty(db), { [slot]: '99' });
    assert.equal((await observationLog(db)).entries[0].currentSignal, false);
    assert.equal((await adminMenu(db)).manualOpen, false);
    assert.deepEqual(await uncertainty(db), { [slot]: '99' });
    await db.sql("update qb_observation.entries set dismissed_at=now();");
    assert.deepEqual(await uncertainty(db), { [slot]: '99' });
    assert.deepEqual(await uncertainty(db, 4), {});
    assert.deepEqual(await uncertainty(db, 6), {});
    await db.sql("update public.games set game_date=clock_timestamp() where external_game_id='5005';");
    assert.deepEqual(await uncertainty(db), {});
    await db.sql("update public.games set home_score=21, away_score=14 where external_game_id='5005';");
    assert.deepEqual(await uncertainty(db), {});
  });
});

test('failure, delay, partial outage and missing team evidence cannot clear a Q', catalogue, async () => {
  await withCatalogueFixture(async db => {
    await migrate(db);
    await addThursdayGame(db);
    const initial = await observe(db, { reason: 'source_missing', injuryStatus: 'Questionable' });
    const mark = { [await qbId(db, '99')]: '99' };
    for (const [status, key, errors] of [
      ['failed', null, [{ message: 'timeout' }]],
      ['completed', 'retain:source_missing', []],
      ['completed', 'retain:unchanged', [{ message: 'provider unavailable' }]],
      ['completed', null, []],
    ]) {
      const claim = await claimObservation(db);
      assert.deepEqual(await uncertainty(db), mark, 'in-flight report');
      const observedAt = new Date().toISOString();
      const body = { mode: 'observation', season: 2026, week: 5, runId: claim.runId, revision: claim.revision,
        firstKickoffAt: claim.firstKickoffAt, status, observedAt, errors, decisions: [],
        sourceState: status === 'failed' ? null : { ...initial.state, observedAt,
          signals: key ? [{ team: 'WAS', key }] : [] } };
      assert.equal(JSON.parse(await db.sql(exchangeSql(signedExchange(db.secret, 'report', JSON.stringify(body))))).status, 'stored');
      assert.deepEqual(await uncertainty(db), mark, key ?? status);
    }
    await db.sql("update public.games set game_date=clock_timestamp() where external_game_id='5004';");
    assert.deepEqual(await uncertainty(db), mark);
  });
});

test('a complete clean report clears the Q and a late report cannot revive it', catalogue, async () => {
  await withCatalogueFixture(async db => {
    await migrate(db);
    await addThursdayGame(db);
    const initial = await observe(db, { injuryStatus: 'Questionable', reason: 'source_missing' });
    assert.deepEqual(await uncertainty(db), { [await qbId(db, '99')]: '99' });
    const clean = await claimObservation(db);
    const observedAt = new Date().toISOString();
    const body = { mode: 'observation', season: 2026, week: 5, runId: clean.runId, revision: clean.revision,
      firstKickoffAt: clean.firstKickoffAt, status: 'completed', observedAt, errors: [], decisions: [],
      sourceState: { ...initial.state, observedAt, sleeper: { attemptedAt: observedAt, fetchedAt: observedAt,
        players: [{ ...clean.baseline.WAS, team: 'WAS', status: 'Active', injuryStatus: null }] },
        signals: [{ team: 'WAS', key: 'retain:unchanged' }] } };
    assert.equal(JSON.parse(await db.sql(exchangeSql(signedExchange(db.secret, 'report', JSON.stringify(body))))).status, 'stored');
    assert.deepEqual(await uncertainty(db), {});
    const late = observationReport(db, await claimObservation(db), { reason: 'source_missing', priorState: initial.state });
    await db.sql("update public.games set game_date=clock_timestamp() where external_game_id='5004';");
    assert.equal(JSON.parse(await db.sql(late)).status, 'stored');
    assert.deepEqual(await uncertainty(db), {});
  });
});

test('a maintained QB and its review remain settled over consecutive equivalent reports', catalogue, async () => {
  await withCatalogueFixture(async db => {
    await migrate(db);
    const reason = 'sleeper_return_review';
    const initial = await observe(db, { reason });
    await enableManual(db);
    const before = await db.criticalState();
    const card = await readCard(db, initial.entry);
    const outcome = JSON.parse(await apply(db, card, 'current'));
    assert.equal(outcome.outcome, 'maintained');
    assert.equal(outcome.espnAthleteId, '99');
    assert.deepEqual(await uncertainty(db), {});
    assert.deepEqual(await db.criticalState(), before);
    assert.deepEqual((await adminMenu(db)).reviewed, [{ entryId: card.entryId, runId: card.runId, outcome: 'maintained' }]);
    assert.equal((await ledger(db))[0].actor_id, admin);
    assert.equal((await observationLog(db)).entries.find(row => row.entryId === card.entryId).currentSignal, false);
    await assert.rejects(apply(db, card, 'current'), stale);
    const next = await observe(db, { priorState: initial.state, reason, expectCurrent: false });
    assert.equal(next.entry.entryId, card.entryId);
    assert.notEqual(next.entry.runId, card.runId);
    const later = await observe(db, { priorState: next.state, reason, expectCurrent: false });
    assert.deepEqual(await uncertainty(db), {});
    assert.deepEqual((await adminMenu(db)).reviewed, [
      { entryId: later.entry.entryId, runId: later.entry.runId, outcome: 'maintained' },
    ]);
    await assert.rejects(apply(db, await readCard(db, later.entry), 'current'), stale);
    assert.equal((await ledger(db)).length, 1);
    assert.deepEqual(await db.criticalState(), before);
  });
});

test('material candidate evidence reopens a review and the next week starts fresh', catalogue, async () => {
  await withCatalogueFixture(async db => {
    await migrate(db);
    const recent = 'Dernier titulaire connu selon nflverse';
    const projected = 'Titulaire projeté selon nflverse';
    const initial = await observe(db);
    await enableManual(db);
    await apply(db, await readCard(db, initial.entry), 'current');
    const firstCandidate = await observe(db, { candidate: true, title: recent, priorState: initial.state });
    await apply(db, await readCard(db, firstCandidate.entry), 'current');
    const same = await observe(db, {
      candidate: true, title: recent, priorState: firstCandidate.state, expectCurrent: false,
    });
    const stronger = await observe(db, { candidate: true, title: projected, priorState: same.state });
    assert.equal(stronger.entry.entryId, firstCandidate.entry.entryId);
    await apply(db, await readCard(db, stronger.entry), 'current');
    const nextCandidate = await observe(db, {
      candidate: { name: 'Different QB', id: '102' }, title: projected, priorState: stronger.state,
    });
    assert.notEqual(nextCandidate.entry.entryId, stronger.entry.entryId);
    await apply(db, await readCard(db, nextCandidate.entry), 'current');
    const returnedCandidate = await observe(db, { candidate: true, title: projected, priorState: nextCandidate.state });
    // A previously reviewed candidate can matter again after the Admin
    // has explicitly ruled on a different candidate in the meantime.
    assert.equal(returnedCandidate.entry.entryId, stronger.entry.entryId);
    await db.sql(`update public.settings set current_week=6 where id=1;
      insert into public.qb_selection_weeks(season,week,started_at) values(2026,6,now()-interval '1 minute');
      insert into public.games(external_game_id,season,week,home_team,away_team,game_date,is_pool_eligible)
        values('5006',2026,6,'Washington Commanders','Buffalo Bills',now()+interval '2 days',true);`);
    const next = await observe(db, { candidate: true, title: projected, priorState: returnedCandidate.state });
    assert.equal(next.entry.week, 6);
    assert.deepEqual(await uncertainty(db, 5), {});
    assert.deepEqual(await uncertainty(db, 6), { [await qbId(db, '99')]: '99' });
    assert.deepEqual((await adminMenu(db)).reviewed, []);
  });
});

test('the outgoing run is already settled and later claims use the confirmed catalogue QB', catalogue, async () => {
  await withCatalogueFixture(async db => {
    await migrate(db);
    const initial = await observe(db, { candidate: true });
    await enableManual(db);
    const outcome = JSON.parse(await apply(db, await readCard(db, initial.entry), 'suggested', { athlete: suggested }));
    assert.equal(outcome.espnAthleteId, suggested.id);
    assert.deepEqual(await uncertainty(db), {});
    const before = await db.criticalState();
    const next = await observe(db, { priorState: initial.state, reason: 'sleeper_return_review', expectCurrent: false });
    assert.deepEqual(next.baseline.WAS, suggested);
    const later = await observe(db, {
      priorState: next.state, reason: 'sleeper_return_review', expectCurrent: false,
    });
    assert.deepEqual(later.baseline.WAS, suggested);
    assert.deepEqual(await uncertainty(db), {});
    assert.equal((await ledger(db)).length, 1);
    assert.deepEqual(await db.criticalState(), before);

    // Simulate the next allowed source refresh on the replacement, who is
    // now explicitly out. This must supersede the Admin's earlier choice.
    await expireSleeperClaim(db);
    const injury = await observe(db);
    assert.deepEqual(injury.baseline.WAS, suggested);
    assert.equal(injury.entry.reason, 'sleeper_unavailable');
    assert.deepEqual(await uncertainty(db), { [await qbId(db, suggested.id)]: suggested.id });
    assert.deepEqual(await db.criticalState(), before);
  });
});

test('a repeat after a pre-migration replacement recognizes the prior decision on the new starter baseline', catalogue, async () => {
  await withCatalogueFixture(async db => {
    await migrate(db, { resolution: false });
    const initial = await observe(db, { candidate: true });
    await enableManual(db);
    await reserveAndSeedHistory(db);
    const slotId = await qbId(db, '99');
    const outcome = JSON.parse(await apply(db, await readCard(db, initial.entry), 'suggested', { athlete: suggested }));
    assert.equal(outcome.qbId, slotId);
    assert.equal(outcome.outcome, 'confirmed');
    const before = await db.criticalState();
    const oldLog = await ledger(db);
    await db.sql(await readFile(resolutionMigration, 'utf8'));
    const firstRepeat = await observe(db, { priorState: initial.state, reason: 'sleeper_return_review', expectCurrent: false });
    assert.deepEqual(firstRepeat.baseline.WAS, suggested);
    assert.deepEqual(firstRepeat.state.absences, initial.state.absences);
    assert.notEqual(firstRepeat.entry.entryId, initial.entry.entryId);
    const secondRepeat = await observe(db, { priorState: firstRepeat.state, reason: 'sleeper_return_review', expectCurrent: false });
    assert.equal(secondRepeat.entry.entryId, firstRepeat.entry.entryId);
    assert.notEqual(secondRepeat.entry.runId, firstRepeat.entry.runId);
    assert.ok((await adminMenu(db)).reviewed.some(({ runId, outcome }) =>
      runId === secondRepeat.entry.runId && outcome === 'confirmed'));
    await assert.rejects(apply(db, await readCard(db, secondRepeat.entry), 'current'), stale);
    assert.deepEqual(await ledger(db), oldLog.map(row => ({ ...row, signal_evidence: null })));
    assert.deepEqual(await db.criticalState(), before);
    assert.equal(team(await adminMenu(db)).reserved, true);

    await expireSleeperClaim(db);
    const replacementAbsence = await observe(db);
    assert.deepEqual(replacementAbsence.baseline.WAS, suggested);
    assert.ok(replacementAbsence.state.absences.some(({ id }) => id === suggested.id));
    assert.deepEqual(await db.criticalState(), before);
  });
});

test('a new absence of the same severity reopens a review only after a recorded recovery', catalogue, async () => {
  await withCatalogueFixture(async db => {
    await migrate(db);
    await enableManual(db);
    const initial = await observe(db);
    const before = await db.criticalState();
    await apply(db, await readCard(db, initial.entry), 'current');
    await expireSleeperClaim(db);
    const continuing = await observe(db, { expectCurrent: false });
    assert.deepEqual(continuing.state.absences, initial.state.absences);
    assert.equal(continuing.entry.entryId, initial.entry.entryId);

    await expireSleeperClaim(db);
    const recovery = await observe(db, { reason: 'sleeper_return_review', injuryStatus: null, expectCurrent: false });
    assert.equal(recovery.state.sleeper.players[0].injuryStatus, null);
    assert.deepEqual(recovery.state.absences, initial.state.absences);
    assert.deepEqual(await uncertainty(db), {});
    await expireSleeperClaim(db);
    const relapse = await observe(db);
    assert.deepEqual(await uncertainty(db), { [await qbId(db, '99')]: '99' });
    assert.equal(relapse.state.sleeper.players[0].injuryStatus, 'Out');
    assert.ok(Date.parse(relapse.state.absences[0].since) > Date.parse(initial.state.absences[0].since));
    assert.notEqual(relapse.entry.entryId, initial.entry.entryId);
    const repeatedRelapse = await observe(db, { priorState: relapse.state });
    assert.equal(repeatedRelapse.entry.entryId, relapse.entry.entryId);
    assert.ok(!(await adminMenu(db)).reviewed.some(({ runId }) => runId === repeatedRelapse.entry.runId));
    await apply(db, await readCard(db, repeatedRelapse.entry), 'current');
    assert.deepEqual(await uncertainty(db), {});
    await observe(db, { priorState: repeatedRelapse.state, expectCurrent: false });
    assert.equal((await ledger(db)).length, 2);
    assert.deepEqual(await db.criticalState(), before);
  });
});

test('an established absence reopens a maintained questionable signal even without a new candidate', catalogue, async () => {
  await withCatalogueFixture(async db => {
    await migrate(db);
    await enableManual(db);
    const doubtful = await observe(db, { reason: 'source_missing', injuryStatus: 'Questionable' });
    await apply(db, await readCard(db, doubtful.entry), 'current');
    await observe(db, { priorState: doubtful.state, reason: 'source_missing', expectCurrent: false });
    await expireSleeperClaim(db);
    const unavailable = await observe(db);
    assert.equal(unavailable.state.sleeper.players[0].injuryStatus, 'Out');
    assert.equal(unavailable.entry.reason, 'sleeper_unavailable');
    assert.equal((await ledger(db)).length, 1);
  });
});

test('migration recognizes older Admin decisions without rewriting their historical log', catalogue, async () => {
  await withCatalogueFixture(async db => {
    await migrate(db, { resolution: false });
    const reason = 'sleeper_return_review';
    const initial = await observe(db, { reason });
    await enableManual(db);
    await apply(db, await readCard(db, initial.entry), 'current');
    const staleReplay = await observe(db, { priorState: initial.state, reason });
    const oldLog = await ledger(db);
    await db.sql(await readFile(resolutionMigration, 'utf8'));
    assert.deepEqual(await ledger(db), oldLog.map(row => ({ ...row, signal_evidence: null })));
    const replay = (await observationLog(db)).entries.find(entry => entry.runId === staleReplay.entry.runId);
    assert.equal(replay.currentSignal, false);
    assert.equal((await adminMenu(db)).reviewed[0].runId, replay.runId);
    const next = await observe(db, { priorState: staleReplay.state, reason, expectCurrent: false });
    assert.equal(next.entry.entryId, replay.entryId);
    await assert.rejects(db.asRole(admin, 'select * from qb_observation.regular_qb_manual_decisions'), /permission denied/i);
    assert.equal(await db.scalar(`select has_table_privilege('service_role',
      'qb_observation.regular_qb_manual_decisions','SELECT')::text`), 'false');
  });
});

test('the migration can be retried after rollback and reapplied without changing existing permissions or rows', catalogue, async () => {
  await withCatalogueFixture(async db => {
    await migrate(db, { resolution: false });
    await enableManual(db);
    const { entry } = await observe(db);
    await apply(db, await readCard(db, entry), 'current');
    const before = await db.criticalState();
    const oldLog = await ledger(db);
    const migrationSql = await readFile(resolutionMigration, 'utf8');
    const permissions = () => db.scalar(`select jsonb_object_agg(roles.role_name, jsonb_build_array(
      has_function_privilege(roles.role_name,'public.read_regular_qb_menu_admin()','EXECUTE'),
      has_function_privilege(roles.role_name,'public.manage_regular_qb_recommendation(uuid,text,uuid,uuid,text,text,boolean,text,text)','EXECUTE'),
      has_function_privilege(roles.role_name,'qb_observation.current_projection(qb_observation.entries)','EXECUTE'),
      has_table_privilege(roles.role_name,'qb_observation.regular_qb_manual_decisions','SELECT'),
      has_table_privilege(roles.role_name,'qb_observation.regular_qb_manual_decisions','INSERT')
    )) from (values ('anon'), ('authenticated'), ('service_role'), ('authenticator')) roles(role_name);`);
    const triggerCount = name => db.scalar(`select count(*) from pg_trigger
      where tgrelid = 'qb_observation.regular_qb_manual_decisions'::regclass and tgname = ${quoteSql(name)};`);
    const beforePermissions = await permissions();
    await db.sql(migrationSql.replace(/commit;\s*$/i, 'rollback;'));
    assert.equal(await triggerCount('snapshot_regular_qb_signal'), '0');
    assert.deepEqual(await ledger(db), oldLog);

    await db.sql(migrationSql);
    await db.sql(migrationSql);
    assert.equal(await triggerCount('snapshot_regular_qb_signal'), '1');
    assert.equal(await db.scalar(`select count(*) from pg_trigger
      where tgrelid = 'qb_observation.regular_qb_manual_decisions'::regclass
        and tgname = 'manual_regular_qb_freeze' and tgdeferrable and tginitdeferred;`), '1');
    assert.equal(await permissions(), beforePermissions);
    assert.equal(await db.scalar(`select relrowsecurity::text from pg_class
      where oid = 'qb_observation.regular_qb_manual_decisions'::regclass;`), 'true');
    assert.equal(await db.scalar(`select count(*) from pg_proc p
      cross join (values ('anon'), ('authenticated'), ('service_role'), ('authenticator')) roles(role_name)
      where p.pronamespace = 'qb_observation'::regnamespace
        and p.proname in ('regular_qb_absence_since', 'regular_qb_signal_evidence', 'snapshot_regular_qb_signal',
          'stable_structured_qb_key', 'regular_qb_resolved_signal')
        and has_function_privilege(roles.role_name,p.oid,'EXECUTE');`), '0');
    await assert.rejects(db.asRole(admin, 'select * from qb_observation.regular_qb_manual_decisions'), /permission denied/i);
    assert.deepEqual(await ledger(db), oldLog.map(row => ({ ...row, signal_evidence: null })));
    assert.deepEqual(await db.criticalState(), before);
    assert.deepEqual(await flags(db), [false, false, true]);
  });
});

test('a verified suggested replacement updates only the same slot identity and preserves its pick, reservation and result', embedded, async () => {
  await withEmbeddedQbFixture(async db => {
    await migrate(db);
    const { entry } = await observe(db, { candidate: true });
    await enableManual(db);
    const before = await reserveAndSeedHistory(db);
    const card = await readCard(db, entry);
    const slot = await qbId(db, '99');
    await assert.rejects(apply(db, card, 'suggested', { athlete: { name: 'Unrelated', id: '123' } }), staleRpc);
    const result = JSON.parse(await apply(db, card, 'suggested', { athlete: suggested }));
    assert.equal(result.qbId, slot);
    assert.deepEqual(await uncertainty(db), {});
    assert.equal(result.espnAthleteId, suggested.id);
    assert.equal(result.outcome, 'confirmed');
    const after = await db.criticalState();
    assert.deepEqual(business(after), business(before));
    assert.deepEqual(after.catalog, before.catalog.map(q => q.id === slot ?
      { ...q, name: suggested.name, espn_athlete_id: suggested.id } : q));
    assert.equal(team(await adminMenu(db)).reserved, true);
    await assert.rejects(db.asRole(other, pick(slot, other, suggested.id)), /duplicate key/i);
    assert.deepEqual(await flags(db), [false, false, true]);
    const [audit] = await ledger(db);
    assert.equal(audit.entry_id, card.entryId);
    assert.equal(audit.previous_athlete_id, '99');
    assert.equal(audit.athlete_id, suggested.id);
    assert.equal(audit.actor_id, admin);
    await assert.rejects(apply(db, card, 'suggested', { athlete: suggested }), staleRpc);
    assert.deepEqual(await db.criticalState(), after);
  });
});

test('a verified Other changes no row count, blocks stale drafts and captures the new identity after reload', embedded, async () => {
  await withEmbeddedQbFixture(async db => {
    await migrate(db);
    const { entry } = await observe(db);
    await enableManual(db);
    const card = await readCard(db, entry);
    const slot = await qbId(db, '99');
    const otherAthlete = { name: 'Other QB', id: '102' };
    const before = await db.criticalState();
    const result = JSON.parse(await apply(db, card, 'other', { athlete: otherAthlete }));
    assert.equal(result.qbId, slot);
    const after = await db.criticalState();
    assert.deepEqual(business(after), business(before));
    assert.deepEqual(after.catalog, before.catalog.map(q => q.id === slot ?
      { ...q, name: otherAthlete.name, espn_athlete_id: otherAthlete.id } : q));
    await assert.rejects(db.asRole(member, pick(slot)), /titulaire.*changé/i);
    await assert.rejects(db.asRole(member, pick(slot, member, '99')), /titulaire.*changé/i);
    await db.asRole(member, pick(slot, member, otherAthlete.id));
    const selected = (await db.criticalState()).qb_picks[0];
    assert.equal(selected.qb_id, slot);
    assert.equal(selected.selected_espn_athlete_id, otherAthlete.id);
    assert.equal(selected.selected_qb_name, otherAthlete.name);
  });
});

test('a stale weekly override cannot hide the existing team catalogue row when the managed menu is off', embedded, async () => {
  await withEmbeddedQbFixture(async db => {
    await migrate(db);
    await db.sql(`insert into qb_observation.regular_menu_overrides
        (season,week,team_id,game_id,qb_id,expected_athlete_id,note,actor_id,updated_at)
      select 2026,5,f.team_id,f.game_id,q.id,'567','old weekly override',${quoteSql(admin)},clock_timestamp()
      from qb_observation.regular_menu_fixtures(2026,5) f
      join public.qbs q on qb_observation.regular_team_id(q.team) = f.team_id
      where q.espn_athlete_id = '99';`);
    const { entry } = await observe(db, { candidate: true });
    await enableManual(db);
    const slot = await qbId(db, '99');
    assert.equal(team(await adminMenu(db)).qbId, slot);
    const before = await db.criticalState();
    const card = await readCard(db, entry);
    const result = JSON.parse(await apply(db, card, 'suggested', { athlete: suggested }));
    assert.equal(result.qbId, slot);
    const after = await db.criticalState();
    assert.deepEqual(business(after), business(before));
    assert.deepEqual(after.catalog, before.catalog.map(q => q.id === slot ?
      { ...q, name: suggested.name, espn_athlete_id: suggested.id } : q));
    assert.equal(team(await adminMenu(db)).qbEspnId, suggested.id);
  });
});

test('the catalogue refuses a second row even through a team alias or as an inactive backup', catalogue, async () => {
  await withCatalogueFixture(async db => {
    await migrate(db);
    const before = await db.criticalState();
    await assert.rejects(db.sql(`insert into public.qbs(name,team,espn_athlete_id,active,is_active_starter)
      values ('New backup','WSH','102',false,false);`), /duplicate key.*qbs_catalogue_team_id_key/i);
    await assert.rejects(db.sql("update public.qbs set is_active_starter=true where espn_athlete_id='100';"),
      /fiche existante/i);
    await assert.rejects(db.sql("update public.qbs set team='BUF' where espn_athlete_id='99';"),
      /fiche existante/i);
    const surplus = await qbId(db, '100');
    await assert.rejects(db.asRole(member, pick(surplus)), /ancienne fiche QB/i);
    assert.deepEqual(await db.criticalState(), before);
  });
});

test('a signed recent-starter suggestion absorbs only an unreferenced same-team duplicate and keeps all sports data', catalogue, async () => {
  await withCatalogueFixture(async db => {
    await migrate(db);
    await enableManual(db);
    const candidate = { id: '100', name: 'Backup QB' };
    const { entry } = await observe(db, {
      candidate, reason: 'source_missing', title: 'Dernier titulaire connu selon nflverse',
    });
    assert.equal(entry.title, 'Dernier titulaire connu selon nflverse');
    await reserveAndSeedHistory(db);
    const slot = await qbId(db, '99');
    const duplicate = await qbId(db, '100');
    await db.sql(`insert into public.qb_ratings(season,week,qb_id,passer_rating,actual_qb_name,actual_espn_athlete_id)
      values(2026,3,${quoteSql(slot)},110.7,'Backup QB','100');`);
    const before = await db.criticalState();
    const card = await readCard(db, entry);
    await db.sql(`insert into public.qb_history values (${quoteSql(duplicate)});`);
    await assert.rejects(apply(db, card, 'suggested', { athlete: candidate }), /autre fiche/i);
    assert.deepEqual(await db.criticalState(), before);
    assert.deepEqual(await ledger(db), []);
    await db.sql(`delete from public.qb_history where qb_id = ${quoteSql(duplicate)};`);

    const result = JSON.parse(await apply(db, card, 'suggested', { athlete: candidate }));
    assert.equal(result.qbId, slot);
    assert.equal(result.espnAthleteId, '100');
    const after = await db.criticalState();
    assert.deepEqual(business(after), business(before));
    assert.deepEqual(after.catalog, before.catalog.filter(q => q.id !== duplicate).map(q => q.id === slot ?
      { ...q, name: candidate.name, espn_athlete_id: candidate.id } : q));
    assert.equal(team(await adminMenu(db)).reserved, true);
    await assert.rejects(db.asRole(other, pick(slot, other, '100')), /duplicate key/i);
    assert.deepEqual(await flags(db), [false, false, true]);
    assert.equal((await ledger(db))[0].qb_id, slot);
  });
});

test('an uncertain signal without signed recent-starter evidence cannot confirm a suggestion', embedded, async () => {
  await withEmbeddedQbFixture(async db => {
    await migrate(db);
    await enableManual(db);
    const { entry } = await observe(db, { candidate: true, reason: 'source_missing' });
    const card = await readCard(db, entry);
    const before = await db.criticalState();
    await assert.rejects(apply(db, card, 'suggested', { athlete: suggested }), staleRpc);
    assert.deepEqual(await db.criticalState(), before);
    assert.deepEqual(await ledger(db), []);
  });
});

test('rejects an ESPN identity collision or historical picks depending on the mutable slot', embedded, async () => {
  await withEmbeddedQbFixture(async db => {
    await migrate(db);
    const { entry } = await observe(db, { candidate: true });
    await enableManual(db);
    const slot = await qbId(db, '99');
    let before = await db.criticalState();
    let card = await readCard(db, entry);
    await assert.rejects(apply(db, card, 'other', { athlete: { name: 'Bills QB', id: '123' } }), /autre fiche/i);
    assert.deepEqual(await db.criticalState(), before);
    await db.sql(`alter table public.qb_picks disable trigger regular_qb_selection_snapshot_insert;
      ${pick(slot, member, null, 4)}
      alter table public.qb_picks enable trigger regular_qb_selection_snapshot_insert;`);
    before = await db.criticalState();
    card = await readCard(db, entry);
    await assert.rejects(apply(db, card, 'suggested', { athlete: suggested }), /identité complète/i);
    assert.deepEqual(await db.criticalState(), before);
    await db.sql(`delete from public.qb_picks where qb_id = ${quoteSql(slot)};
      insert into public.playoff_rounds(season,round_key,round_name,round_order)
      values (2025,'wild_card','Wild Card',1);
      insert into public.playoff_qb_picks(user_id,round_id,qb_id)
      select ${quoteSql(member)},r.id,${quoteSql(slot)} from public.playoff_rounds r where r.season = 2025;`);
    before = await db.criticalState();
    card = await readCard(db, entry);
    await assert.rejects(apply(db, card, 'suggested', { athlete: suggested }), /historique des séries/i);
    assert.deepEqual(await db.criticalState(), before);
    assert.deepEqual(await ledger(db), []);
  });
});

test('the deferred freeze rolls back a starter update and review at commit', embedded, async () => {
  await withEmbeddedQbFixture(async db => {
    await migrate(db);
    await db.sql(`update public.games set game_date = clock_timestamp() + interval '2 seconds'
      where external_game_id = '5005';`);
    const { entry } = await observe(db, { candidate: true });
    await enableManual(db);
    const card = await readCard(db, entry);
    const before = await db.criticalState();
    await db.sql('begin;');
    try {
      assert.equal(JSON.parse(await apply(db, card, 'suggested', { athlete: suggested })).espnAthleteId, '101');
      await db.sql(`select pg_sleep(greatest(0, extract(epoch from
        (select game_date - clock_timestamp() from public.games where external_game_id = '5005'))) + 0.1);`);
      await assert.rejects(db.sql('commit;'), /gelé au premier coup/i);
    } finally {
      await db.sql('rollback;');
    }
    assert.deepEqual(await db.criticalState(), before);
    assert.deepEqual(await ledger(db), []);
  });
});

async function untilWaiting(db, label, predicate) {
  for (let attempt = 0; attempt < 125; attempt++) {
    if (await db.scalar(`select exists (select from pg_stat_activity
      where application_name = ${quoteSql(label)} and (${predicate}));`) === 't') return;
    await wait(15);
  }
  assert.fail(`Session ${label} did not reach ${predicate}`);
}

function startSession(db, label, actor, work) {
  const identity = actor === null ? '' : `set request.jwt.claim.sub = ${quoteSql(actor)}; set role authenticated;`;
  return db.startSql(`set application_name = ${quoteSql(label)}; begin; ${identity}\n${work}\ncommit;`)
    .done.catch(error => error);
}

function completion(result) {
  if (result instanceof Error) throw result;
  return result;
}

test('the migration times out behind a journal writer and can be retried after the lock is released', native, async () => {
  await withNativeQbFixture(async db => {
    await migrate(db, { resolution: false });
    const initial = await observe(db);
    await enableManual(db);
    await apply(db, await readCard(db, initial.entry), 'current');
    const oldLog = await ledger(db);
    const migration = await readFile(resolutionMigration, 'utf8');
    const writer = startSession(db, 'qb_resolution_journal_holder', null,
      'lock table qb_observation.regular_qb_manual_decisions in row exclusive mode; select pg_sleep(5);');
    await untilWaiting(db, 'qb_resolution_journal_holder', "wait_event = 'PgSleep'");
    const installing = db.startSql(`set application_name = 'qb_resolution_install';\n${migration}`).done.catch(error => error);
    await untilWaiting(db, 'qb_resolution_install', "wait_event_type = 'Lock'");
    assert.match((await installing).message, /lock timeout/i);
    assert.deepEqual(await ledger(db), oldLog);
    completion(await writer);
    await db.sql(migration);
    assert.deepEqual(await ledger(db), oldLog.map(row => ({ ...row, signal_evidence: null })));
  });
});

test('a second Admin can update the slot before a waiting Admin confirms an old card', native, async () => {
  await withNativeQbFixture(async db => {
    await migrate(db);
    await db.sql(`insert into public.users(id,is_admin) values (${quoteSql(secondAdmin)},true);`);
    const { entry } = await observe(db);
    await enableManual(db);
    const before = await reserveAndSeedHistory(db);
    const card = await readCard(db, entry);
    const winner = startSession(db, 'qb_review_admin_b', null, `set role service_role;
      ${actionSql(card, 'other', { actor: secondAdmin, athlete: { id: '102', name: 'Other QB' } })}
      select pg_sleep(3);`);
    await untilWaiting(db, 'qb_review_admin_b', "wait_event = 'PgSleep'");
    const staleConfirm = startSession(db, 'qb_review_admin_a', null, `set role service_role; ${actionSql(card, 'current')}`);
    await untilWaiting(db, 'qb_review_admin_a', "wait_event_type = 'Lock'");
    assert.equal(JSON.parse(completion(await winner)).espnAthleteId, '102');
    assert.match((await staleConfirm).message, stale);
    const after = await db.criticalState();
    assert.equal((await ledger(db))[0].actor_id, secondAdmin);
    assert.deepEqual(business(after), business(before));
  });
});

test('a pending signed report cannot undo a concurrent manual confirmation or reopen its repeated signal', native, async () => {
  await withNativeQbFixture(async db => {
    await migrate(db);
    const initial = await observe(db, { candidate: true });
    await enableManual(db);
    await reserveAndSeedHistory(db);
    const before = await db.criticalState();
    const card = await readCard(db, initial.entry);
    const claim = await claimObservation(db);
    assert.equal(claim.baseline.WAS.id, '99');
    const winner = startSession(db, 'qb_resolution_admin', null, `set role service_role;
      ${actionSql(card, 'suggested', { athlete: suggested })}
      select pg_sleep(3);`);
    await untilWaiting(db, 'qb_resolution_admin', "wait_event = 'PgSleep'");
    const harvest = db.startSql(`set application_name = 'qb_resolution_harvest';
      ${observationReport(db, claim, { priorState: initial.state, candidate: true })}`).done.catch(error => error);
    await untilWaiting(db, 'qb_resolution_harvest', "wait_event_type = 'Lock'");
    assert.equal(JSON.parse(completion(await winner)).espnAthleteId, suggested.id);
    assert.equal(JSON.parse(completion(await harvest)).status, 'stored');
    const staleEntry = (await observationLog(db)).entries.find(({ runId }) => runId === claim.runId);
    assert.equal(staleEntry.reason, 'stale_baseline');
    assert.equal(staleEntry.currentSignal, false);

    const repeat = await observe(db, { priorState: initial.state, reason: 'sleeper_return_review', expectCurrent: false });
    assert.deepEqual(repeat.baseline.WAS, suggested);
    assert.equal((await ledger(db)).length, 1);
    assert.equal(team(await adminMenu(db)).reserved, true);
    const after = await db.criticalState();
    assert.deepEqual(business(after), business(before));
    assert.deepEqual(after.catalog, before.catalog.map(q => q.espn_athlete_id === '99'
      ? { ...q, name: suggested.name, espn_athlete_id: suggested.id }
      : q));
    assert.deepEqual(await flags(db), [false, false, true]);
  });
});

test('a legacy reservation acquired after display invalidates a replacement', native, async () => {
  await withNativeQbFixture(async db => {
    await migrate(db);
    const { entry } = await observe(db, { candidate: true });
    await enableManual(db);
    const card = await readCard(db, entry);
    const current = await qbId(db, '99');
    const reserving = startSession(db, 'qb_review_new_pick', member, `${pick(current)} select pg_sleep(3);`);
    await untilWaiting(db, 'qb_review_new_pick', "wait_event = 'PgSleep'");
    const applyOldCard = startSession(db, 'qb_review_after_pick', null,
      `set role service_role; ${actionSql(card, 'suggested', { athlete: suggested })}`);
    await untilWaiting(db, 'qb_review_after_pick', "wait_event_type = 'Lock'");
    const pickId = completion(await reserving);
    assert.match((await applyOldCard).message, stale);
    const after = await db.criticalState();
    assert.equal(after.qb_picks[0].id, pickId);
    assert.equal(after.qb_picks[0].selected_espn_athlete_id, '99');
    assert.equal(team(await adminMenu(db)).reserved, true);
    assert.deepEqual(await ledger(db), []);
  });
});

test('an old player tab waits for the slot update and cannot submit a different QB silently', native, async () => {
  await withNativeQbFixture(async db => {
    await migrate(db);
    const { entry } = await observe(db, { candidate: true });
    await enableManual(db);
    const card = await readCard(db, entry);
    const slot = await qbId(db, '99');
    const adminChange = startSession(db, 'qb_review_before_old_tab', null,
      `set role service_role; ${actionSql(card, 'suggested', { athlete: suggested })} select pg_sleep(3);`);
    await untilWaiting(db, 'qb_review_before_old_tab', "wait_event = 'PgSleep'");
    const oldTab = startSession(db, 'qb_review_old_tab', member, pick(slot, member, '99'));
    await untilWaiting(db, 'qb_review_old_tab', "wait_event_type = 'Lock'");
    completion(await adminChange);
    assert.match((await oldTab).message, /titulaire.*changé/i);
    assert.equal((await db.criticalState()).qb_picks, null);
    await db.asRole(member, pick(slot, member, '101'));
    assert.equal((await db.criticalState()).qb_picks[0].selected_espn_athlete_id, '101');
  });
});

test('a recommendation waiting on the weekly lock cannot change the catalogue across the first kickoff', native, async () => {
  await withNativeQbFixture(async db => {
    await migrate(db);
    await db.sql(`update public.games set game_date = clock_timestamp() + interval '5 seconds'
      where external_game_id = '5005';`);
    const { entry } = await observe(db, { candidate: true });
    await enableManual(db);
    const card = await readCard(db, entry);
    const before = await db.criticalState();
    const blocker = startSession(db, 'qb_review_kickoff_lock', null,
      'select pg_advisory_xact_lock(1654741114, 202605); select pg_sleep(6);');
    await untilWaiting(db, 'qb_review_kickoff_lock', "wait_event = 'PgSleep'");
    const afterKickoff = startSession(db, 'qb_review_kickoff_admin', null,
      `set role service_role; ${actionSql(card, 'suggested', { athlete: suggested })}`);
    await untilWaiting(db, 'qb_review_kickoff_admin', "wait_event_type = 'Lock'");
    assert.equal(await db.scalar(`select clock_timestamp() < game_date from public.games
      where external_game_id = '5005';`), 't');
    completion(await blocker);
    assert.match((await afterKickoff).message, /gelé|périmée/i);
    assert.deepEqual(await db.criticalState(), before);
    assert.deepEqual(await ledger(db), []);
  });
});

test('a successful catalogue statement is rolled back with its audit when committed after kickoff', native, async () => {
  await withNativeQbFixture(async db => {
    await migrate(db);
    await db.sql(`update public.games set game_date = clock_timestamp() + interval '5 seconds'
      where external_game_id = '5005';`);
    const { entry } = await observe(db, { candidate: true });
    await enableManual(db);
    const card = await readCard(db, entry);
    const before = await db.criticalState();
    const attempted = startSession(db, 'qb_review_late_commit', null,
      `set role service_role; ${actionSql(card, 'suggested', { athlete: suggested })} select pg_sleep(6);`);
    await untilWaiting(db, 'qb_review_late_commit', "wait_event = 'PgSleep'");
    assert.deepEqual(await db.criticalState(), before);
    assert.match((await attempted).message, /gelé au premier coup/i);
    assert.deepEqual(await db.criticalState(), before);
    assert.deepEqual(await ledger(db), []);
  });
});

async function playoffObserver(db) {
  await migrate(db);
  for (const file of ['20261217144709_playoff_integrity.sql','20261217144729_playoff_qb_observation.sql']) {
    await db.sql(await readFile(new URL(`../migrations/${file}`, import.meta.url), 'utf8'));
  }
  await enableManual(db);
  await db.sql(`update settings set phase='playoffs',regular_finalized_at=now() where id=1;
    insert into playoff_rounds(id,season,round_key,round_name,round_order,status)
      values(55,2026,'super_bowl','Super Bowl',4,'open');
    insert into playoff_games(round_id,external_game_id,game_date,home_team,away_team,game_status)
      values(55,'77111',now()+interval '1 day','Washington Commanders','Buffalo Bills','pre');`);
}

test('playoff observer uses the signed round, keeps the slot and protects the pre-freeze Q', catalogue, async () => {
  await withCatalogueFixture(async db => {
    await playoffObserver(db);
    const before = await db.criticalState();
    const id = await qbId(db, '99');
    const claim = await claimObservation(db);
    assert.deepEqual(claim.round, { id:55, key:'super_bowl', teams:{ 77111:['BUF','WAS'] } });
    assert.equal(claim.week, undefined);
    const response = JSON.parse(await db.sql(observationReport(db, claim, {candidate:true})));
    assert.equal(response.status, 'stored');
    const getQ = async (actor=member,round=55) => JSON.parse(await db.asRole(actor,
      `select public.read_playoff_qb_uncertainty(${round});`));
    assert.deepEqual(await getQ(admin), {});
    assert.deepEqual(await getQ(member,54), {});
    assert.deepEqual(await getQ(), {[id]: { athlete:'99', kickoff: Date.parse(claim.firstKickoffAt) }});
    const log = await observationLog(db);
    const entry = log.entries[0];
    assert.equal(entry.roundId,55);
    assert.equal(entry.currentSignal,true);
    const menu = await adminMenu(db);
    const [recommendation] = buildQbRecommendations(log, {menu});
    assert.equal(recommendation.potentialQb.id, suggested.id);
    assert.equal(recommendation.reservation, false);
    assert.equal(buildQbRecommendations(log, {menu:{...menu, roundId:56}}).length,0);
    assert.equal(manualQbDecision(recommendation, {...menu, roundId:56}), null);
    const card = await readCard(db,entry);
    assert.equal(manualQbDecision(recommendation, menu).expectedState, card.state);
    await db.sql(`insert into playoff_picks(user_id,game_id,picked_team,predicted_spread)
      select '${member}',id,'Washington Commanders',7 from playoff_games where round_id=55;
      insert into playoff_qb_picks(round_id,user_id,qb_id,selected_qb_name,selected_team,selected_espn_athlete_id)
      values(55,'${member}','${id}','Current QB','Commanders','99');`);
    assert.equal(JSON.parse(await apply(db,card,'suggested',{athlete:suggested})).outcome,'confirmed');
    assert.equal(await db.sql('select selected_espn_athlete_id from playoff_qb_picks where round_id=55;'),'99');
    await assert.rejects(apply(db,card,'current'), stale);
    assert.deepEqual(await getQ(),{});
    assert.equal(await qbId(db,'101'),id);
    assert.deepEqual(await flags(db),[false,false,true]);
    assert.deepEqual(business(await db.criticalState()),business(before));
  });
});

test('playoff observer freezes on first game, including late entrants, then drops Q at individual kickoff', catalogue, async () => {
  await withCatalogueFixture(async db => {
    await playoffObserver(db);
    await db.sql(`insert into teams(name,espn_abbr) values ('Kansas City Chiefs','KC'),('Philadelphia Eagles','PHI');
      update playoff_rounds set round_key='conference',round_order=3 where id=55;
      insert into playoff_games(round_id,external_game_id,game_date,home_team,away_team,game_status)
        values(55,'77112',now()+interval '1 hour','Kansas City Chiefs','Philadelphia Eagles','pre');`);
    const id = await qbId(db,'99');
    const getQ = async () => JSON.parse(await db.asRole(member,'select public.read_playoff_qb_uncertainty(55);'));
    const claim = await claimObservation(db);
    const signed = observationReport(db,claim);
    assert.equal(JSON.parse(await db.sql(signed)).status,'stored');
    const card = await readCard(db,(await observationLog(db)).entries[0]);
    assert.equal((await getQ())[id].athlete,'99');
    // Mark the first fixture in progress after a timely observation.
    await db.sql(`update playoff_games set game_date=clock_timestamp(),game_status='in' where external_game_id='77112';
      update playoff_rounds set status='locked' where id=55;`);
    assert.equal((await getQ())[id].athlete,'99');
    assert.equal((await adminMenu(db)).manualOpen,false);
    assert.equal(JSON.parse(await db.sql(exchangeSql(signedExchange(db.secret,'claim')))).status,'outside_window');
    await assert.rejects(apply(db,card,'current'),stale);
    await db.sql(`update playoff_games set game_date=clock_timestamp() where external_game_id='77111';`);
    assert.deepEqual(await getQ(),{});
  });
});

test('playoff observer scheduled worker exchanges signed reports and coalesces retries', catalogue, async () => {
  await withCatalogueFixture(async db => {
    await playoffObserver(db);
    const event = { source: 'aws.scheduler', 'detail-type':'qb-observation', detail:{version:1} };
    const url = 'https://abcdefghijklmnopqrst.supabase.co';
    let calls = 0;
    const worker = createScheduledObservationHandler({
      env: { QB_OBSERVATION_ENABLED:'true', QB_OBSERVATION_SECRET:db.secret,
        QB_OBSERVATION_SUPABASE_URL:url, QB_OBSERVATION_SUPABASE_PUBLISHABLE_KEY:'sb_publishable_' + 's'.repeat(32) },
      fetcher: async (target,{ body }) => {
        assert.equal(target, url + '/rest/v1/rpc/qb_observer_exchange');
        return Response.json(JSON.parse(await db.sql(exchangeSql(JSON.parse(body)))));
      },
      readSchedule: async (season,week,teams,fetcher,now,round) => {
        assert.equal(week,undefined);
        assert.equal(round.key,'super_bowl');
        const kickoffAt = new Date(now()+86_400_000).toISOString();
        return {season,firstKickoffAt:kickoffAt,games:[{id:'77111',teams:['BUF','WAS'],kickoffAt,phase:'pre'}]};
      },
      collect: async ({baseline}) => {
        calls++;
        assert.deepEqual(Object.keys(baseline).sort(),['BUF','WAS']);
        return {decisions:[],errors:[]};
      },
    });
    assert.deepEqual(await worker(event),{status:'stored'});
    assert.deepEqual(await worker(event),{status:'already_dispatched'});
    assert.equal(calls,1);
    assert.equal((await observationLog(db)).runs[0].status,'completed');
    assert.deepEqual(await flags(db),[false,false,true]);
  });
});
