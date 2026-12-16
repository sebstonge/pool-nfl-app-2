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
