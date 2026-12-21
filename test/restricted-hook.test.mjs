// The default composer's restricted-asset hook (sequentia-extension#207): the popup's and the
// follower's side (src/restricted-hook.js) and the service worker's (src/restricted-wallet.js).
//   node --test test/restricted-hook.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { makeRestrictedDeps } from '../src/restricted-hook.js';
import { makeRestrictedWallet, SEND_WITHIN_MS, READ_TIMEOUT_MS, GUARD_POLL_MS, SPENT_HOLD_MS } from '../src/restricted-wallet.js';
import { tradeLife } from '../src/trade-lifecycle.js';
import { makeConductor } from '../src/bg-trades.js';
import { walletStopped, isWalletStopped } from '../src/wallet-stopped.js';
import { OPENAMP, ESPLORA } from '../src/config.js';
import { createEngine } from '../vendor/user-trade.js';
import * as seqob from '../vendor/seqob.js';
import { buildTx, setWitnesses, readTx, rev } from '../vendor/restricted-trade.js';

const json = (name) => JSON.parse(readFileSync(new URL('./fixtures/' + name, import.meta.url)));
const [, ISSUED] = json('oamp-issuance-vectors.json');
const GATED = json('restricted-offer-vectors.json')[1];
const R = ISSUED.asset.id;                       // a restricted asset, committed to by its issuance
const Q = 'b044a64a4cb97f0bdf51f42c56813488ed842d25c0f013cfdd910afd3d1af7fc';
const F = 'cc'.repeat(32);
// The fixtures' enclave of that asset (the web wallet's oamp-enclave-fixtures.mjs).
const WALLET_KEY = '1b84c5567b126440995d3ed5aaba0565d71e1834604819ff9c17f5e9d5dd078f';
const POLICY_X = '4d4b6cd1361032ca9bd2aeb9d900aa4d45d9ead80ac9423374c451a7254d0766';
const ENCLAVE = {
  transfer_leaf: '20' + WALLET_KEY + 'ad20' + POLICY_X + 'ac',
  transfer_control: 'c450929b74c1a04954b78b4b6035e97a5e078a5a0f28ec96d547bfee9ace803ac07c6f03515d27cc7b1d13740c343648ce451ed4de790b9b677b7e1691fb44348d',
  script_pubkey: '51208349d6e1cca7a163a8f68d896cea8e67bcb48cd01d1e3fd43a84b333e8b05313',
};
const WPKH = '0014' + '11'.repeat(20);
const ORDER_TXID = '07'.repeat(32);
const ORDER_SCRIPT = '5120' + '55'.repeat(32);

function offer(over = {}) {
  const o = JSON.parse(JSON.stringify(GATED));
  o.pair.base_asset = o.offer_asset = R;
  Object.assign(o.gated_order, { asset_a: rev(R), policy_x: Buffer.from(POLICY_X, 'hex').toString('base64'), policy_server: OPENAMP, covenant_txid: ORDER_TXID, covenant_vout: 0 });
  Object.assign(o.gated_order, over);
  return seqob.signOffer(o, Uint8Array.from({ length: 32 }, () => 1));
}

// The unsigned trade a PSET of the host's carries, for the stand-in signer.
function psetTx(b64) {
  const b = Buffer.from(b64, 'base64');
  let at = 5;
  const n = () => { const v = b[at++]; if (v < 0xfd) return v; const w = b.readUInt16LE(at); at += 2; return w; };
  const map = () => { const m = new Map(); for (let k = n(); k; k = n()) { const key = b.subarray(at, at += k).toString('hex'); const len = n(); m.set(key, b.subarray(at, at += len)); } return m; };
  const g = map();
  const inputs = Array.from({ length: g.get('04')[0] }, () => { const m = map(); return { txid: rev(m.get('0e').toString('hex')), vout: m.get('0f').readUInt32LE() }; });
  const outputs = Array.from({ length: g.get('05')[0] }, () => {
    const m = map(), assetKey = [...m.keys()].find((k) => k.startsWith('fc'));
    return { value: m.get('03').readBigUInt64LE(), script: m.get('04').toString('hex'), asset: rev(m.get(assetKey).toString('hex')) };
  });
  return { inputs, outputs };
}

// The service worker over a stand-in wallet, explorer and policy server.
function world(over = {}) {
  const seen = { signed: 0, checked: 0, cosigned: [] };
  const coins = [{ txid: '01'.repeat(32), vout: 0, asset: Q, value: '1000', scriptPubkey: WPKH, chain: 0, index: 0 },
    { txid: '02'.repeat(32), vout: 0, asset: F, value: '10000', scriptPubkey: WPKH, chain: 0, index: 1 }];
  const outputs = {
    [ORDER_TXID]: { value: 400, asset: R, scriptpubkey: ORDER_SCRIPT },
    [coins[0].txid]: { value: 1000, asset: Q, scriptpubkey: WPKH },
    [coins[1].txid]: { value: 10000, asset: F, scriptpubkey: WPKH },
  };
  const metadata = over.metadata || ISSUED.asset;
  const answer = (body, status = 200) => ({ ok: status < 300, status, json: async () => body });
  const fetchFn = async (url, init) => {
    if (over.fetchHook) { const h = over.fetchHook(url, init); if (h) return h; }
    if (url.startsWith(ESPLORA)) {
      const path = url.slice(ESPLORA.length);
      if (path === '/tx/' + metadata.issue_txid) return answer(ISSUED.tx);
      if (path.includes('/outspend/')) return answer({ spent: false });
      const o = outputs[path.slice(4)];
      return o ? answer({ vout: [o] }) : answer(null, 404);
    }
    if (url === OPENAMP + '/v1/assets/' + R) return answer(metadata);
    if (url.includes('/address?asset=')) return answer(over.enclave || ENCLAVE);
    if (url === OPENAMP + '/v1/check') { seen.checked++; return answer({ ok: true }); }
    if (url === OPENAMP + '/v1/cosign') { const body = JSON.parse(init.body); seen.cosigned.push(body); return answer({ txid: readTx(body.tx).txid }); }
    throw new Error('unexpected ' + url);
  };
  const state = { key: WALLET_KEY, live: true };
  const ask = makeRestrictedWallet({
    identity: () => ({ aid: 'a1'.repeat(20), xonly: WALLET_KEY }), ownKey: () => state.key,
    assets: () => ({ [R]: metadata }), balance: () => '700', refreshBalances: async () => {},
    coins: () => over.coins ? over.coins(coins) : coins, keyOrigin: () => ({ fingerprint: '00000000', path: [], pubkey: () => '02' + '11'.repeat(32) }),
    signPset: async (b64, check) => {
      check(); seen.signed++;
      const t = psetTx(b64);
      return setWitnesses(buildTx(t.inputs, t.outputs), t.inputs.map((_, i) => (i ? ['aa'] : [])));
    },
    enclaveSighash: () => '00'.repeat(32), signDigest: () => '00'.repeat(64),
    receiveScript: () => WPKH, scriptOf: () => WPKH, isOwnAddress: () => true, freshAddress: () => 'tb1own',
    onchain: async () => 0n, held: async () => ({}), sync: async () => {},
    meta: () => ({ ticker: 'RSTB', precision: 0 }), feeRate: () => 100000000n,
    leaf: async () => null, leafSum: async () => null, chainFacts: async () => ({ open: true }),
    quietUntil: async () => {}, isDefault: async () => true, courier: async () => { throw new Error('a gated fill opens no courier'); },
    fetchFn, now: over.now,
  });
  const guard = () => state.live;
  return { seen, state, ask, guard, coins, req: (method, params) => ask(method, params, guard) };
}
const takeParams = (o = offer()) => ({ kind: 'gated', raw: o, status: null, receive: '100', feeAsset: F });

test('take: checked and signed, held unsent until send, with its txid first', async () => {
  const w = world();
  const made = await w.req('take', takeParams());
  assert.equal(made.ok, true, JSON.stringify(made.error));
  assert.equal(w.seen.signed, 1);
  assert.equal(w.seen.checked, 1);
  assert.equal(w.seen.cosigned.length, 0, 'nothing is broadcast before the record has the txid');
  assert.deepEqual(made.value.ownInputs.map((i) => i.txid), ['01'.repeat(32), '02'.repeat(32)]);
  const sent = await w.req('send', { id: made.value.id });
  assert.deepEqual(sent, { ok: true, value: { txid: made.value.txid } });
  assert.equal(w.seen.cosigned.length, 1);
  const again = await w.req('send', { id: made.value.id });
  assert.equal(again.error.kind, 'refused');
  assert.equal(w.seen.cosigned.length, 1);
});

test('take: terms the maker did not sign are refused before anything is signed', async () => {
  const w = world(), o = offer();
  o.gated_order.rate_num = '1';
  const r = await w.req('take', takeParams(o));
  assert.equal(r.error.kind, 'refused');
  assert.equal(w.seen.signed, 0);
});

test('take: the enclave is held to the contract its issuance commits to', async () => {
  const cases = [
    { metadata: { ...ISSUED.asset, policy_pub: '22'.repeat(32) } },
    { metadata: { ...ISSUED.asset, contract_hash: '22'.repeat(32) } },
    { enclave: { ...ENCLAVE, script_pubkey: '5120' + '22'.repeat(32) } },
    { enclave: { ...ENCLAVE, transfer_control: ENCLAVE.transfer_control.slice(0, 66) } },
  ];
  for (const c of cases) {
    const w = world(c);
    const r = await w.req('take', takeParams());
    assert.equal(r.ok, false, JSON.stringify(c));
    assert.equal(w.seen.signed, 0);
    assert.equal(w.seen.cosigned.length, 0);
  }
});

test('take: a wallet locked before send broadcasts nothing', async () => {
  const w = world();
  const made = await w.req('take', takeParams());
  w.state.live = false;
  await assert.rejects(w.req('send', { id: made.value.id }), isWalletStopped);
  assert.equal(w.seen.cosigned.length, 0);
});

test('take: a trade not sent in time is dropped, and the next one is built', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const w = world();
  const made = await w.req('take', takeParams());
  t.mock.timers.tick(SEND_WITHIN_MS);
  const late = await w.req('send', { id: made.value.id });
  assert.equal(late.error.kind, 'refused');
  assert.equal(w.seen.cosigned.length, 0);
  const last = await w.req('take', takeParams());
  assert.equal(last.ok, true);
  await w.req('send', { id: last.value.id });
});

test('an enclave identity of another wallet signs nothing and names no balance', async () => {
  const w = world();
  w.state.key = '33'.repeat(32);
  await assert.rejects(w.req('take', takeParams()), isWalletStopped);
  await assert.rejects(w.req('balance', { asset: R }), isWalletStopped);
  assert.equal(w.seen.signed, 0);
});

test('no request signs what its caller chose', async () => {
  const w = world();
  for (const m of ['sign', 'signDigest', 'signPset', 'signEnclave', 'toString', 'constructor']) {
    await assert.rejects(w.req(m, { digest: '00'.repeat(32) }), /no such request/);
  }
});

// ---- the popup's side ----
function deps(answers = {}, over = {}) {
  const asked = [];
  const life = tradeLife();
  const d = makeRestrictedDeps({
    ask: (method, params) => life.run(async () => { asked.push({ method, params }); const a = answers[method]; return typeof a === 'function' ? a(params, life) : { ok: true, value: a }; }),
    check: () => life.check(),
    assets: () => ({ [R]: { id: R, enforcement: 'cosign' }, [F]: { id: F, enforcement: 'damp' } }),
    name: () => 'RSTB', relayBook: async () => [], relayBase: () => 'http://relay',
    held: () => 5n, onItsWay: () => 3n, fetchFn: async () => ({ ok: false, status: 400 }), ...over,
  });
  return { d, asked, life };
}

test('only a co-signed asset is restricted; its figure is the enclave’s', async () => {
  const { d, asked } = deps({ balance: '700' });
  assert.equal(d.isRestricted(R), true);
  assert.equal(d.isRestricted(F), false);
  assert.equal(d.isRestricted(Q), false);
  assert.equal(await d.held(R), 700n);
  assert.equal(await d.held(Q), 5n);
  assert.equal(d.onItsWay(R), 0n);
  assert.equal(d.onItsWay(Q), 3n);
  assert.deepEqual(asked.map((a) => a.method), ['balance']);
  assert.equal(await d.available(), true);
});

test('a refusal keeps its kind and coins', async () => {
  const { d } = deps({ moveQuote: () => ({ ok: false, error: { message: 'settle first', kind: 'settle_first', coins: ['c'] } }) });
  await assert.rejects(d.moveQuote([{ hex: Q, atoms: 1n }]), (e) => e.kind === 'settle_first' && e.coins[0] === 'c' && /settle first/.test(e.message));
});

test('take: the txid is recorded between take and send', async () => {
  const order = [];
  const { d } = deps({
    take: () => { order.push('take'); return { ok: true, value: { id: 'r1', txid: 'ab', ownInputs: [] } }; },
    send: () => { order.push('send'); return { ok: true, value: { txid: 'ab' } }; },
  });
  const entry = { kind: 'gated', raw: { _relayJson: offer() } };
  assert.deepEqual(await d.take(entry, { receive: 100n, feeAsset: F, onTxid: (t) => order.push('record ' + t) }), { txid: 'ab' });
  assert.deepEqual(order, ['take', 'record ab', 'send']);
});

test('take: a composer let go of between the two sends nothing', async () => {
  const { d, asked, life } = deps({ take: () => ({ ok: true, value: { id: 'r1', txid: 'ab' } }), drop: true });
  await assert.rejects(d.take({ kind: 'gated', raw: {} }, { receive: 1n, feeAsset: F, onTxid: () => { life.alive = false; } }), (e) => isWalletStopped(e) && e.kind === 'stopped');
  assert.equal(asked.at(-1).method, 'take', 'nothing is asked for a composer let go of');
  assert.ok(!asked.some((a) => a.method === 'send'));
});

test('a move to the chain is asked once and waited for, ending when the wallet stops', async () => {
  let looks = 0;
  const said = [];
  const { d, asked } = deps({ moveStart: { done: false, what: '1 X', minutes: 5 }, moveCheck: () => ({ ok: true, value: { done: ++looks === 3 } }) }, { sleep: async () => {} });
  assert.equal(await d.ensure([{ hex: Q, atoms: 9n }], (t) => said.push(t)), true);
  assert.equal(asked.filter((a) => a.method === 'moveStart').length, 1);
  assert.deepEqual(asked[0].params, { needs: [{ hex: Q, atoms: '9' }] });
  assert.equal(said.length, 1);
  const stopped = deps({ moveStart: { done: false, what: '1 X', minutes: 5 }, moveCheck: () => { throw walletStopped(); } }, { sleep: async () => {} });
  await assert.rejects(stopped.d.ensure([{ hex: Q, atoms: 9n }], () => {}), isWalletStopped);
});

test('the vendored engine prices a restricted pair from its book through the hook', async () => {
  const o = offer();
  seqob.normRelayOffer(o);
  const book = [{ ...o, _verified: seqob.verifyOffer(o) }];
  const { d } = deps({ eligible: null, feeAsset: Q, fee: '10', balance: '0', moveQuote: null }, { relayBook: async () => book, held: () => 1000n });
  const engine = createEngine({ restricted: d, store: { getItem: () => null, setItem() {} }, tag: () => 'w', leaves: { command: async () => [] } });
  assert.equal(engine.isRestricted(R), true);
  const q = await engine.quote({ payAsset: Q, receiveAsset: R, amount: '200' });
  assert.equal(q.ok, true, q.why);
  assert.equal(q.ticket.source, 'restricted');
  assert.equal(q.ticket.amountOut, '100');
  const card = { text: 'ask the issuer', choices: [] };
  const no = deps({ eligible: card }, { relayBook: async () => book });
  const engine2 = createEngine({ restricted: no.d, store: { getItem: () => null, setItem() {} }, tag: () => 'w', leaves: { command: async () => [] } });
  assert.deepEqual((await engine2.quote({ payAsset: Q, receiveAsset: R, amount: '200' })).card, card);
});

// ---- wiring ----
test('the popup, the follower and the service worker are wired to the hook', () => {
  const read = (p) => readFileSync(new URL('../' + p, import.meta.url), 'utf8');
  assert.match(read('popup/popup.js'), /restricted: makeRestrictedDeps\(\{\s*ask: \(method, params\) => trpc\('default\.restricted', \{ method, params \}\)/);
  assert.match(read('src/trade-follow.js'), /deps\.restricted = makeRestrictedDeps\(\{\s*ask: \(method, params\) => ask\('restricted'/);
  assert.match(read('background.js'), /'default\.restricted': async \(\{ method, params, tag, generation \}\) => \{\s*const guard = walletGuard\(generation\);\s*checkWallet\(generation\);\s*if \(tag !== await walletTagNow\(\)\) throw walletStopped\(\);/);
});

test('the composer lists a co-signed restricted asset with what its enclave holds', () => {
  const popup = readFileSync(new URL('../popup/popup.js', import.meta.url), 'utf8');
  const extract = (name) => popup.match(new RegExp(`function ${name}\\([^]*?\\n\\}`))[0];
  const OV = { rows: [{ key: 'oamp:' + R, total: '700', ticker: 'RSTB', precision: 0 }], registryAssets: {},
    oampAssets: [{ id: R, ticker: 'RSTB', enforcement: 'cosign' }, { id: F, ticker: 'DAMP', enforcement: 'damp' }] };
  const line = popup.match(/^function held\(h\) .*$/m)[0];
  const api = new Function('OV', 'pairs', 'assetInfo', `${extract('knownAssets')}\n${extract('metaOf')}\n${line}\nreturn { knownAssets, metaOf, held };`)(OV, { chains: {} }, {});
  assert.deepEqual(api.knownAssets(), ['BTC', R]);
  assert.equal(api.metaOf(R).ticker, 'RSTB');
  assert.equal(api.held(R), 700n);
});

test('a background pass’s restricted request is answered only for the wallet followed', async () => {
  const got = [];
  let tag = 'w1';
  const c = makeConductor({ unlocked: async () => true, walletTag: async () => tag, operator: async () => ({ server: 's' }),
    token: () => 't1', pass: async () => ({ open: 0 }), tellStop: async () => {},
    restricted: async (method, params, o) => { got.push({ method, params, tag: o.tag, live: o.guard() }); return { ok: true }; } });
  await c.kick('unlock');
  const wallet = { tag: 'w1', token: 't1' };
  assert.deepEqual(await c.answer({ op: 'restricted', wallet, method: 'moving', params: {} }), { ok: true });
  assert.deepEqual(got, [{ method: 'moving', params: {}, tag: 'w1', live: true }]);
  await c.stop('lock');
  await assert.rejects(c.answer({ op: 'restricted', wallet, method: 'take', params: {} }), isWalletStopped);
  assert.equal(got.length, 1);
});

// ---- a stalled policy server, and coins a send has spent ----
test('a policy POST that never answers times out and the next trade is built', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  let stall = true;
  const w = world({ fetchHook: (url) => (stall && url === OPENAMP + '/v1/check' ? new Promise(() => {}) : null) });
  const first = w.req('take', takeParams());
  const second = w.req('take', takeParams());
  await new Promise((r) => setImmediate(r));
  t.mock.timers.tick(READ_TIMEOUT_MS);
  const r = await first;
  assert.equal(r.ok, false);
  assert.notEqual(r.error.kind, 'refused', 'a stall is not a refusal');
  stall = false;
  const next = await second;
  assert.equal(next.ok, true, 'the queue slot was released');
  assert.equal(w.seen.cosigned.length, 0);
  await w.req('send', { id: next.value.id });
});

test('a policy POST in flight ends when its wallet is locked, and another wallet is not held', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const w = world({ fetchHook: (url) => (url === OPENAMP + '/v1/check' && w.state.live ? new Promise(() => {}) : null) });
  const first = assert.rejects(w.req('take', takeParams()), isWalletStopped);
  await new Promise((r) => setImmediate(r));
  w.state.live = false;
  t.mock.timers.tick(GUARD_POLL_MS);
  await first;
  assert.equal(w.seen.signed, 0);
  const other = await w.ask('take', takeParams(), () => true);
  assert.equal(other.ok, true);
  await w.ask('send', { id: other.value.id }, () => true);
});

test('a cosign that times out is not a refusal, and its coins stay out of the next trade', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const w = world({ fetchHook: (url) => (url === OPENAMP + '/v1/cosign' ? new Promise(() => {}) : null) });
  const made = await w.req('take', takeParams());
  const sent = w.req('send', { id: made.value.id });
  await new Promise((r) => setImmediate(r));
  t.mock.timers.tick(READ_TIMEOUT_MS);
  const r = await sent;
  assert.equal(r.ok, false);
  assert.notEqual(r.error.kind, 'refused', 'whether it was broadcast is not known');
  const next = await w.req('take', takeParams());
  assert.equal(next.ok, false, 'the coins the unanswered send may have spent are not picked again');
});

test('two consecutive trades never pick the same input while the wallet lists the first one’s coins', async () => {
  const w = world();
  // Two more coins, so that the second trade has others to pick.
  w.coins.push({ txid: '03'.repeat(32), vout: 0, asset: Q, value: '1000', scriptPubkey: WPKH, chain: 0, index: 2 },
    { txid: '04'.repeat(32), vout: 0, asset: F, value: '10000', scriptPubkey: WPKH, chain: 0, index: 3 });
  const a = await w.req('take', takeParams());
  await w.req('send', { id: a.value.id });
  const b = await w.req('take', takeParams());
  assert.equal(b.ok, true, JSON.stringify(b.error));
  const first = new Set(a.value.ownInputs.map((i) => i.txid + ':' + i.vout));
  for (const i of b.value.ownInputs) assert.ok(!first.has(i.txid + ':' + i.vout), 'picked again: ' + i.txid);
  await w.req('send', { id: b.value.id });
});

test('a trade dropped or refused before its broadcast gives its coins back', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const w = world();
  const a = await w.req('take', takeParams());
  t.mock.timers.tick(SEND_WITHIN_MS);          // dropped unsent
  assert.equal((await w.req('send', { id: a.value.id })).error.kind, 'refused');
  const b = await w.req('take', takeParams());  // the same, only, coins
  assert.equal(b.ok, true, JSON.stringify(b.error));
  assert.deepEqual(b.value.ownInputs.map((i) => i.txid), a.value.ownInputs.map((i) => i.txid));
  // Locked before send: nothing is broadcast, nothing is held out.
  w.state.live = false;
  await assert.rejects(w.req('send', { id: b.value.id }), isWalletStopped);
  w.state.live = true;
  const d = await w.req('take', takeParams());
  assert.equal(d.ok, true);
  await w.req('send', { id: d.value.id });
  // The policy server refusing the cosign gives them back too.
  const w2 = world({ fetchHook: (url) => (url === OPENAMP + '/v1/cosign' ? { ok: false, status: 403, json: async () => ({ error: 'no' }) } : null) });
  const c = await w2.req('take', takeParams());
  assert.equal((await w2.req('send', { id: c.value.id })).error.kind, 'refused');
  const e = await w2.req('take', takeParams());
  assert.equal(e.ok, true);
  await w2.req('send', { id: e.value.id });
});

test('a spent coin is forgotten once the wallet’s list no longer has it', async () => {
  let gone = [];
  const w = world({ coins: (cs) => cs.filter((c) => !gone.includes(c.txid)) });
  const a = await w.req('take', takeParams());
  await w.req('send', { id: a.value.id });
  assert.equal((await w.req('take', takeParams())).ok, false);
  gone = a.value.ownInputs.map((i) => i.txid);          // the wallet synced: they are spent
  w.coins.push({ txid: '05'.repeat(32), vout: 0, asset: Q, value: '1000', scriptPubkey: WPKH, chain: 0, index: 4 },
    { txid: '06'.repeat(32), vout: 0, asset: F, value: '10000', scriptPubkey: WPKH, chain: 0, index: 5 });
  const last = await w.req('take', takeParams());
  assert.equal(last.ok, true);
  await w.req('send', { id: last.value.id });
});

test('the eligibility GET ends at once when its wallet is locked', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const w = world({ fetchHook: (url) => (url.startsWith(OPENAMP + '/v1/eligibility') ? new Promise(() => {}) : null) });
  const asked = assert.rejects(w.req('eligible', { asset: R, atoms: '1' }), isWalletStopped);
  await new Promise((r) => setImmediate(r));
  w.state.live = false;
  t.mock.timers.tick(GUARD_POLL_MS);          // far short of READ_TIMEOUT_MS
  await asked;
});

test('a broadcast’s coins stay out past the hold until synced; an uncertain co-sign’s expire', async () => {
  let clock = 1_000_000;
  const gone = [];
  const run = async (hook) => {
    const w = world({ now: () => clock, fetchHook: hook, coins: (cs) => cs.filter((c) => !gone.includes(c.txid)) });
    const a = await w.req('take', takeParams());
    await w.req('send', { id: a.value.id }).catch(() => {});
    return { w, a };
  };
  const ok = await run(() => null);
  clock += SPENT_HOLD_MS + 1;
  assert.equal((await ok.w.req('take', takeParams())).ok, false, 'confirmed: still held past the hold');
  gone.push(...ok.a.value.ownInputs.map((i) => i.txid));      // pruned by sync
  ok.w.coins.push({ txid: '05'.repeat(32), vout: 0, asset: Q, value: '1000', scriptPubkey: WPKH, chain: 0, index: 4 },
    { txid: '06'.repeat(32), vout: 0, asset: F, value: '10000', scriptPubkey: WPKH, chain: 0, index: 5 });
  assert.equal((await ok.w.req('take', takeParams())).ok, true, 'pruned by the sync');

  gone.length = 0;
  const bad = await run((url) => (url === OPENAMP + '/v1/cosign' ? { ok: false, status: 503, json: async () => ({}) } : null));
  assert.equal((await bad.w.req('take', takeParams())).ok, false, 'uncertain: held at first');
  clock += SPENT_HOLD_MS + 1;
  assert.equal((await bad.w.req('take', takeParams())).ok, true, 'uncertain: expired after the hold');
});
