import assert from 'node:assert/strict';
import test from 'node:test';
import { regularClient } from './regularClient.mjs';
import { kickoff, loadFutureSchedule, loadWeekIndex } from './regularSchedule.mjs';

function fixture(rows, error) {
  return regularClient({
    from(table) {
      assert.equal(table, 'games');
      let result = rows;
      return {
        select(fields) {
          assert.ok(['week,is_pool_eligible', 'id,away_team,home_team,game_date,is_pool_eligible'].includes(fields));
          return this;
        },
        eq(key, value) { result = result.filter(row => row[key] === value); return this; },
        gt(key, value) { result = result.filter(row => row[key] > value); return this; },
        order(key, { ascending }) {
          assert.equal(key, 'game_date');
          assert.equal(ascending, true);
          return this;
        },
        then(resolve) { resolve({ data: result, error }); },
      };
    },
  }, { season: 2026 });
}

const game = { season: 2026, season_type: 'regular', week: 16, is_pool_eligible: true,
  game_date: '2026-12-25T01:15:00Z', away_team: 'Texans', home_team: 'Eagles' };
const pending = { ...game, week: 18, game_date: '2027-01-10T05:00:00Z', is_pool_eligible: false };
const client = fixture([
  { ...game, week: 14 }, { ...game, week: 13, is_pool_eligible: false },
  pending, game, { ...game, is_pool_eligible: false },
  { ...game, week: 17, season: 2027 }, { ...game, week: 17, season_type: 'playoffs' },
]);

test('active week anchors both lists, including unassigned future weeks and only eligible history', async () => {
  assert.deepEqual(await loadWeekIndex(client, 15, false), [15, 16, 18]);
  assert.deepEqual(await loadWeekIndex(client, 15, true), [14, 15, 16, 18]);
  assert.deepEqual(await loadWeekIndex(client, 18, false), [18]);
});

test('only eligible regular games from the pinned season enter the preview', async () => {
  const result = await loadFutureSchedule(client, 15, 16);
  assert.equal(result.games.length, 1);
  assert.deepEqual(result.games[0].slot, { day: 'jeudi 24 décembre', time: '20 h 15' });
  assert.equal(result.provisional, false);
  assert.deepEqual(await loadFutureSchedule(client, 15, 17), { games: [], provisional: false });
});

test('pending Toronto times do not look like real kickoffs, even in a partially assigned week', async () => {
  assert.deepEqual(await loadFutureSchedule(client, 15, 18), { games: [], provisional: true });
  const result = await loadFutureSchedule(fixture([game, { ...pending, week: 16 }]), 15, 16);
  assert.equal(result.games.length, 1);
  assert.equal(result.provisional, true);
  assert.equal(kickoff(null), null);
  assert.equal(kickoff('2026-09-13T04:00:00Z'), null);
});

test('invalid or non-future preview requests never query the client', async () => {
  for (const week of [14, 15, 15.5, 19, null]) {
    await assert.rejects(loadFutureSchedule(null, 15, week), /invalide/);
  }
});

test('database errors stay distinct from an empty calendar', async () => {
  const offline = fixture([], new Error('offline'));
  await assert.rejects(loadWeekIndex(offline, 15, true), /offline/);
  await assert.rejects(loadFutureSchedule(offline, 15, 16), /offline/);
});
