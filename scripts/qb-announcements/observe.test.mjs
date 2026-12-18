import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import { createObservationHandler, signObservation } from './observe.mjs';
import { lambdaAdapter } from './lambda.mjs';
import { SCHEDULE_URL } from './nflverse.mjs';
import { packageObserver } from './package-observer.mjs';
import { emptySourceState, SLEEPER_URL } from './sleeper.mjs';

const secret = 'fixture-secret-32-bytes-minimum-local-only';
const env = { QB_OBSERVATION_ENABLED: 'true', QB_OBSERVATION_SECRET: secret };
const clock = Date.parse('2026-11-05T16:00:00Z');
const game = { id: '401873048', kickoffAt: '2026-11-08T21:25:00Z', teams: ['ARI', 'SEA'], phase: 'pre' };
const first = { id: '401873037', kickoffAt: '2026-11-06T01:15:00Z', teams: ['BAL', 'JAX'], phase: 'pre' };
const schedule = { season: 2026, week: 9, firstKickoffAt: first.kickoffAt, games: [first, game] };
const context = {
  runId: '19a78a6a-8f3b-4405-9678-5f4f59ee3188', season: 2026, week: 9, revision: 3,
  openedAt: '2026-11-03T15:00:00Z', firstKickoffAt: first.kickoffAt, dispatchedAt: new Date(clock).toISOString(),
  eventIds: [first.id, game.id], baseline: { ARI: { id: '2578570', name: 'Jacoby Brissett' } },
  seenUrls: ['https://www.azcardinals.com/news/already-observed'],
  sourceState: null, allowSleeperFetch: false,
  retryAfterByOrigin: { 'https://api.github.com': '2026-11-05T20:00:00Z' },
};
const noNetwork = () => assert.fail('Unexpected source request');
const make = options => createObservationHandler({ env, now: () => clock, fetcher: noNetwork, ...options });
function request(payload = context, { signature, method = 'POST' } = {}) {
  const body = JSON.stringify(payload);
  return new Request('https://example.test/api/cron/qb-observation', {
    method,
    headers: { 'X-QB-Observation-Signature': signature ?? signObservation(body, secret) },
    ...(method === 'POST' && { body }),
  });
}
async function report(result) {
  assert.equal(result.status, 200);
  const envelope = await result.json();
  assert.equal(envelope.signature, signObservation(envelope.report, secret));
  const value = JSON.parse(envelope.report);
  assert.equal(value.mode, 'observation');
  assert.equal(value.runId, context.runId);
  assert.equal(value.revision, context.revision);
  return value;
}

test('disabled workers, database environments, bad signatures and expired requests cannot call a source', async () => {
  const handler = make({ readSchedule: noNetwork });
  assert.equal((await make({ env: {} })(request())).status, 503);
  assert.equal((await make({ env: { ...env, SUPABASE_SERVICE_ROLE_KEY: 'fixture' } })(request())).status, 503);
  assert.equal((await handler(request(context, { method: 'GET' }))).status, 405);
  assert.equal((await handler(request(context, { signature: '0'.repeat(64) }))).status, 401);
  assert.equal((await handler(request({ ...context, dispatchedAt: '2026-11-05T15:50:00Z' }))).status, 400);
});

test('actual opening and DB cutoff are checked before fetching ESPN', async () => {
  const handler = make({ readSchedule: noNetwork });
  assert.equal((await report(await handler(request({ ...context, openedAt: '2026-11-05T17:00:00Z' })))).reason,
    'week_not_open');
  const kickoff = Date.parse(context.firstKickoffAt);
  const frozen = make({ now: () => kickoff, readSchedule: noNetwork });
  assert.equal((await report(await frozen(request({ ...context, dispatchedAt: context.firstKickoffAt })))).reason,
    'first_kickoff_reached');
});

test('an old database transport cannot run the new daily collector without a durable cache/quota contract', async () => {
  const legacy = { ...context }; delete legacy.sourceState; delete legacy.allowSleeperFetch;
  const value = await report(await make({ readSchedule: noNetwork })(request(legacy)));
  assert.equal(value.status, 'failed');
  assert.equal(value.reason, 'source_state_transport_required');
});

test('earlier source kickoff, a started game or incomplete event IDs prevent collection', async () => {
  for (const [espn, reason] of [
    [{ ...schedule, firstKickoffAt: '2026-11-05T16:00:00Z' }, 'first_kickoff_reached'],
    [{ ...schedule, games: [game, { ...first, phase: 'in' }] }, 'first_kickoff_reached'],
    [{ ...schedule, games: [first] }, 'calendar_mismatch'],
  ]) {
    const handler = make({ readSchedule: async () => espn, collect: noNetwork });
    assert.equal((await report(await handler(request()))).reason, reason);
  }
});

test('observation signs the source signal, honors backoff and blocks legacy scraping and database traffic', async () => {
  const proposed = { team: 'ARI', match: game, newQB: { id: '4038524', name: 'Gardner Minshew II' },
    espnAthleteId: '4038524', status: 'ambiguous', reason: 'nflverse_projection' };
  const errors = [{ url: 'https://github.com/', message: 'HTTP 429', status: 429, retryAfter: '7200' }];
  const fetches = [];
  const handler = make({
    readSchedule: async () => schedule,
    fetcher: async (url, options) => {
      fetches.push([url, options.method]);
      return new Response('', { status: 429 });
    },
    collect: async args => {
      assert.equal(args.season, context.season);
      assert.deepEqual(args.baseline, context.baseline);
      assert.throws(() => args.fetcher('https://pool-db.supabase.co/rest/v1/qbs'), /allowed sources/);
      assert.throws(() => args.fetcher('https://www.nfl.com/news/'), /allowed sources/);
      assert.throws(() => args.fetcher('https://site.api.espn.com/scoreboard'), /allowed sources/);
      assert.throws(() => args.fetcher('https://api.github.com/repos/nflverse/nflverse-data'), /backoff/);
      assert.equal((await args.fetcher('https://github.com/', { method: 'POST' })).status, 429);
      return { decisions: [proposed], errors, counts: { analyzed: 2 } };
    },
  });
  const value = await report(await handler(request()));
  assert.equal(value.status, 'completed');
  assert.deepEqual(value.decisions, [proposed]);
  assert.deepEqual(value.errors, errors);
  assert.deepEqual(fetches, [['https://github.com/', 'GET']]);
  assert.deepEqual(value.httpRequests, { sources: 1 });
});

test('a collection crossing the kickoff cannot return a proposal', async () => {
  let time = clock;
  const handler = make({
    now: () => time, readSchedule: async () => schedule,
    collect: async () => {
      time = Date.parse(first.kickoffAt);
      return { decisions: [{ status: 'proposed', newQB: { id: '4038524' } }], errors: [] };
    },
  });
  const value = await report(await handler(request()));
  assert.equal(value.reason, 'first_kickoff_reached');
  assert.deepEqual(value.decisions, []);
});

test('the worker signs the historical suggestion title and reuses the daily Sleeper cache', async () => {
  const historical = { name: 'Gardner Minshew', gsis: '00-0035289' };
  const reportSchedule = { ...schedule, recentStarters: { ARI: historical },
    games: schedule.games.map(row => ({ ...row, qbs: [{ name: '' }, { name: '' }] })) };
  const rosterUrl = 'https://github.com/nflverse/nflverse-data/releases/download/rosters/roster_2026.csv';
  const roster = 'position,team,gsis_id,espn_id,full_name\nQB,ARI,00-0035289,4038524,Gardner Minshew\n';
  const timestamp = new Date(clock - 3_600_000).toISOString();
  const state = emptySourceState(clock - 3_600_000);
  state.sleeper = { attemptedAt: timestamp, fetchedAt: timestamp,
    players: [{ ...context.baseline.ARI, team: 'ARI', status: 'Active', injuryStatus: 'Questionable' }] };
  const fetcher = async url => {
    if (url === rosterUrl) return new Response(roster);
    assert.ok(url.endsWith('/tags/rosters'));
    return Response.json({ assets: [{ name: 'roster_2026.csv', browser_download_url: rosterUrl,
      updated_at: timestamp, digest: `sha256:${createHash('sha256').update(roster).digest('hex')}` }] });
  };
  const handler = make({ readSchedule: async () => reportSchedule, fetcher });
  const value = await report(await handler(request({ ...context, sourceState: state, retryAfterByOrigin: {} })));
  assert.equal(value.status, 'completed');
  assert.deepEqual(value.httpRequests, { sources: 2 });
  assert.equal(value.decisions.length, 1);
  const [decision] = value.decisions;
  assert.equal(decision.title, 'Dernier titulaire connu selon nflverse');
  assert.equal(decision.reason, 'source_missing');
  assert.equal(decision.status, 'ambiguous');
  assert.deepEqual(decision.newQB, { id: '4038524', name: 'Gardner Minshew' });
  assert.deepEqual(value.sourceState.absences, []);
});

test('week 14 nflverse projection survives a healthy catalogue QB and a missing Sleeper candidate', async () => {
  const now = Date.parse('2026-12-10T00:22:51Z');
  const timestamp = '2026-12-09T20:00:00Z';
  const winston = { id: '2969939', name: 'Jameis Winston' };
  const state = emptySourceState(Date.parse(timestamp));
  state.sleeper = { attemptedAt: timestamp, fetchedAt: timestamp,
    players: [{ ...winston, team: 'NYG', status: 'Active', injuryStatus: null }] };
  const rosterUrl = 'https://github.com/nflverse/nflverse-data/releases/download/rosters/roster_2026.csv';
  const roster = 'position,team,gsis_id,espn_id,full_name\nQB,NYG,00-0039923,4433970,J.J. McCarthy\n';
  const data = gzipSync('season,week,game_type,espn,gameday,gametime,away_team,home_team,away_score,home_score,away_qb_id,home_qb_id,away_qb_name,home_qb_name\n' +
    '2026,13,REG,401873095,2026-12-06,13:00,SF,NYG,33,23,00-0037834,00-0039923,Brock Purdy,J.J. McCarthy\n' +
    '2026,14,REG,401873121,2026-12-13,16:25,NYG,SEA,,,00-0039923,00-0034869,J.J. McCarthy,Sam Darnold\n');
  const asset = (url, body) => Response.json({ assets: [{ name: url.split('/').at(-1), browser_download_url: url,
    updated_at: timestamp, digest: `sha256:${createHash('sha256').update(body).digest('hex')}` }] });
  const fetcher = async url => {
    if (url.endsWith('/tags/schedules')) return asset(SCHEDULE_URL, data);
    if (url === SCHEDULE_URL) return new Response(data);
    if (url.endsWith('/tags/rosters')) return asset(rosterUrl, roster);
    if (url === rosterUrl) return new Response(roster);
    assert.fail(`Unexpected source ${url}`);
  };
  const result = await make({ now: () => now, fetcher })(request({
    ...context, week: 14, openedAt: '2026-12-08T15:00:00Z', firstKickoffAt: '2026-12-11T01:15:00Z',
    dispatchedAt: new Date(now).toISOString(), eventIds: ['401873121'], baseline: { NYG: winston },
    sourceState: state, retryAfterByOrigin: {},
  }));
  const value = await report(result);
  assert.equal(value.status, 'completed');
  assert.deepEqual(value.httpRequests, { sources: 4 });
  assert.deepEqual(value.errors, []);
  assert.deepEqual(value.sourceState.absences, []);
  assert.equal(value.counts.excluded, 0);
  assert.equal(value.decisions.length, 1);
  const [signal] = value.decisions;
  assert.deepEqual(signal.previousQB, winston);
  assert.deepEqual(signal.newQB, { id: '4433970', name: 'J.J. McCarthy' });
  assert.equal(signal.reason, 'source_missing');
  assert.equal(signal.title, 'Titulaire projeté selon nflverse');
  assert.equal(signal.status, 'ambiguous');
});

test('signed daily state crosses the Lambda boundary, allows one exact Sleeper GET and blocks other paths', async () => {
  const state = emptySourceState(clock);
  let calls = 0;
  const handler = make({ readSchedule: async () => schedule,
    fetcher: async (url, options) => { calls++; assert.equal(url, SLEEPER_URL); assert.equal(options.method, 'GET'); return Response.json({}); },
    collect: async args => {
      assert.deepEqual(args.sourceState, state);
      assert.equal(args.openedAt, context.openedAt);
      assert.throws(() => args.fetcher('https://api.sleeper.app/v1/league/123'), /allowed sources/);
      assert.throws(() => args.fetcher(SLEEPER_URL + '&active=true'), /allowed sources/);
      await args.fetcher(SLEEPER_URL);
      return { decisions: [], errors: [], sourceState: state };
    } });
  const result = await report(await handler(request({ ...context, sourceState: state })));
  assert.deepEqual(result.sourceState, state);
  assert.equal(calls, 1);
  const invalid = structuredClone(state); invalid.sleeper.fetchedAt = '2099-01-01T00:00:00Z';
  assert.equal((await handler(request({ ...context, sourceState: invalid }))).status, 400);
});

test('oversized signed responses fail closed without persisting partial evidence', async () => {
  const handler = make({ readSchedule: async () => schedule,
    collect: async () => ({ decisions: [], errors: [{ message: 'x'.repeat(150_000) }] }) });
  const result = await report(await handler(request()));
  assert.equal(result.status, 'failed');
  assert.equal(result.reason, 'response_too_large');
  assert.deepEqual(result.decisions, []);
});

test('a moving real clock uses exactly one observation timestamp for the signed report and private state', async () => {
  let time = clock;
  const now = () => ++time;
  const handler = make({ now, readSchedule: async () => schedule,
    collect: async () => ({ decisions: [], errors: [], sourceState: emptySourceState(now()) }) });
  const result = await report(await handler(request()));
  assert.equal(result.sourceState.observedAt, result.observedAt);
});

test('Lambda preserves the exact signed bytes and rejects paths outside the Function URL contract', async () => {
  const handler = lambdaAdapter(make({ readSchedule: async () => schedule,
    collect: async () => ({ decisions: [], errors: [] }) }));
  const body = JSON.stringify(context, null, 1);
  const event = {
    rawPath: '/api/cron/qb-observation', requestContext: { http: { method: 'POST' } },
    headers: { 'X-QB-Observation-Signature': signObservation(body, secret) },
    body: Buffer.from(body).toString('base64'), isBase64Encoded: true,
  };
  const result = await handler(event);
  assert.equal(result.statusCode, 200);
  assert.equal((await report(new Response(result.body))).status, 'completed');
  assert.equal((await handler({ ...event, rawPath: '/invalid' })).statusCode, 404);
});

test('standalone worker package has no database client, environment files or application routes', async () => {
  const temporary = await mkdtemp(join(tmpdir(), 'qb-observer-test-'));
  try {
    const bundle = await packageObserver(join(temporary, 'worker'));
    await assert.rejects(packageObserver(bundle), { code: 'EEXIST' });
    assert.deepEqual((await readdir(bundle)).sort(), ['index.mjs', 'lib', 'package.json', 'scripts']);
    const manifest = JSON.parse(await readFile(join(bundle, 'package.json'), 'utf8'));
    assert.equal(manifest.dependencies, undefined);
    const { handler } = await import(pathToFileURL(join(bundle, 'index.mjs')));
    assert.equal(typeof handler, 'function');
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

test('playoff window is signed with a real round and IDs, never a week alias', async () => {
  const round = { id: 55, key: 'conference', teams: { [first.id]: first.teams, [game.id]: game.teams } };
  const payload = { ...context, week: undefined, round };
  const handler = make({
    readSchedule: async () => schedule,
    collect: async () => ({ decisions: [], errors: [] }),
  });
  const result = await report(await handler(request(payload)));
  assert.equal(result.status, 'completed');
  assert.equal(result.roundId, round.id);
  assert.equal(result.roundKey, round.key);
  assert.equal(Object.hasOwn(result, 'week'), false);
  assert.equal((await handler(request({ ...context, round }))).status, 400);
  assert.equal((await handler(request({ ...payload, round: { ...round, key: 'divisional' } }))).status, 400);
  const wrong = { ...round, teams: { ...round.teams, [first.id]: ['SEA', 'WAS'] } };
  assert.equal((await report(await handler(request({ ...payload, round: wrong })))).reason, 'calendar_mismatch');
});
