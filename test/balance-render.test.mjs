import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { userSplit, developerSplit } from '../src/balance-view.js';
import { partitionHidden } from '../src/hidden.js';
import { frozenSentence } from '../src/leaf-profiles.js';
import { DEFAULT_WORDS, homeOnWay } from '../vendor/default-arca.js';

const source = readFileSync(new URL('../popup/popup.js', import.meta.url), 'utf8');
function functionSource(name, async = false) {
  const start = source.indexOf(`${async ? 'async ' : ''}function ${name}(`);
  assert.ok(start >= 0, name);
  return source.slice(start, source.indexOf('\n}', start) + 2);
}
function el(tag, className = '', textContent = '') {
  return {
    tag, className: className || '', textContent, children: [], dataset: {},
    appendChild(child) { this.children.push(child); return child; },
    set innerHTML(value) { assert.equal(value, ''); this.children = []; },
    get classList() {
      const node = this;
      return {
        add(name) { this.toggle(name, true); },
        toggle(name, on) {
          const classes = new Set(node.className.split(' ').filter(Boolean));
          if (on) classes.add(name); else classes.delete(name);
          node.className = [...classes].join(' ');
        },
      };
    },
  };
}
const all = node => [node, ...node.children.flatMap(all)];
const lines = (node, cls) => all(node).filter(n => n.className.split(' ').includes(cls)).map(n => n.textContent);
const row = (key, extra = {}) => ({ key, ticker: key, name: key, precision: 0, total: '100',
  onchain: '100', ln: '0', registered: true, ...extra });
async function render(mode, rows) {
  const nodes = new Map();
  const $ = id => { if (!nodes.has(id)) nodes.set(id, el('div')); return nodes.get(id); };
  const context = {
    OV: { mode, rows, refOptions: ['USD'], ref: 'USD', pendingMove: { ticker: 'GOLD' } },
    $, el, userSplit, developerSplit, partitionHidden, frozenSentence, DEFAULT_WORDS, homeOnWay,
    applyMode() {}, SPLIT_OPEN: new Set(rows.map(r => r.key)), HIDDEN_OPEN: false,
    homeAsking: 0, newsAsking: 0, homeAmt: (_key, atoms) => String(atoms), homeMeta: key => ({ ticker: key }),
    rpc: async method => {
      if (method === 'leaves.home') return { home: { unreachable: true, offer: [{}],
        onWay: [{ asset: 'GOLD', value: '2' }] } };
      if (method === 'default.addressNews') return { news: [{ id: 'payment', text: 'Payment was not made.' }] };
      throw new Error(method);
    },
  };
  runInNewContext(['fmtAtoms', 'hideButton', 'renderOverview'].map(n => functionSource(n)).join('\n') + '\n' +
    ['renderHome', 'renderNews'].map(n => functionSource(n, true)).join('\n') + '\nrenderOverview();', context);
  await new Promise(resolve => setImmediate(resolve));
  return { list: $('assetList'), home: $('homeCard'), news: $('newsCard') };
}

const fixtures = [
  row('GOLD', { moving: '7', arriving: '10', redoing: '3', keptSafe: '4', frozen: '5',
    vesting: [{ atoms: '2', arriving: true }, { atoms: '6', vests: '3 November 2026' }] }),
  row('BTC', { arriving: '8' }),
];
for (const mode of ['user', undefined, 'unexpected', 'developer']) {
  test(`Balance transit lines require explicit developer mode: ${mode}`, async () => {
    const { list, home, news } = await render(mode, fixtures);
    const dev = mode === 'developer';
    assert.deepEqual(lines(list, 'fig'), ['100', '100']);
    assert.deepEqual(lines(list, 'moving-line'), dev ? [DEFAULT_WORDS.moving('7', 'GOLD')] : []);
    assert.deepEqual(lines(list, 'arriving-line'), dev ? [DEFAULT_WORDS.arriving('9', 'GOLD'), DEFAULT_WORDS.arriving('8', 'BTC')] : []);
    assert.deepEqual(lines(list, 'redoing-line'), dev ? [DEFAULT_WORDS.redoing('3', 'GOLD')] : []);
    assert.deepEqual(lines(list, 'kept-safe-line'), dev ? [DEFAULT_WORDS.keptSafe('4', 'GOLD')] : []);
    assert.deepEqual(lines(list, 'status'), dev ? ['Finishing a pending move of GOLD to Lightning…'] : []);
    assert.deepEqual(lines(list, 'frozen-line'), [frozenSentence('5', 'GOLD')]);
    assert.deepEqual(lines(list, 'vests-line'), [DEFAULT_WORDS.vests('6', 'GOLD', '3 November 2026')]);
    assert.ok(all(home).some(n => n.textContent === DEFAULT_WORDS.homeButton));
    assert.equal(lines(home, 'home-onway').length, 1);
    assert.deepEqual(lines(news, 'news-text'), ['Payment was not made.']);
    assert.ok(!home.className.includes('hide'));
    assert.ok(!news.className.includes('hide'));
    if (!dev) assert.doesNotMatch(all(list).map(n => n.textContent).join(' '), /moving|arriving|on its way/i);
  });
}
for (const mode of ['user', 'developer']) {
  test(`BTC moving suppresses a duplicate arriving line: ${mode}`, async () => {
    const { list } = await render(mode, [row('BTC', { moving: '7', arriving: '7' })]);
    assert.deepEqual(lines(list, 'moving-line'), mode === 'developer' ? [DEFAULT_WORDS.moving('7', 'BTC')] : []);
    assert.deepEqual(lines(list, 'arriving-line'), []);
  });
  test(`vested assets arriving have a developer-only line: ${mode}`, async () => {
    const { list } = await render(mode, [row('GOLD', { vesting: [{ atoms: '2', arriving: true }] })]);
    assert.deepEqual(lines(list, 'arriving-line'), mode === 'developer' ? [DEFAULT_WORDS.arriving('2', 'GOLD')] : []);
  });
}
