// A send is held by the wallet at once, on a private chain with the extension's own service worker
// code. Each case runs on its own and the run fails if any does:
//
//  send-screen  the Send screen (prepareSend, confirmSend): read before any scan has applied, the
//               coins it spent are gone from the wallet's coins and its change is there;
//  plain        sendToAddress, the same; speed-up: a child paying for it, the same; both mined;
//  mid-scan     a send confirmed while a scan is under way (the explorer's answers held until the
//               send has gone out): the scan applies without "Update created on a wallet with
//               status …", and the coins are right after it and after the next scan;
//  hex          a transaction of the wallet's broadcast as hex (broadcastRaw, as a site's signed
//               transaction is): held the same; one that spends none of the wallet's coins changes
//               nothing in it and shows in no history;
//  sweep        the maker credits moved into the wallet's own coins (sweepCredit): before any
//               scan the credits' coin is gone and the payment is the wallet's; a scan made while
//               the explorer does not show the sweep yet counts the amount once, not twice;
//  beaten       a send replaced by another device with the same phrase (the same coin, a higher
//               fee): at the scan that returns the replacement it leaves the list of own sends;
//               its change and the coin both spent do not count, and History says it was replaced;
//  gone         a send the explorer stops showing: after two reads of /tx/<txid> a minute apart it
//               leaves the list and History says it was dropped; from the next scan that brings
//               anything new its coin counts again.
//
//   SEQUENTIAD=/path/to/sequentiad PORT_BASE=<first of 6 free ports> node test/regtest/send-held.mjs [case …]
//
// PORT_BASE is required (no port is picked at random: ports from 32768 up are the system's).
// Node data goes under TMPDIR (or the system's temporary directory) and is removed at the end,
// also when the node cannot be started.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { register } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { rpcCall, startEsploraShim } from './esplora-shim.mjs';
import { startBox } from '../market/box.mjs';

const EXE = process.env.SEQUENTIAD, PORT_BASE = Number(process.env.PORT_BASE || 0);
if (!EXE || !PORT_BASE) { console.log('SKIP: set SEQUENTIAD and PORT_BASE'); process.exit(0); }
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'ext-send-held-'));
// A public test phrase, never funded anywhere but a local chain.
const PHRASE = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const COIN = 100000000;
const say = (s) => console.log('[send-held] ' + s);
const ONLY = new Set(process.argv.slice(2));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const P = (k) => PORT_BASE + k;

async function warm(ask) {
  for (let i = 0; ; i++) {
    try { return await ask(); } catch (e) { if (e.code !== -28 || i >= 300) throw e; await sleep(200); }
  }
}

const procs = [];
let shim = null, box = null, failed = false, spawnError = null;
// A node that cannot start (a wrong SEQUENTIAD) is an error of the run, not an uncaught one.
const start = (args) => { const p = spawn(EXE, args, { stdio: 'ignore' }); p.on('error', (e) => { spawnError = e; }); procs.push(p); return p; };
// On any exit, an uncaught error included: the nodes are stopped and the directory removed.
process.on('exit', () => {
  for (const p of procs) if (p.exitCode == null && p.signalCode == null && p.pid != null) { try { p.kill('SIGKILL'); } catch {} }
  try { fs.rmSync(WORK, { recursive: true, force: true }); } catch {}
});
const up = async (ask) => { for (let i = 0; ; i++) { if (spawnError) throw spawnError; try { return await ask(); } catch (e) { if (i > 300) throw e; await sleep(200); } } };
const rpc = { url: `http://127.0.0.1:${P(2)}/`, auth: 'u:p' };
const call = (m, p = []) => warm(() => rpcCall(rpc, m, p));
const wcall = (m, p = []) => warm(() => rpcCall({ ...rpc, url: rpc.url + 'wallet/bank' }, m, p));
const pcall = (m, p = []) => warm(() => rpcCall({ url: `http://127.0.0.1:${P(0)}/`, auth: 'u:p' }, m, p));
try {
  // ---- the chain: a regtest parent and the anchored chain, X issued, fees in X ----
  for (const d of ['parent', 'node']) fs.mkdirSync(path.join(WORK, d));
  start([`-datadir=${path.join(WORK, 'parent')}`, '-chain=regtest', `-rpcport=${P(0)}`, `-port=${P(1)}`, '-listen=0', '-server',
    '-printtoconsole=0', '-rpcuser=u', '-rpcpassword=p', '-disablewallet']);
  await up(() => pcall('getblockcount'));
  const burn = (await pcall('getdescriptorinfo', ['raw(51)'])).descriptor;
  await pcall('generatetodescriptor', [5, burn]);
  start([`-datadir=${path.join(WORK, 'node')}`, '-chain=elementsregtest', '-con_bitcoin_anchor=1', '-validateanchor=1', '-mainchainrpchost=127.0.0.1',
    `-mainchainrpcport=${P(0)}`, '-mainchainrpcuser=u', '-mainchainrpcpassword=p', '-parentgenesisblockhash=0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206',
    '-anchorpollinterval=1', '-anchorminconf=1', `-rpcport=${P(2)}`, `-port=${P(3)}`, '-listen=0', '-server',
    '-printtoconsole=0', '-rpcuser=u', '-rpcpassword=p', '-txindex=1', '-initialfreecoins=2100000000000000',
    '-anyonecanspendaremine=1', '-blindedaddresses=0', '-con_default_blinded_addresses=0', '-validatepegin=0', '-con_parent_chain_signblockscript=51',
    '-con_any_asset_fees=1', '-fallbackfee=0.0001', '-maxtxfee=100']);
  await up(() => call('getblockcount'));
  await sleep(2000);
  await call('createwallet', ['bank']);
  const mine = async (n = 1) => call('generatetoaddress', [n, await wcall('getnewaddress')]);
  await mine(101); await wcall('rescanblockchain');
  const policy = (await call('getsidechaininfo')).pegged_asset;
  const genesis = await call('getblockhash', [0]);
  const X = (await wcall('issueasset', { assetamount: 1000, tokenamount: 0, blind: false, fee_asset: 'bitcoin' })).asset;
  await mine(1);
  const rates = await call('getfeeexchangerates'); rates[X] = COIN;
  await call('setfeeexchangerates', [rates]);
  shim = await startEsploraShim({ rpc, port: P(4) });
  box = await startBox({ port: P(5), esplora: shim.url, relay: null, rpc, site: null,
    assets: { [X]: ['GOLD', 'Gold (test)', 8] }, prices: { GOLD: 1000, SEQ: 0.37, tBTC: 84200 } });

  // ---- the extension, in Node, pointed at the chain ----
  register(pathToFileURL(path.join(ROOT, 'test/regtest/loader.mjs')).href, { data: { base: box.url, t4: 'http://127.0.0.1:9/', policyAsset: policy, genesis, recordsV2Height: null } });
  await import(pathToFileURL(path.join(ROOT, 'test/regtest/sw-stubs.mjs')).href);
  const lwk = await import(pathToFileURL(path.join(ROOT, 'pkg/lwk_wasm.js')).href);
  lwk.initSync({ module: fs.readFileSync(path.join(ROOT, 'pkg/lwk_wasm_bg.wasm')) });
  const engine = await import(pathToFileURL(path.join(ROOT, 'src/engine.js')).href);
  await import(pathToFileURL(path.join(ROOT, 'background.js')).href);
  const vault = await import(pathToFileURL(path.join(ROOT, 'src/vault.js')).href);
  const A = await import(pathToFileURL(path.join(ROOT, 'src/assets.js')).href);
  const ui = globalThis.__sw.ui;
  await vault.vaultCreate(PHRASE, 'regtest-only');
  await engine.ensureOpen();
  await Promise.allSettled([A.loadRegistry(), A.loadPrices(), A.fetchFeeRates()]);

  const me = engine.currentAddress(false).address;
  const other = await wcall('getnewaddress', ['', 'bech32']);
  for (let k = 0; k < 6; k++) await wcall('sendtoaddress', { address: me, amount: 10, assetlabel: X, fee_asset_label: 'bitcoin' });
  await mine(1);
  await engine.sync();
  say(`the wallet ${me} holds ${engine.getWollet().utxos().length} coins of 10 GOLD`);

  // The wallet's coins as it holds them now, and the transaction's inputs and outputs as the node
  // has it.
  const held = () => new Set(engine.getWollet().utxos().map((u) => `${u.outpoint().txid().toString()}:${u.outpoint().vout()}`));
  const spends = async (txid) => (await call('getrawtransaction', [txid, true])).vin.map((i) => `${i.txid}:${i.vout}`);
  // Read at once, before any scan has applied (or `when`): none of the coins it spent, and its change.
  function checkHeld(label, coins, txid, ins, when = 'before any scan has applied') {
    for (const c of ins) assert.ok(!coins.has(c), `${label}: the coin it spent (${c}) is gone from the wallet's coins ${when}`);
    assert.ok([...coins].some((c) => c.startsWith(txid + ':')), `${label}: its change is among the wallet's coins ${when}`);
    say(`${label}: ${txid}; ${when} its ${ins.length} spent coin(s) are gone and its change is there`);
  }

  const { DEFAULT_FEERATE } = await import(pathToFileURL(path.join(ROOT, 'src/config.js')).href);
  const other2 = await wcall('getnewaddress', ['', 'bech32']);
  const W = () => engine.getWollet();
  const coinsOf = (w) => new Set(w.utxos().map((u) => `${u.outpoint().txid().toString()}:${u.outpoint().vout()}`));
  const figure = async () => BigInt((await engine.balances()).seq[X] || '0');
  const failures = [];
  async function kase(name, f) {
    if (ONLY.size && !ONLY.has(name)) return;
    try { await f(); say(`${name}: passed`); }
    catch (e) { failures.push(name); say(`${name}: FAILED: ${(e && e.stack) || e}`); }
    try { await engine.sync(); } catch (e) { say(`${name}: the scan after it: ${(e && e.message) || e}`); }
  }
  // A transaction of the wallet's built and signed by the kit, not sent: its hex.
  const ownHex = async (w, to, atoms, utxos = null) => engine.withWollet(async () => {
    let b = engine.getNetwork().txBuilder().addExplicitRecipient(new lwk.Address(to), BigInt(atoms), new lwk.AssetId(X))
      .feeRate(DEFAULT_FEERATE).feeAsset(new lwk.AssetId(X), A.feeRateFor(X));
    if (utxos) b = b.feeRate(DEFAULT_FEERATE * 10).feeAsset(new lwk.AssetId(X), A.feeRateFor(X)).setWalletUtxos(utxos.map((o) => new lwk.OutPoint(o)));
    return w.finalize(engine.getSigner().sign(b.finish(w))).extractTx().toString();
  });

  await kase('send-screen', async () => {
    const p = await ui('prepareSend', { rows: [{ addr: other, amtS: '1', asset: X }], feeAsset: X });
    const { txid } = await ui('confirmSend', { id: p.id, kind: p.kind });
    checkHeld('the Send screen', held(), txid, await spends(txid));
    await mine(1);
  });
  await kase('plain', async () => {
    const { txid } = await engine.sendToAddress({ chain: 'seq', asset: X, amount: String(COIN), address: other });
    checkHeld('a plain send', held(), txid, await spends(txid));
    // Speed up: a child paying for this parent, spending its change.
    await engine.sync();
    const r = await engine.speedUp({ chain: 'seq', txid });
    checkHeld('Speed up', held(), r.child, await spends(r.child));
    await mine(1);
    assert.ok((await call('getrawtransaction', [r.child, true])).confirmations > 0, 'the child is in a block');
  });
  await kase('mid-scan', async () => {
    const p = await ui('prepareSend', { rows: [{ addr: other, amtS: '1', asset: X }], feeAsset: X });
    // A scan that brings something new (a block): one that brings nothing applies nothing.
    await mine(1);
    const hold = shim.holdScans();
    const scan = engine.sync();
    // The scan is under way, its answers held.
    const arrived = await Promise.race([hold.arrived.then(() => true), sleep(30_000).then(() => false)]);
    if (!arrived) { hold.release(); throw new Error('no scan asked the explorer within 30 s; its last requests: ' + shim.log.slice(-6).join(', ')); }
    const send = ui('confirmSend', { id: p.id, kind: p.kind });
    await sleep(500);                                 // the send is pressed while it runs
    hold.release();
    const [s, c] = await Promise.allSettled([scan, send]);
    assert.equal(c.status, 'fulfilled', 'the send went out: ' + (c.reason && c.reason.message));
    assert.equal(s.status, 'fulfilled', 'the scan applied, no "Sync failed": ' + (s.reason && s.reason.message));
    const txid = c.value.txid, ins = await spends(txid);
    checkHeld('a send confirmed during a scan', held(), txid, ins);
    await engine.sync();
    checkHeld('the same', held(), txid, ins, 'after the next scan');
    await mine(1);
  });
  await kase('hex', async () => {
    const hex = await ownHex(W(), other, COIN);
    const { txid } = await engine.broadcastRaw({ chain: 'sequentia', hex });
    checkHeld('a transaction of the wallet\'s broadcast as hex', held(), txid, await spends(txid));
    // One that spends nothing of the wallet's: the node's own wallet's, broadcast through it.
    const raw = await wcall('createrawtransaction', [[], [{ [other2]: 1 }]]);
    const funded = await wcall('fundrawtransaction', [raw, { fee_asset: policy }]);
    const signed = await wcall('signrawtransactionwithwallet', [funded.hex]);
    const before = [...held()].sort().join(), figs = JSON.stringify((await engine.balances()).seq);
    const { txid: theirs } = await engine.broadcastRaw({ chain: 'sequentia', hex: signed.hex });
    assert.equal([...held()].sort().join(), before, 'a transaction touching nothing of the wallet\'s changes none of its coins');
    assert.equal(JSON.stringify((await engine.balances()).seq), figs, 'nor any figure');
    assert.ok(!engine.seqHistory().some((r) => r.txid === theirs), 'and shows in no history');
    say(`hex: ${theirs}, the node wallet's, broadcast through the extension: nothing of the wallet's changed`);
    await mine(1);
  });
  await kase('sweep', async () => {
    const cw = engine.creditWollet();
    const credit = cw.address(0).address().toUnconfidential().toString();
    await wcall('sendtoaddress', { address: credit, amount: 10, assetlabel: X, fee_asset_label: 'bitcoin' });
    await mine(1);
    engine.watchCredits(true);
    await engine.sync();
    const fig0 = await figure();
    const { txid } = await engine.sweepCredit(X, String(9n * BigInt(COIN)));
    const ins = await spends(txid);
    for (const c of ins) assert.ok(!coinsOf(cw).has(c), `the credits' coin it spent (${c}) is gone from the credits before any scan`);
    assert.ok([...held()].some((c) => c.startsWith(txid + ':')), 'the payment is among the wallet\'s own coins before any scan');
    const fig1 = await figure();
    assert.ok(fig1 < fig0 && fig0 - fig1 < BigInt(COIN) / 100n, `the figure falls by the fee alone (${fig0} -> ${fig1})`);
    say(`sweep ${txid}: before any scan the credit is spent and the payment is the wallet's; the figure ${fig0} -> ${fig1}`);
    // A scan while the explorer does not show the sweep yet, one that brings something new (the
    // block that holds the sweep): both wallets keep it.
    shim.hideTx(txid);
    await mine(1);
    await engine.sync();
    const fig2 = await figure();
    assert.equal(fig2, fig1, `a scan that does not see the sweep yet counts it once (${fig1} -> ${fig2})`);
    shim.hideTx(txid, false);
    await mine(1);
  });
  await kase('beaten', async () => {
    // Another device with the same phrase: its own reading of the wallet, taken now.
    const w2 = new lwk.Wollet(engine.getNetwork(), engine.getSigner().wpkhSlip77Descriptor());
    // The engine's explorer client is one object: used only under the wallet's lock.
    const u2 = await engine.withWollet(() => engine.getClient().fullScan(w2));
    if (u2) w2.applyUpdate(u2);
    const { txid: first } = await engine.sendToAddress({ chain: 'seq', asset: X, amount: String(COIN), address: other });
    const coin = (await spends(first))[0];
    const by = await call('sendrawtransaction', [await ownHex(w2, other2, 5n * BigInt(COIN), [coin])]);
    say(`beaten: ${first} replaced on the node by ${by} (the same coin ${coin}, a higher fee)`);
    assert.ok(!(await call('getrawmempool')).includes(first), 'the node no longer has the first');
    await engine.sync();                              // the scan that returns the replacement
    const coins = held();
    assert.ok(![...coins].some((c) => c.startsWith(first + ':')), 'its change no longer counts');
    assert.ok(!coins.has(coin), `the coin both spent (${coin}) is not counted: the replacement spends it`);
    assert.ok([...coins].some((c) => c.startsWith(by + ':')), 'the replacement\'s change does');
    const row = engine.seqHistory().find((r) => r.txid === first);
    assert.ok(row && row.dropped === 'replaced' && !row.height, 'History says it was replaced: ' + JSON.stringify(row));
    await mine(1); await engine.sync();
    assert.ok(!held().has(coin) && ![...held()].some((c) => c.startsWith(first + ':')), 'and so after the next block');
    say(`beaten: at the scan that returned the replacement, ${first} left the list and History says it was replaced; its change and the coin both spent do not count`);
  });
  await kase('gone', async () => {
    // A send the node holds and the explorer stops showing (as one that left every mempool would read).
    const { txid: g } = await engine.sendToAddress({ chain: 'seq', asset: X, amount: String(COIN), address: other });
    const ins = await spends(g);
    await engine.sync();
    shim.hideTx(g);
    await engine.sync();                              // the first read of /tx/<g>: a miss
    assert.ok([...held()].some((c) => c.startsWith(g + ':')), 'one miss: still held');
    await sleep(61_000);
    await engine.sync();                              // the second, a minute later: gone
    const row = engine.seqHistory().find((r) => r.txid === g);
    assert.ok(row && row.dropped === 'gone' && !row.height, 'History says it was dropped: ' + JSON.stringify(row));
    // The kit lets it go at the next scan that brings anything new: a payment arriving.
    await wcall('sendtoaddress', { address: engine.currentAddress(false).address, amount: 1, assetlabel: X, fee_asset_label: 'bitcoin' });
    await engine.sync();
    const coins = held();
    assert.ok(![...coins].some((c) => c.startsWith(g + ':')), 'its change no longer counts');
    for (const c of ins) assert.ok(coins.has(c), `the coin it spent (${c}) counts again`);
    say(`gone: after two reads a minute apart ${g} left the list, History says it was dropped, and from the next scan with something new its coin counts again`);
    shim.hideTx(g, false);
    await mine(1);
  });
  if (failures.length) throw new Error('failed: ' + failures.join(', '));
  await engine.sync();
  say('every case passed');
} catch (e) {
  failed = true;
  say('FAILED: ' + (e.stack || e.message));
} finally {
  try { await box?.close(); } catch {}
  try { await shim?.close(); } catch {}
  try { await call('stop'); } catch {}
  try { await pcall('stop'); } catch {}
  // Each node is given 30 seconds to stop, then killed.
  for (const p of procs) {
    if (p.exitCode != null || p.signalCode != null || p.pid == null) continue;
    const gone = await Promise.race([new Promise((r) => p.once('exit', () => r(true))), sleep(30_000).then(() => false)]);
    if (!gone) { try { p.kill('SIGKILL'); } catch {} }
  }
  fs.rmSync(WORK, { recursive: true, force: true });
  setTimeout(() => process.exit(failed ? 1 : 0), 200);
}
