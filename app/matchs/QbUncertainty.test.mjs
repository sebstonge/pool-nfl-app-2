import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import test from 'node:test';
import { selectionSnapshot } from '../../lib/seasons/qbSnapshot.mjs';

const require = createRequire(import.meta.url);
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const source = await readFile(new URL('./QbUncertainty.js', import.meta.url), 'utf8');
const { code } = await require('next/dist/build/swc').transform(source, {
  filename: 'QbUncertainty.jsx',
  jsc: { parser: { syntax: 'ecmascript', jsx: true }, transform: { react: { runtime: 'automatic' } } },
  module: { type: 'commonjs' },
});
const component = {};
new Function('require', 'exports', code)(require, component);
const starter = Object.freeze({ id: 'slot', espn_athlete_id: '99', name: 'Current QB' });
const replacement = { ...starter, espn_athlete_id: '101', name: 'Other QB' };
const render = (qb, uncertainty, selected) =>
  renderToStaticMarkup(React.createElement(component.QbName, { qb, uncertainty, selected }));

test('Q is an accessible orange indicator for the current starter only', () => {
  const marked = render(starter, { slot: '99' });
  assert.match(marked, /Current QB.*\(Q\)/);
  assert.match(marked, /aria-label="Titularisation incertaine"/);
  assert.match(marked, /color:#fb923c/);
  assert.equal(render(starter, {}), 'Current QB');
  assert.equal(render(starter, { another: '99' }), 'Current QB');
  assert.equal(render(replacement, { slot: '99' }), 'Other QB');
  assert.equal(starter.name, 'Current QB');
});

test('a submitted snapshot can acquire and lose a Q without transferring it to a different athlete', () => {
  const pick = Object.freeze({ qb_id: 'slot', selected_espn_athlete_id: '99',
    selected_team: 'Commanders', selected_qb_name: 'Current QB' });
  const selected = selectionSnapshot(pick);
  assert.equal(render(selected, {}, selected), 'Current QB');
  assert.match(render(selected, { slot: '99' }, selected), /\(Q\)/);
  assert.equal(render(selected, { slot: '101' }, selected), 'Current QB');
  assert.equal(render(replacement, { slot: '99' }, selected), 'Other QB');
  assert.equal(render(replacement, { slot: '101' }, selected), 'Other QB');
  assert.equal(render(starter, { slot: '99' }, null), 'Current QB');
  assert.equal(render(selected, {}, selected), 'Current QB');
});

test('the submitted name keeps the warning on the selected athlete during a replacement', () => {
  const name = (qb, uncertainty) => renderToStaticMarkup(React.createElement(component.SubmittedQbName,
    { qb, uncertainty, selected: starter }));
  assert.match(name(starter, { slot: '99' }), /Current QB.*\(Q\)/);
  const changed = name(replacement, { slot: '99' });
  assert.match(changed, /^Other QB.*Current QB.*\(Q\)/);
  assert.equal(changed.match(/\(Q\)/g).length, 1);
  assert.equal(name(replacement, { slot: '101' }), 'Other QB');
  assert.equal(name(replacement, {}), 'Other QB');
});

test('a submitted page refreshes without reopening the menu, survives a read error and isolates weeks', async () => {
  const hooks = {};
  let result = null, effect, refresh;
  const react = { ...React, useState: () => [result, value => { result = value; }],
    useEffect: fn => { effect = fn; } };
  const win = { setInterval: (fn, delay) => { assert.equal(delay, 60000); refresh = fn; },
    clearInterval() {}, addEventListener() {}, removeEventListener() {} };
  const doc = { hidden: false, addEventListener() {}, removeEventListener() {} };
  new Function('require','exports','window','document',code)(id => id === 'react' ? react : require(id), hooks, win, doc);
  let response = { data: {} };
  const client = { regularSeason: async () => 2026, rpc: async (name, params) => {
    assert.equal(name, 'read_regular_qb_uncertainty');
    assert.deepEqual(params, {p_season:2026,p_week:15});
    return response;
  } };
  const read = (week=15) => hooks.useQbUncertainty(client, 'member', week, false);
  assert.deepEqual(read(), {});
  const cleanup = effect();
  await new Promise(resolve=>setImmediate(resolve));
  response = { data: { slot: '99' } };
  await refresh();
  assert.deepEqual(read(), { slot: '99' });
  assert.deepEqual(read(14), {});
  response = { error: new Error('offline') };
  await refresh();
  assert.deepEqual(read(), { slot: '99' });
  response = { data: {} };
  await refresh();
  assert.deepEqual(read(), {});
  cleanup();
});
