// The extension's pool join, move and leave against a private sequentiad
// chain, through the service worker's own message handlers.
//
//   SEQUENTIAD=/path/to/sequentiad [STAKE_AUTH_HEIGHT=n] [RELEASED_PKG=dir] \
//     [PORT_MIN=a PORT_MAX=b] node test/regtest/stake-records.mjs [block-one|fork]
//
// A record the extension creates (a join's, and the new record of a move)
// carries the staking key's statement. Whether the chain requires one is read
// from the binary: a node that knows -posstakeauthheight requires it from that
// height (STAKE_AUTH_HEIGHT, default 1), and one that does not never does.
//
// block-one: a custom chain whose stake records are second-generation from
//   block 1 (the custom-chain default). The released extension's join and move,
//   with no statement (RELEASED_PKG: the released pkg/, with the recipe its
//   src/staking.js used), refused with bad-record-auth by the mempool and in a
//   block while the rule binds, and mined where it does not; a join whose record
//   is refused finished from the payment it made; a join, found from the staking
//   key's script; a move, and in the block that refuses the released move, this
//   extension's move accepted; a stored join past its statement's expiry refused,
//   then rebuilt from its coin and mined; a coin a lost join left at the staking
//   key spent by the next join; join and move at the relay floor rate under the
//   node's default policy, and the old fee constants refused there; a spend
//   refused without a chain tip; leave.
// fork: -posrecordsv2height set a few blocks ahead, so the extension signs a
//   move the legacy way below it, refuses to sign across it, and signs the
//   second-generation way from it.
//
// Every transaction is checked into a block, and each record transaction's size
// as the wallet measures it against the node's. "In a block" for a refusal is
// the producer's next block with the transaction added, judged by
// testproposedblock (block-verdict.mjs). Nodes and data live in REGTEST_DIR
// (default: a fresh directory under the system temporary directory) and are
// removed at the end unless KEEP=1. PORT_MIN and PORT_MAX bound every port it
// uses; without them the system chooses.
//
// Not part of `node --test 'test/*.test.mjs'`: it needs a sequentiad binary.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { register } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { rpcCall, startEsploraShim } from './esplora-shim.mjs';
import { payingOutputs } from './drain-outputs.mjs';
import { freePort } from './ports.mjs';
import { blockVerdict } from './block-verdict.mjs';

const MODE = process.argv[2] || 'block-one';
const EXE = process.env.SEQUENTIAD;
if (!EXE) { console.log('SKIP: set SEQUENTIAD to a sequentiad binary'); process.exit(0); }
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const WORK = process.env.REGTEST_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'ext-stake-records-'));
fs.mkdirSync(WORK, { recursive: true });

const MNEMONIC = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const COIN = 100_000_000;
const UNBONDING = 5;
const PARENT_GENESIS = '0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206';

const log = (...a) => console.log('[stake-records]', ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));


// ---- nodes -----------------------------------------------------------------
const children = [];
// A failed assertion ends the process; the nodes must not outlive it.
process.on('exit', () => { for (const c of children) if (c.exitCode == null) c.kill('SIGTERM'); });
// A run stopped from outside (a timeout) takes its nodes with it.
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => process.exit(130));
async function startNode(name, args, rpcPort) {
  const dir = path.join(WORK, name);
  fs.mkdirSync(dir, { recursive: true });
  const child = spawn(EXE, [
    `-datadir=${dir}`, `-rpcport=${rpcPort}`, `-port=${await freePort()}`, '-listen=0', '-server',
    '-printtoconsole=0', '-rpcuser=u', '-rpcpassword=p', '-disablewallet', '-txindex=1', ...args,
  ], { stdio: 'ignore' });
  children.push(child);
  const rpc = { url: `http://127.0.0.1:${rpcPort}/`, auth: 'u:p' };
  for (let i = 0; ; i++) {
    try { await rpcCall(rpc, 'getblockcount'); break; } catch (e) {
      if (i > 300) throw new Error(`${name} did not start: ${e.message}`);
      await sleep(200);
    }
  }
  return { rpc, child, call: (m, p) => rpcCall(rpc, m, p) };
}
async function stopNode(n) {
  try { await n.call('stop'); } catch {}
  if (n.child.exitCode == null) await new Promise((r) => n.child.once('exit', r));
}

const producerKey = await (async () => {
  const { secp256k1, btc } = await import(pathToFileURL(path.join(ROOT, 'vendor/btc.js')).href);
  const sk = secp256k1.utils.randomSecretKey();
  const hex = (b) => [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return { wif: btc.WIF({ wif: 0xef }).encode(sk), pub: hex(secp256k1.getPublicKey(sk, true)) };
})();

const forkHeight = MODE === 'fork' ? 20 : null;
// Whether this binary has the statement rule, and from which height.
const KNOWS_AUTH = /posstakeauthheight/.test(execFileSync(EXE, ['-help-debug'], { encoding: 'utf8' }));
const AUTH_HEIGHT = Number(process.env.STAKE_AUTH_HEIGHT || 1);
log(`node ${KNOWS_AUTH ? `requires a statement from block ${AUTH_HEIGHT}` : 'has no statement rule'}`);
const parentPort = await freePort();
const parent = await startNode('parent', ['-chain=regtest'], parentPort);
const parentDescriptor = (await parent.call('getdescriptorinfo', ['raw(51)'])).descriptor;
await parent.call('generatetodescriptor', [5, parentDescriptor]);

const seqArgs = (extra) => [
  '-chain=elementsregtest', '-par=1', '-persistmempool=0',
  '-con_bitcoin_anchor=1', '-validateanchor=1', '-mainchainrpchost=127.0.0.1', `-mainchainrpcport=${parentPort}`,
  '-mainchainrpcuser=u', '-mainchainrpcpassword=p', `-parentgenesisblockhash=${PARENT_GENESIS}`,
  '-con_parent_chain_signblockscript=51', '-anchorpollinterval=1', '-anchorminconf=1',
  '-con_pos=1', '-posvrf=1', '-posslotinterval=1', '-signblockscript=51', '-initialfreecoins=2100000000000000',
  '-anyonecanspendaremine=0', '-con_blocksubsidy=0', '-con_connect_genesis_outputs=1', '-validatepegin=0',
  '-con_default_blinded_addresses=0', '-con_any_asset_fees=1', `-posunbonding=${UNBONDING}`, '-posunbonddepth=3', '-pospayoutnotice=3',
  `-staker=${producerKey.pub}:${COIN}`,
  ...(KNOWS_AUTH ? [`-posstakeauthheight=${AUTH_HEIGHT}`] : []),
  ...(forkHeight ? [`-posrecordsv2height=${forkHeight}`, `-poshardeningheight=${forkHeight}`] : []),
  ...extra,
];
const seqPort = await freePort();
let seq = await startNode('sequentia', seqArgs(['-acceptnonstdtxn=1']), seqPort);

/// One block from the mempool, anchored to a fresh parent block. Returns its
/// height, hash and the ids it carries.
async function produceHash() {
  await parent.call('generatetodescriptor', [1, parentDescriptor]);
  for (let i = 0; ; i++) {
    try { return (await seq.call('generateposblock', [producerKey.wif])).hash; } catch (e) {
      if (i > 50) throw e;
      await sleep(200);   // the anchor watcher has not seen the parent block yet
    }
  }
}
async function produce() {
  const before = await seq.call('getblockcount');
  const b = await seq.call('getblock', [await produceHash(), 1]);
  assert.equal(b.height, before + 1);
  return { height: b.height, txids: b.tx };
}
async function mined(txids, what) {
  const blk = await produce();
  for (const t of txids) assert.ok(blk.txids.includes(t), `${what}: ${t} is not in block ${blk.height}`);
  log(`${what}: block ${blk.height} carries ${txids.join(', ')}`);
  return blk;
}
const verdict = (hexes) => blockVerdict((m, p) => seq.call(m, p), produceHash, hexes);
const ruleBinds = async () => KNOWS_AUTH && (await seq.call('getblockcount')) + 1 >= AUTH_HEIGHT;

const results = { mode: MODE, rule: KNOWS_AUTH ? `from block ${AUTH_HEIGHT}` : 'none', txs: {}, refusals: {}, sizes: {}, runs: {} };
let SR;   // the vendored stake-records.js, loaded with the extension
/// The node's size and fee of a record transaction, beside the wallet's own
/// measure of its bytes.
async function measure(txid, what) {
  const t = await seq.call('getrawtransaction', [txid, 1]);
  const fee = t.vout.filter((o) => o.scriptPubKey.type === 'fee').reduce((a, o) => a + Math.round(o.value * COIN), 0);
  const wallet = SR.txVsize(t.hex);
  results.sizes[what] = { vsize: t.vsize, wallet, fee };
  assert.equal(wallet, t.vsize, `${what}: the wallet measures ${wallet} vB, the node ${t.vsize}`);
  return t;
}
async function mempoolRefuses(hex, re, what) {
  const r = (await seq.call('testmempoolaccept', [[hex]]))[0];
  assert.equal(r.allowed, false, `${what}: the mempool accepts it`);
  assert.match(r['reject-reason'], re, `${what}: mempool`);
  results.refusals[what + ', mempool'] = r['reject-reason'];
  log(`${what}: refused by the mempool: ${r['reject-reason']}`);
}
async function blockRefuses(hexes, re, what) {
  const v = await verdict(hexes);
  assert.notEqual(v, 'accepted', `${what}: a block accepts it`);
  assert.match(v, re, `${what}: in a block`);
  results.refusals[what + ', in a block'] = v;
  log(`${what}: refused in a block: ${v}`);
}
async function blockAccepts(hexes, what) {
  const v = await verdict(hexes);
  assert.equal(v, 'accepted', `${what}: ${v}`);
  log(`${what}: valid in a block`);
}

// ---- the chain's coins: genesis OP_TRUE to the extension's wallet -----------
const genesisHash = await seq.call('getblockhash', [0]);
const policyAsset = (await seq.call('getsidechaininfo')).pegged_asset;
await produce();
// What generateblock answers on this chain, recorded once: why block-verdict.mjs exists.
try { await seq.call('generateblock', ['raw(51)', []]); results.generateblock = 'accepted'; }
catch (e) { results.generateblock = e.message; }
log('generateblock on this chain:', results.generateblock);

// ---- the extension, pointed at this chain ----------------------------------
const shimPort = await freePort();
const pools = { block_seconds: 1, pools: [], stakers: 0, network_weight: '0' };
const shim = await startEsploraShim({ rpc: seq.rpc, port: shimPort, pools });
register(pathToFileURL(path.join(ROOT, 'test/regtest/loader.mjs')).href, {
  data: {
    base: shim.url, t4: 'http://127.0.0.1:9/', policyAsset, genesis: genesisHash,
    recordsV2Height: forkHeight,
  },
});
await import(pathToFileURL(path.join(ROOT, 'test/regtest/sw-stubs.mjs')).href);
const lwk = await import(pathToFileURL(path.join(ROOT, 'pkg/lwk_wasm.js')).href);
lwk.initSync({ module: fs.readFileSync(path.join(ROOT, 'pkg/lwk_wasm_bg.wasm')) });
const engine = await import(pathToFileURL(path.join(ROOT, 'src/engine.js')).href);
await import(pathToFileURL(path.join(ROOT, 'background.js')).href);
const ui = globalThis.__sw.ui;   // the service worker's own message listener
const config = await import(pathToFileURL(path.join(ROOT, 'src/config.js')).href);
assert.equal(config.ESPLORA, shim.url + '/api');
const staking = await import(pathToFileURL(path.join(ROOT, 'src/staking.js')).href);
SR = await import(pathToFileURL(path.join(ROOT, 'vendor/stake-records.js')).href);
const { STAKE_WORDS: SW } = await import(pathToFileURL(path.join(ROOT, 'vendor/stake-words.js')).href);
// This chain's height from which statements bind and waiting records are dropped at expiry.
staking.setStatementRuleHeight(KNOWS_AUTH ? AUTH_HEIGHT : null);

// The released extension's kit, for its join and move exactly as its
// src/staking.js built them (no tip, no expiry: no statement).
let old = null, oldNetwork = null;
if (process.env.RELEASED_PKG) {
  const dir = path.resolve(process.env.RELEASED_PKG);
  old = await import(pathToFileURL(path.join(dir, 'lwk_wasm.js')).href);
  old.initSync({ module: fs.readFileSync(path.join(dir, 'lwk_wasm_bg.wasm')) });
  oldNetwork = old.Network.regtestWithGenesis(new old.AssetId(policyAsset), genesisHash);
  log('released kit loaded from', dir);
} else log('SKIP the released code\'s cases: set RELEASED_PKG to the released pkg/');

await engine.openFromPhrase(MNEMONIC);
await engine.syncFresh();
const walletAddr = engine.currentAddress(false).address;
const controller = engine.stakerPublicKey();
log('wallet', walletAddr, 'staking key', controller);

{
  const g = await seq.call('getblock', [genesisHash, 2]);
  let src = null;
  for (const tx of g.tx) for (const o of tx.vout) if (o.scriptPubKey.hex === '51' && o.value > 0) src = { txid: tx.txid, vout: o.n, value: o.value };
  assert.ok(src, 'an OP_TRUE genesis output');
  const opTrue = (await seq.call('decodescript', ['51'])).segwit.address;
  const raw = await seq.call('createrawtransaction', [[{ txid: src.txid, vout: src.vout }],
    [{ [walletAddr]: 1000 }, { [opTrue]: Number((src.value - 1000 - 0.001).toFixed(8)) }, { fee: 0.001 }]]);
  const id = await seq.call('sendrawtransaction', [raw]);
  await mined([id], 'funding');
}
// From here on the node relays under its default policy, as the testnet does.
await stopNode(seq);
seq = await startNode('sequentia', seqArgs([]), seqPort);
shim.setRpc(seq.rpc);
{
  const cmd = execFileSync('ps', ['-o', 'args=', '-p', String(seq.child.pid)], { encoding: 'utf8' });
  assert.ok(!/acceptnonstdtxn/.test(cmd), 'the node runs under its default relay policy');
  results.relay = { acceptnonstdtxn: false, relayfee: (await seq.call('getnetworkinfo')).relayfee };
  log('relay policy: default; relayfee', results.relay.relayfee);
}
await engine.syncFresh();

// A bond, so the delegation lends weight. The extension does not offer
// bonding; the harness bonds through the kit, as the web wallet would.
{
  const pset = await engine.withWollet(async () => engine.getNetwork().txBuilder()
    .addStakeOutput(controller, UNBONDING, BigInt(50 * COIN)).feeRate(2000).finish(engine.getWollet()).toString());
  const { txid } = await engine.broadcastRaw({ psetB64: await engine.signPset(pset) });
  await engine.syncFresh();          // a scan sees it unconfirmed first, as the wallet's own scans do
  await mined([txid], 'bond');
  await engine.syncFresh();
  // A send of the wallet's own, seen unconfirmed by a scan and then mined, reads as confirmed after
  // the next scan: what a join's payment may spend is the wallet's confirmed coins (the kit's height,
  // nothing else).
  const own = engine.spendableCoins().filter((u) => u.outpoint().txid().toString() === txid);
  assert.ok(own.length > 0 && own.every((u) => u.height() != null),
    'the wallet\'s own mined send reads as confirmed after a scan: ' + JSON.stringify(own.map((u) => u.height() ?? null)));
  results.runs.ownSendConfirmed = own.map((u) => u.height());
}

const keyOf = async () => {
  const { secp256k1 } = await import(pathToFileURL(path.join(ROOT, 'vendor/btc.js')).href);
  return [...secp256k1.getPublicKey(secp256k1.utils.randomSecretKey(), true)].map((x) => x.toString(16).padStart(2, '0')).join('');
};
const P = await keyOf(), Q = await keyOf(), R = await keyOf();
const delegationOf = async () => (await seq.call('getdelegationinfo'))[controller] ?? null;
const forgetHints = () => chrome.storage.local.remove('seq.staking.signerHints');
// The one note the wallet keeps: the last record sent and its expiry (nothing that can be sent).
const lastRecord = () => JSON.parse(globalThis.localStorage.getItem(`${SR.LAST_RECORD_KEY}.${controller}`) || 'null');
// A note ended by the chain is kept until its ceiling (a replaced block can undo the ending): the
// newest note still guarding, or null.
const activeNote = () => { const n = lastRecord(); return n && !n.ended ? n : null; };
const endedByRecord = (txid) => { const n = lastRecord(); return !!(n && n.txid === txid && n.ended && n.ended.by === 'record'); };
const stateNow = async () => (await ui('stakingOverview')).staking;
const mempoolNow = () => seq.call('getrawmempool');
const feeOf = async (txid) => (await seq.call('getrawtransaction', [txid, 1])).vout
  .filter((o) => o.scriptPubKey.type === 'fee').reduce((a, o) => a + Math.round(o.value * COIN), 0);
const balanceSeq = async () => { await engine.syncFresh(); return BigInt((await engine.balances()).seq[policyAsset] || '0'); };
/// The extension's context for stake-records.js, with test settings on top.
const ctxWith = (over) => ({ ...staking.stakeCtx(), ...over });
/// A join, a move and a leave as the popup makes them: the review built by the
/// service worker, then confirmed.
// What a review's card shows, as the popup names it on Confirm.
const shownOf = (rv) => (rv.kind === 'join'
  ? { kind: rv.kind, signer: rv.signer, kept: rv.kept, fee: rv.fee, coin: rv.coin }
  : { kind: rv.kind, signer: rv.signer, record: rv.record, fee: rv.fee });
async function joinVia(signer) {
  const rv = await ui('stakeJoinReview', { signer });
  return { review: rv, ...(await ui('stakeRecordConfirm', { id: rv.id, shown: shownOf(rv) })) };
}
async function spendVia(rotateTo) {
  const rv = await ui('stakeSpendReview', { rotateTo });
  return { review: rv, ...(await ui('stakeRecordConfirm', { id: rv.id, shown: shownOf(rv) })) };
}
const setRate = async (r) => { await seq.call('setfeeexchangerates', [{ [policyAsset]: r }]); };
// The shared module's own words for a step that ends (never an explorer's error).
const STEP_WORDS = () => [SR.JOIN_HALF, SR.REFUSED_OTHER, SR.REFUSED_FEE, SR.STEP_WAITS, SR.STEP_CHANGED];
const attempt = async (f) => { try { return { ok: await f() }; } catch (e) { return { err: String(e && e.message || e) }; } };

// ---- overview before ---------------------------------------------------------
{
  const o = await ui('stakingOverview');
  assert.equal(o.supported, true);
  assert.equal(o.delegation, null);
  assert.equal(o.stakerKey, controller);
  assert.equal(o.staking.state, 'none');
}

// ---- the old one-transaction join is refused --------------------------------
if (MODE === 'block-one') {
  const pset = await engine.withWollet(async () => engine.getNetwork().txBuilder()
    .addDelegationOutput(controller, P, 100000n).feeRate(2000).finish(engine.getWollet()).toString());
  const signed = await engine.signPset(pset);
  const hex = await engine.withWollet(async () => engine.getWollet().finalize(new lwk.Pset(signed)).extractTx().toString());
  const r = (await seq.call('testmempoolaccept', [[hex]]))[0];
  assert.equal(r.allowed, false);
  results.refusals.oldJoin = r['reject-reason'];
  log('old one-transaction join refused:', r['reject-reason']);
}

/// The wallet's own payment to its staking key, broadcast and mined: what a
/// join's first step leaves at the key.
async function payKey(atoms, what) {
  const pset = await engine.withWollet(async () => engine.getNetwork().txBuilder()
    .addRecordAuthorization(controller, atoms).feeRate(2000).finish(engine.getWollet()).toString());
  const { txid } = await engine.broadcastRaw({ psetB64: await engine.signPset(pset) });
  // The wallet holds its own payment at once (engine.broadcastRaw applies it).
  const held = await engine.withWollet(async () => engine.getWollet().transactions().some((w) => w.txid().toString() === txid));
  assert.ok(held, `${what}: the wallet holds the payment it sent`);
  await mined([txid], what);
  return { txid, hex: await seq.call('getrawtransaction', [txid, 0]) };
}

let joinBlock;
if (MODE === 'block-one') {
  // ---- the released extension's join: no statement ----------------------------
  // Its recipe (src/staking.js at the release): a payment of RECORD_ATOMS + 520
  // (260 vB at 2000/kvB) to the staking key, then the record with no tip and no
  // expiry.
  let releasedCoin = null;
  if (old) {
    releasedCoin = await payKey(100520n, 'released join: payment to the staking key');
    const tip = await seq.call('getblockcount');
    const built = old.buildDelegationCreateTx({
      mnemonic: MNEMONIC, coinTxHex: releasedCoin.hex, coinVout: undefined, signer: P,
      recordValue: '100000', feeAtoms: '520', locktime: tip,
    }, oldNetwork);
    assert.equal(built.expiryHeight, undefined, 'the released kit signs no statement');
    if (await ruleBinds()) {
      await mempoolRefuses(built.rawHex, /^bad-record-auth$/, 'released join');
      await blockRefuses([built.rawHex], /bad-record-auth/, 'released join');
    } else {
      const id = await seq.call('sendrawtransaction', [built.rawHex]);
      await mined([id], 'released join (no statement, rule not binding)');
      assert.equal(await delegationOf(), P, 'the released join delegates where no statement is required');
      results.txs.releasedJoin = { record: id };
      // Taken back, so the extension's own join below starts from no record.
      const r = await spendVia(null);
      await mined([r.txid], 'leave the released join');
      assert.equal(await delegationOf(), null);
    }
  }

  // ---- a join whose record the network refuses after its payment went ---------
  // Said at once (JOIN_HALF), nothing is kept to send later, and the coin is in the balance: the
  // next join spends it with one transaction. Where the released join left its payment at the
  // staking address, that coin funds this join (its only broadcast is the record).
  const o0 = await ui('stakingOverview');
  assert.equal(o0.staking.state, 'none');
  // A coin at the staking address funds a join only when it holds a full join and its fee
  // (keyCoinFor): the released join's 100,520 does not, so this join pays (and may spend it).
  const fromKey = false;
  shim.failNextPost(2);   // the record, refused as the node refuses
  const half = await attempt(() => joinVia(P));
  assert.equal(half.err, fromKey ? SR.REFUSED_OTHER : SR.JOIN_HALF, 'said at once, in plain words');
  assert.equal(activeNote(), null, 'nothing is kept: the note goes with the refusal');
  const paidNow = await mempoolNow();
  assert.equal(paidNow.length, fromKey ? 0 : 1, 'the payment only: ' + JSON.stringify(paidNow));
  if (paidNow.length) await mined(paidNow, 'the refused join\'s payment');
  assert.equal((await stateNow()).state, 'none', 'not in a pool, nothing waiting');
  results.refusals.recordRefusedAfterPayment = half.err;
  const coinTx = paidNow[0];
  const r = await joinVia(P);
  assert.equal(r.keyCoin, true, 'the next join spends the coin at the staking address');
  assert.equal(r.authorizationTxid, coinTx);
  const create = await measure(r.txid, 'join record');
  assert.deepEqual(create.vin.map((i) => i.txid), [coinTx]);
  assert.equal(lastRecord().txid, r.txid, 'the note names the record sent');
  const blk = await mined([r.txid], 'join (again, from the same coin, one transaction)');
  results.txs.join = { authorization: coinTx, record: r.txid, block: blk.height, fromKeyCoin: true };
  joinBlock = blk.height;
  assert.equal((await stateNow()).state, 'in-pool');
  assert.ok(endedByRecord(r.txid), 'once the record is mined the note is ended by it, and kept');
} else {
  const r = await joinVia(P);
  await measure(r.authorizationTxid, 'join payment');
  const create = await measure(r.txid, 'join record');
  assert.deepEqual(create.vin.map((i) => i.txid), [r.authorizationTxid]);
  const blk = await mined([r.authorizationTxid, r.txid], 'join');
  results.txs.join = { authorization: r.authorizationTxid, record: r.txid, block: blk.height, fee: r.feeAtoms, expiry: r.expiry };
  joinBlock = blk.height;
}
assert.equal(await delegationOf(), P, 'the node counts the delegation to P');
log('getdelegationinfo:', controller, '->', P, 'at', joinBlock);

// ---- the record is found from the staking key's script ----------------------
{
  await forgetHints();             // no hint, and the board lists no pool:
  await engine.syncFresh();             // only the staking key's script can find it
  const o = await ui('stakingOverview');
  assert.ok(o.delegation, 'the overview finds the record');
  assert.equal(o.delegation.signer, P);
  assert.equal(o.delegation.txid, results.txs.join.record);
  assert.equal(o.delegation.confirmed, true);
  assert.equal(typeof o.delegation.atoms, 'string');
  log('overview finds the record', `${o.delegation.txid}:${o.delegation.vout}`, 'with no hint and an empty board');
}

// ---- move ----------------------------------------------------------------------
async function move(to, what, expectSigning) {
  const r = await spendVia(to);
  assert.equal(r.repointed, true);
  assert.equal(r.review.kind, 'move');
  assert.equal(r.signing, expectSigning, `${what} signing`);
  assert.ok(r.expiry > (await seq.call('getblockcount')), `${what}: carries a statement (expiry ${r.expiry})`);
  await measure(r.txid, what);
  const blk = await mined([r.txid], what);
  results.txs[what] = { txid: r.txid, block: blk.height, signing: r.signing, fee: r.feeAtoms, expiry: r.expiry };
  assert.equal(await delegationOf(), to);
  return blk;
}

if (MODE === 'fork') {
  // Below the fork, far enough from it: legacy.
  let tip = await seq.call('getblockcount');
  assert.ok(tip + 1 + 3 < forkHeight, `tip ${tip} is too close to the fork ${forkHeight} for this case`);
  await move(Q, 'move below the fork', 'legacy');
  // Walk up to the margin: the extension refuses to sign across the change.
  while ((await seq.call('getblockcount')) < forkHeight - 3) await produce();
  tip = await seq.call('getblockcount');
  let err = null;
  try { await spendVia(R); } catch (e) { err = e; }
  assert.ok(err && err.message.includes(`block ${forkHeight} changes how the network signs stake records`)
    && err.message.includes(`once block ${forkHeight - 1} is mined`), String(err && err.message));
  assert.equal(await delegationOf(), Q, 'nothing was broadcast');
  assert.deepEqual(await seq.call('getrawmempool'), []);
  results.refusals.acrossFork = `tip ${tip}: ${err.message}`;
  log(`tip ${tip}, fork ${forkHeight}: refused:`, err.message);
  // What the refusal spares the user: the kit's legacy spend for this tip,
  // valid in the next block, is refused once the next block is the fork's.
  const record = (await ui('stakingOverview')).delegation;
  const stale = lwk.buildDelegationSpendTx({
    mnemonic: MNEMONIC, recordTxid: record.txid, recordVout: record.vout, recordValue: record.atoms,
    currentSigner: record.signer, rotateTo: R, feeAtoms: '900', locktime: tip, tipHeight: tip,
    recordsV2Height: forkHeight,
  }, engine.getNetwork());
  assert.equal(stale.signing, 'legacy');
  assert.equal((await seq.call('testmempoolaccept', [[stale.rawHex]]))[0].allowed, true, 'valid in the next block');
  while ((await seq.call('getblockcount')) < forkHeight - 1) await produce();
  const late = (await seq.call('testmempoolaccept', [[stale.rawHex]]))[0];
  assert.equal(late.allowed, false);
  results.refusals.legacyAtFork = late['reject-reason'];
  log(`the same move signed at tip ${tip}, tested at tip ${forkHeight - 1}:`, late['reject-reason']);
  await move(R, 'move at the fork', 'segwitV0');
  results.txs['move at the fork'].forkHeight = forkHeight;
  assert.equal(results.txs['move at the fork'].block, forkHeight);
} else {
  await move(Q, 'move', 'segwitV0');
  // ---- the released extension's move: no statement -------------------------
  if (old) {
    const record = (await ui('stakingOverview')).delegation;
    const tip = await seq.call('getblockcount');
    const released = old.buildDelegationSpendTx({
      mnemonic: MNEMONIC, recordTxid: record.txid, recordVout: record.vout, recordValue: record.atoms,
      currentSigner: record.signer, rotateTo: R, feeAtoms: '600', locktime: tip, tipHeight: tip,
    }, oldNetwork);
    if (await ruleBinds()) {
      await mempoolRefuses(released.rawHex, /^bad-record-auth$/, 'released move');
      // This extension's move of the same record, valid in that same block.
      const mine = await staking.buildSpend(record, R);
      await blockRefuses([released.rawHex], /bad-record-auth/, 'released move');
      await blockAccepts([mine.rawHex], 'this extension\'s move of the same record');
    } else {
      const t = (await seq.call('testmempoolaccept', [[released.rawHex]]))[0];
      assert.equal(t.allowed, true, 'the released move is valid where no statement is required: ' + t['reject-reason']);
      await blockAccepts([released.rawHex], 'released move (rule not binding)');
      results.txs.releasedMove = 'valid in the mempool and in a block';
    }
  }
}

// ---- a spend without a chain tip is refused -----------------------------------
{
  shim.failTipHeight(true);
  let err = null;
  try { await spendVia(null); } catch (e) { err = e; }
  shim.failTipHeight(false);
  // The reading of where the wallet stands needs the tip: could not read, so nothing is offered.
  const { STAKE_WORDS } = await import(pathToFileURL(path.join(ROOT, 'vendor/stake-words.js')).href);
  assert.ok(err && err.message === STAKE_WORDS.couldNotRead, String(err && err.message));
  assert.deepEqual(await seq.call('getrawmempool'), []);
  results.refusals.noTip = err.message;
  log('no chain tip: refused:', err.message);
}

// ---- leave -----------------------------------------------------------------------
async function leave(what) {
  const before = await balanceSeq();
  const held = BigInt((await ui('stakingOverview')).delegation.atoms);
  const r = await spendVia(null);
  assert.equal(r.repointed, false);
  assert.equal(r.review.kind, 'leave');
  assert.equal(r.review.back, (held - BigInt(r.feeAtoms)).toString(), 'the review shows what comes back');
  assert.equal(r.signing, 'segwitV0');
  await measure(r.txid, what);
  const blk = await mined([r.txid], what);
  results.txs[what] = { txid: r.txid, block: blk.height, signing: r.signing, fee: r.feeAtoms };
  assert.equal(await delegationOf(), null, 'no delegation after leaving');
  const back = (await balanceSeq()) - before;
  results.txs[what].returnedAtoms = back.toString();
  assert.equal(back, held - BigInt(r.feeAtoms), 'the record comes back less the spend fee');
  assert.equal((await ui('stakingOverview')).delegation, null);
}
await leave('leave');

if (MODE === 'block-one') {
  // ---- a plain join: both transactions in one block ---------------------------
  {
    const r = await joinVia(P);
    assert.equal(r.keyCoin, false);
    await measure(r.authorizationTxid, 'join payment');
    await measure(r.txid, 'join record, paid in the same block');
    await mined([r.authorizationTxid, r.txid], 'join');
    assert.equal(await delegationOf(), P);
    await ui('stakingOverview');
    results.txs.plainJoin = { authorization: r.authorizationTxid, record: r.txid, fee: r.feeAtoms, vsize: r.vsize, expiry: r.expiry };
    await leave('leave 2');
  }

  // ---- a record left past its expiry: dropped where the rule binds, joined again from its coin ----
  // The payment is mined and the record kept out of blocks (prioritised down, as a record no
  // producer takes). Where nodes drop records at expiry, it is gone once the chain passes it: the
  // wallet reads "none", says once that the step did not go through, and the next join spends the
  // same coin with one transaction. Where the rule is not active nothing drops it: it reads as
  // waiting with no time promised, and is mined once producers take it.
  {
    const short = ctxWith({ statementBlocks: 3 });
    const p = await SR.prepareJoin(short, Q);
    assert.equal(p.keyCoin, false, 'a join that pays');
    await SR.sendJoin({ ...short, broadcast: async (h) => (h === p.authHex ? await engine.broadcastOwnHex(h) : await engine.broadcastRaw({ hex: h })).txid }, p);
    await seq.call('prioritisetransaction', [p.createTxid, 0, -100_000_000]);
    const b = await produce();
    assert.ok(b.txids.includes(p.authTxid) && !b.txids.includes(p.createTxid), 'the payment is mined, the record waits');
    const w = await stateNow();
    assert.equal(w.state, 'waiting'); assert.equal(w.waiting.txid, p.createTxid);
    assert.equal(w.waiting.expiry, p.expiry, 'the expiry read from the record itself');
    const binds = await ruleBinds();
    assert.equal(w.waiting.droppedIn, binds ? p.expiry - b.height : null, 'a drop time only where it is true');
    const offered = (await ui('stakingOverview')).staking;
    assert.ok(offered.state === 'waiting', 'no pool step while it waits');
    // Its value is counted beside the balance while it waits (its coin left the balance when the
    // record spent it), and nothing else is added: coins at the staking address are in the balance.
    const sumW = await staking.stakedSum({ maxAgeMs: 0 });
    assert.equal(sumW.waiting, String(p.recordAtoms), 'the waiting record is counted');
    // A record waiting for the network is never sped up or replaced by the wallet.
    await engine.syncFresh();
    const sped = await attempt(() => engine.speedUp({ chain: 'seq', txid: p.createTxid }));
    assert.equal(sped.err, engine.RECORD_NOT_SPED, 'not sped up: ' + sped.err);
    assert.ok(!(await engine.autoSpeedUp()).some((d) => d.txid === p.createTxid), 'nor by default mode');
    results.runs.recordNotSped = sped.err;
    for (let n = 0; n <= 6 && (await mempoolNow()).includes(p.createTxid) && (await seq.call('getblockcount')) <= p.expiry + 1; n++) await produce();
    const coinVout = (await seq.call('getrawtransaction', [p.authTxid, 1])).vout.findIndex((o) => o.scriptPubKey.hex === staking.stakerScript(controller));
    if (binds) {
      assert.ok(!(await mempoolNow()).includes(p.createTxid), 'the network dropped the record at its expiry');
      // The note guards while the tip is below the last block the record could be mined in (its expiry).
      while ((await seq.call('getblockcount')) < p.expiry) {
        assert.equal((await stateNow()).state, 'waiting', 'still waiting below its expiry');
        await produce();
      }
      await mempoolRefuses(p.createHex, /^bad-record-auth-expired$/, 'a record past its expiry, sent again');
      const after = await stateNow();
      assert.equal(after.state, 'none');
      assert.deepEqual(after.notices.map((n) => n.kind), ['dropped'], 'said once that the step did not go through');
      assert.deepEqual((await stateNow()).notices, [], 'and only once');
      // Its note is deleted (the rule ended it for good); an earlier one ended by the chain may stay.
      assert.equal(activeNote(), null);
      assert.ok(!SR.keptNoteTxids(ctxWith({})).includes(p.createTxid), 'the dropped record\'s note is gone');
      assert.equal((await staking.stakedSum({ maxAgeMs: 0 })).waiting, '0', 'nothing waiting is counted once it is dropped');
      const again = await joinVia(Q);
      assert.equal(again.keyCoin, true, 'the same coin, one transaction');
      const t = await measure(again.txid, 'join record, from the dropped join\'s coin');
      assert.deepEqual(t.vin.map((i) => [i.txid, i.vout]), [[p.authTxid, coinVout]]);
      await mined([again.txid], 'join again from the same coin');
      results.runs.droppedAtExpiry = { payment: p.authTxid, record: p.createTxid, expiry: p.expiry, again: again.txid };
    } else {
      const still = await stateNow();
      assert.equal(still.state, 'waiting', 'nothing drops it where the rule is not active');
      assert.equal(still.waiting.droppedIn, null, 'and no time is promised');
      await seq.call('prioritisetransaction', [p.createTxid, 0, 100_000_000]);
      await mined([p.createTxid], 'the waiting record, mined once producers take it');
      results.runs.notDropped = { record: p.createTxid, expiry: p.expiry, minedAt: await seq.call('getblockcount') };
    }
    assert.equal(await delegationOf(), Q);
    assert.equal((await stateNow()).state, 'in-pool');
    // A leave waiting for the network may be sped up (a child of the coin it returns).
    {
      const lv = await spendVia(null);
      await engine.syncFresh();
      const kinds = engine.stakeTxKinds();
      assert.equal(kinds.get(lv.txid), 'leave');
      const sped = await attempt(() => engine.speedUp({ chain: 'seq', txid: lv.txid }));
      assert.ok(sped.ok && sped.ok.child, 'a waiting leave is sped up: ' + (sped.err || ''));
      await mined([lv.txid, sped.ok.child], 'a leave, sped up');
      assert.equal(await delegationOf(), null);
      results.runs.leaveSpedUp = { leave: lv.txid, child: sped.ok.child };
    }
  }

  // ---- the worker stopped between the payment and the record ----------------------
  // The payment reaches the network, the record never does. Nothing was kept to send it: a
  // restarted worker reads "waiting" from the note alone until the record's expiry (no second
  // payment is invited), then says once that it did not go through; the coin is in the balance,
  // and the next join spends it with one transaction.
  {
    shim.failNextPost(2, 'transient');
    const r = await attempt(() => joinVia(R));
    assert.ok(r.err && !STEP_WORDS().includes(r.err), 'the explorer did not answer: ' + r.err);
    const note = lastRecord();
    const mp = await mempoolNow();
    assert.equal(mp.length, 1, 'the payment only');
    await mined(mp, 'the payment, before the worker stopped');
    const w2 = await import(pathToFileURL(path.join(ROOT, 'src/staking.js')).href + '?worker=2');
    w2.setStatementRuleHeight(KNOWS_AUTH ? AUTH_HEIGHT : null);
    const seen = await w2.stakingStateNow();
    assert.equal(seen.state, 'waiting', 'read as waiting from the note: no pool step');
    assert.ok(seen.waiting.unseen && seen.waiting.txid === note.txid);
    const tip0 = await seq.call('getblockcount');
    assert.equal(seen.waiting.droppedIn, (await ruleBinds()) ? note.expiry - tip0 : null);
    while ((await seq.call('getblockcount')) <= note.expiry) await produce();
    if (await ruleBinds()) {
      // The balance, the question and the due steps read the state first: none takes the notice.
      const past = await w2.stakingStateNow();
      assert.equal(past.state, 'none'); assert.deepEqual(past.notices, [], 'a reader other than the card takes nothing');
      await staking.stakedSum({ maxAgeMs: 0 }); await staking.idleQuestion().catch(() => null); await staking.withdrawDue().catch(() => []);
      // Its record never reached the network: "did not go through", not "dropped", said by the card, once.
      assert.deepEqual((await stateNow()).notices.map((n) => n.kind), ['failed'], 'the card says it, whatever read first');
      assert.deepEqual((await stateNow()).notices, [], 'once');
    } else {
      // Before the rule binds a record does not expire, and its broadcast was attempted: whether it
      // was sent is not known. The card says so, with the date pool steps wait until, and the way
      // out: all of the wallet's tSEQ to its own address spends the join's coin, and once that is in
      // a block the join can no longer go through, said once.
      const past = await stateNow();
      assert.ok(past.state === 'waiting' && past.waiting.unsure && past.waiting.txid === note.txid,
        'past its expiry, tried and never seen: waiting, unsure: ' + JSON.stringify(past.waiting));
      assert.equal(past.waiting.until, note.at + SR.RECORD_MAX_EXPIRY_BLOCKS, 'until the kit\'s ceiling');
      const coin = mp[0];
      // The way out: all of the wallet's tSEQ to its own address, through the mode's Send review.
      const home = await ui('sendAllHome', {});
      let out;
      if (home.mode === 'user') { await ui('default.confirmSend', { id: home.plan.id }); out = (await mempoolNow())[0]; }
      else out = (await ui('confirmSend', { id: home.prep.id, kind: home.prep.kind })).txid;
      const t = await seq.call('getrawtransaction', [out, 1]);
      assert.ok(t.vin.some((v) => v.txid === coin), 'the drain spends the join\'s coin');
      assert.equal(payingOutputs(t.vout).length, 1, 'one output, no change');
      assert.equal((await stateNow()).state, 'waiting', 'still waiting while that payment is not in a block');
      await mined([out], 'all tSEQ to its own address, spending the join\'s coin');
      await engine.syncFresh();
      const ended = await stateNow();
      assert.equal(ended.state, 'none');
      assert.deepEqual(ended.notices.map((n) => n.kind), ['failed'], 'did not go through, said once');
      assert.deepEqual((await stateNow()).notices, [], 'once');
      results.runs.unsureWayOut = { payment: coin, note: note.txid, expiry: note.expiry, until: past.waiting.until, max: out, inputs: t.vin.length };
    }
    const coin = mp[0];
    const again = await joinVia(R);
    if (await ruleBinds()) { assert.equal(again.keyCoin, true); assert.equal(again.authorizationTxid, coin); }
    await mined([again.txid], 'join again');
    assert.equal(await delegationOf(), R);
    results.runs.workerStopped = { payment: coin, note: note.txid, expiry: note.expiry, again: again.txid };
    await leave('leave 4');
  }

  // ---- before the rule binds: the explorer loses a waiting record ----------------------------
  // A record of this wallet waits (no producer takes it here). The explorer then loses it: no status,
  // no history, and its coin reads unspent. One such reading is not a fact of the chain: the wallet
  // keeps "waiting", offers no join beside it, and once the record is mined the note ends.
  if (!(await ruleBinds())) {
    await engine.syncFresh();
    const rv = await staking.prepareJoinReview(Q);
    const r = await staking.confirmRecordReview(rv.id, shownOf(rv));
    await seq.call('prioritisetransaction', [r.txid, 0, -100_000_000]);
    await mined(r.keyCoin ? [] : [r.authorizationTxid], 'the payment; the record waits');
    shim.hideTx(r.txid);
    const os = await (await fetch(`${config.ESPLORA}/tx/${lastRecord().spends.txid}/outspend/${lastRecord().spends.vout}`)).json();
    assert.equal(os.spent, false, 'the explorer answers that its coin is unspent');
    const st = await stateNow();
    assert.equal(st.state, 'waiting', 'still waiting on one answer that its coin is unspent');
    const j = await attempt(() => ui('stakeJoinReview', { signer: P }));
    assert.equal(j.err, SR.STEP_WAITS, 'no join beside it');
    shim.hideTx(r.txid, false);
    await seq.call('prioritisetransaction', [r.txid, 0, 100_000_000]);
    await mined([r.txid], 'the waiting record, mined');
    assert.equal((await stateNow()).state, 'in-pool');
    assert.ok(endedByRecord(r.txid), 'the note ended on the record mined');
    results.runs.oneUnspentAnswer = { record: r.txid, kept: st.state, join: j.err };
    await leave('leave after the lost record');
  }

  // ---- before the rule binds: two devices join, and the explorer loses this one's record --------
  // The other device's record is mined and this wallet's waits; the explorer then loses it while the
  // node still holds it. The card keeps "in a pool, a join waiting" and refuses a leave; once the
  // other membership is left, this wallet's record is mined and its note ends.
  if (!(await ruleBinds())) {
    const memStore = () => { const m = new Map(); return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) }; };
    await engine.syncFresh();
    const rv = await staking.prepareJoinReview(P);
    const mine = await staking.confirmRecordReview(rv.id, shownOf(rv));
    await seq.call('prioritisetransaction', [mine.txid, 0, -100_000_000]);
    // The other device: its own store, its own coin at the staking address, a record sent at once.
    const pset = await engine.withWollet(async () => engine.getNetwork().txBuilder()
      .addRecordAuthorization(controller, 150_000n).feeRate(2000).finish(engine.getWollet()).toString());
    const paid = (await engine.broadcastRaw({ psetB64: await engine.signPset(pset) })).txid;
    await mined(mine.keyCoin ? [paid] : [paid, mine.authorizationTxid], 'the other device\'s coin');
    const vout = (await seq.call('getrawtransaction', [paid, 1])).vout.findIndex((o) => o.scriptPubKey.hex === staking.stakerScript(controller));
    const B = ctxWith({ store: memStore(), hints: () => [[P, Q], []] });
    const other = await SR.prepareJoin(B, Q, { keyCoin: { txid: paid, vout, atoms: 150_000n, confirmed: true } });
    await engine.broadcastRaw({ hex: other.createHex });
    const blk = await produce();
    assert.ok(blk.txids.includes(other.createTxid) && !blk.txids.includes(mine.txid), 'the other device\'s record is mined; this one waits');
    shim.hideTx(mine.txid);
    const st = await stateNow();
    assert.ok(st.state === 'in-pool' && st.record.signer === Q && st.waiting && st.waiting.txid === mine.txid,
      'the card keeps "in a pool, a join waiting": ' + JSON.stringify({ state: st.state, waiting: st.waiting && st.waiting.txid }));
    const lv = await attempt(() => ui('stakeSpendReview', { rotateTo: null }));
    assert.equal(lv.err, SR.STEP_WAITS, 'and a leave is refused');
    // The other device leaves; this wallet's record is then mined, and its note ends.
    shim.hideTx(mine.txid, false);
    await seq.call('prioritisetransaction', [mine.txid, 0, 100_000_000]);
    const d = await SR.findDelegation(B, {});
    const left = await SR.buildLeave(B, d, engine.currentAddress(false).address);
    await engine.broadcastRaw({ hex: left.rawHex });
    for (let k = 0; k < 4 && (await delegationOf()) !== P; k++) await produce();
    assert.equal(await delegationOf(), P, 'once the other membership is left, this wallet\'s record is mined');
    const after = await stateNow();
    assert.ok(after.state === 'in-pool' && after.record.signer === P && !after.waiting && endedByRecord(mine.txid), 'the note ended on the record mined');
    results.runs.explorerLostRecord = { mine: mine.txid, other: other.createTxid, card: 'in a pool, a join waiting', leave: lv.err };
    await leave('leave after the two devices');
  }

  // ---- a note an earlier build wrote (no `spends`) ------------------------------------------
  // Where nodes drop records at expiry it ends there; where they do not yet, it holds the wallet in
  // "waiting" (no second payment is invited) until a reading or the kit's ceiling ends it.
  {
    const tip = await seq.call('getblockcount');
    const fake = 'ab'.repeat(32);
    const key = `${SR.LAST_RECORD_KEY}.${controller}`;
    globalThis.localStorage.setItem(key, JSON.stringify({ txid: fake, expiry: tip + 2, at: tip, kind: 'join', signer: P, sent: true }));
    while ((await seq.call('getblockcount')) <= tip + 3) await produce();
    const st = await stateNow();
    if (await ruleBinds()) {
      assert.equal(st.state, 'none', 'past its expiry where the rule binds: ended');
      assert.deepEqual(st.notices.map((n) => n.kind), ['dropped']);
    } else {
      assert.equal(st.state, 'waiting', 'before the rule binds: still guarded, no new join offered');
      assert.ok(st.waiting && st.waiting.unseen && st.waiting.txid === fake);
      assert.ok(st.waiting.unsure && st.waiting.noCoin === true, 'its record unreadable: no coin, so no way out');
      globalThis.localStorage.removeItem(key);
    }
    results.runs.oldNote = st.state;
  }

  // ---- two wallets of one phrase join at once ----------------------------------------
  // Each with its own store, each from its own coin at the staking address, both passing their
  // reading before either record is sent. One record is mined; the other waits, and both read
  // "in a pool, a join of this key also waiting" with no pool step offered. Where the rule binds it
  // is dropped at its own expiry and its coin is free again; where it does not, it is mined once the
  // winner leaves.
  {
    const memStore = () => { const m = new Map(); return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) }; };
    // Both coins in one payment: coins at the staking address are ordinary coins now, so a second
    // payment could spend the first.
    const pset = await engine.withWollet(async () => engine.getNetwork().txBuilder()
      .addRecordAuthorization(controller, 150_000n).addRecordAuthorization(controller, 150_000n)
      .feeRate(2000).finish(engine.getWollet()).toString());
    const { txid: two } = await engine.broadcastRaw({ psetB64: await engine.signPset(pset) });
    await mined([two], 'two coins at the staking address, one for each wallet');
    const outs = (await seq.call('getrawtransaction', [two, 1])).vout.map((o, n) => [o, n]).filter(([o]) => o.scriptPubKey.hex === staking.stakerScript(controller));
    assert.equal(outs.length, 2);
    const a = { txid: two, vout: outs[0][1], atoms: 150_000n, confirmed: true };
    const bC = { txid: two, vout: outs[1][1], atoms: 150_000n, confirmed: true };
    const ruleH = KNOWS_AUTH ? AUTH_HEIGHT : null;
    const A = ctxWith({ statementBlocks: 5, store: memStore(), statementRuleHeight: ruleH, hints: () => [[P, Q], []] });
    const B = ctxWith({ statementBlocks: 5, store: memStore(), statementRuleHeight: ruleH, hints: () => [[P, Q], []] });
    const ja = await SR.prepareJoin(A, P, { keyCoin: a });
    const jb = await SR.prepareJoin(B, Q, { keyCoin: bC });
    let release; const paused = new Promise((ok) => { release = ok; });
    const aSent = SR.sendJoin({ ...A, broadcast: async (h) => { await paused; return A.broadcast(h); } }, ja).then(() => null, (e) => e);
    await new Promise((ok) => setTimeout(ok, 300));
    await SR.sendJoin(B, jb);
    release();
    const aErr = await aSent;
    log('two wallets at once: the first wallet\'s record', aErr ? 'refused: ' + aErr.message : 'accepted by the mempool too');
    const blk = await produce();
    const won = blk.txids.includes(ja.createTxid) ? 'a' : blk.txids.includes(jb.createTxid) ? 'b' : null;
    assert.ok(won && !(blk.txids.includes(ja.createTxid) && blk.txids.includes(jb.createTxid)), 'one record mined');
    const [winJ, loseJ, winC, loseC] = won === 'a' ? [ja, jb, A, B] : [jb, ja, B, A];
    assert.equal(await delegationOf(), winJ.signer);
    if (!aErr) {
      for (const X of [winC, loseC]) {
        const st = await SR.stakingState(X);
        assert.ok(st.state === 'in-pool' && st.record.txid === winJ.createTxid && st.waiting && st.waiting.txid === loseJ.createTxid,
          'in a pool, and a join of this key also waiting');
      }
      if (await ruleBinds()) {
        for (let n = 0; (await mempoolNow()).includes(loseJ.createTxid); n++) { assert.ok(n < 10, 'dropped at its expiry'); await produce(); }
        // The wallet that sent it guards through the last block it could be mined in (its expiry).
        while ((await seq.call('getblockcount')) <= loseJ.expiry) await produce();
        const ls = await SR.stakingState(loseC);
        assert.ok(ls.state === 'in-pool' && !ls.waiting, 'the other then reads: in a pool, nothing waiting');
        await engine.syncFresh();
        const free = await staking.stakeCtx().keyCoins();
        const lc = loseJ === ja ? a : bC;
        assert.ok(free.some((c) => c.txid === lc.txid && c.vout === lc.vout), 'its coin is free at the staking address again');
      } else {
        const d = await SR.findDelegation(winC, {});
        const lv = await SR.buildLeave(winC, d, engine.currentAddress(false).address);
        await engine.broadcastRaw({ hex: lv.rawHex });
        const b2 = await produce();
        if (!b2.txids.includes(loseJ.createTxid)) await produce();
        assert.equal(await delegationOf(), loseJ.signer, 'without the rule it is mined once the winner leaves');
      }
    }
    results.runs.twoWallets = { firstWallet: aErr ? aErr.message : 'accepted', won, winner: winJ.createTxid, other: loseJ.createTxid };
    await ui('stakingOverview');
    if (await delegationOf()) await leave('leave after the two wallets');
    await engine.syncFresh();
  }

  // ---- the relay floor rate, under the node's default policy -----------------------
  {
    const floor = Math.round(results.relay.relayfee * COIN * 1000) / 1000;   // atoms per 1000 vB
    const at = ctxWith({ feeRate: floor });
    // The old constants at that rate: 260 vB for a join, 300 for a move.
    const oldFee = (vb) => BigInt(Math.ceil(vb * floor / 1000));
    const coin = await payKey(100000n + oldFee(260), 'floor: payment at the old join constant');
    const tip = await seq.call('getblockcount');
    const short = lwk.buildDelegationCreateTx({
      mnemonic: MNEMONIC, coinTxHex: coin.hex, signer: P, recordValue: '100000', feeAtoms: oldFee(260).toString(),
      locktime: tip, tipHeight: tip, expiryHeight: tip + 144,
    }, engine.getNetwork());
    await mempoolRefuses(short.rawHex, /min relay fee not met/, 'join at the old 260 vB constant, floor rate');
    // The same coin, joined at the measured size.
    await engine.syncFresh();
    // That coin holds less than a full join, so the join pays its own (keyCoinFor), at the floor rate.
    const keyCoin = await SR.keyCoinFor(at);
    const p = await SR.prepareJoin(at, P, { keyCoin });
    await SR.sendJoin(at, p);
    await measure(p.createTxid, 'join record at the floor rate');
    await mined(p.keyCoin ? [p.createTxid] : [p.authTxid, p.createTxid], 'join at the floor rate');
    assert.equal(await delegationOf(), P);
    results.txs.floorJoin = { fee: p.createFee.toString(), vsize: p.createVsize, rate: floor };
    await ui('stakingOverview');
    const record = (await ui('stakingOverview')).delegation;
    const deleg = { ...record, atoms: BigInt(record.atoms) };
    const tip2 = await seq.call('getblockcount');
    const oldMove = lwk.buildDelegationSpendTx({
      mnemonic: MNEMONIC, recordTxid: record.txid, recordVout: record.vout, recordValue: record.atoms,
      currentSigner: record.signer, rotateTo: Q, feeAtoms: oldFee(300).toString(), locktime: tip2, tipHeight: tip2,
      expiryHeight: tip2 + 144,
    }, engine.getNetwork());
    await mempoolRefuses(oldMove.rawHex, /min relay fee not met/, 'move at the old 300 vB constant, floor rate');
    const mv = await SR.buildMove(at, deleg, Q);
    const id = (await engine.broadcastRaw({ hex: mv.rawHex })).txid;
    await measure(id, 'move at the floor rate');
    await mined([id], 'move at the floor rate');
    assert.equal(await delegationOf(), Q);
    results.txs.floorMove = { fee: mv.feeAtoms.toString(), vsize: mv.vsize, rate: floor };
    await leave('leave 5');
  }
}

if (MODE === 'block-one') {
  // ---- fees at tSEQ's rate on the node, 4 and 12 times lower and at 4,000,000 ----
  results.rates = {};
  for (const rate of [25_000_000, 8_333_334, 4_000_000]) {
    await setRate(rate);
    const r = { policyFeeRate: Math.ceil(2000 * 1e8 / rate) };
    const j = await joinVia(P);
    await mined(j.keyCoin ? [j.txid] : [j.authorizationTxid, j.txid], `join at tSEQ rate ${rate}`);
    await ui('stakingOverview');
    const mv = await spendVia(Q);
    await mined([mv.txid], `move at tSEQ rate ${rate}`);
    const lv = await spendVia(null);
    await mined([lv.txid], `leave at tSEQ rate ${rate}`);
    assert.equal(await delegationOf(), null);
    for (const [k, id] of [['join', j.txid], ['move', mv.txid], ['leave', lv.txid]]) {
      const t = await seq.call('getrawtransaction', [id, 1]);
      const fee = t.vout.filter((o) => o.scriptPubKey.type === 'fee').reduce((a, o) => a + Math.round(o.value * COIN), 0);
      r[k] = { vsize: t.vsize, fee, valueRfa: Math.floor(fee * rate / 1e8) };
      assert.ok(fee >= Math.ceil(t.vsize * r.policyFeeRate / 1000), `${k} at ${rate}: pays the rate in force`);
    }
    results.rates[rate] = r;
    log(`tSEQ rate ${rate}: join, move and leave mined under default relay policy`, JSON.stringify(r));
  }
  await setRate(100_000_000);

  // ---- a moved membership, no hint, its pool off the board: shown and left ----
  {
    const j = await joinVia(P);
    await mined(j.keyCoin ? [j.txid] : [j.authorizationTxid, j.txid], 'moved membership: join');
    await ui('stakingOverview');
    const mv = await spendVia(R);
    await mined([mv.txid], 'moved membership: move to a pool off the board');
    await forgetHints();                                  // a restore, or a move made in another wallet
    assert.equal(pools.pools.length, 0, 'R is not on the board');
    const o = await ui('stakingOverview');
    assert.ok(o.delegation && o.delegation.signer === R && o.delegation.confirmed, 'the overview finds the moved membership: ' + JSON.stringify(o.delegation));
    const staked = await staking.stakedSum({ maxAgeMs: 0 });
    assert.ok(BigInt(staked.delegation) > 0n, 'the balance counts it');
    const lv = await spendVia(null);
    assert.equal(lv.review.from, R);
    await mined([lv.txid], 'moved membership: leave it');
    assert.equal(await delegationOf(), null);
    results.moved = { found: R.slice(0, 8), staked: staked.delegation, left: lv.txid };
  }

  // ---- each through the worker, the node's answer as evidence ----
  const OTHER = 'legal winner thank year wave sausage worth useful legal winner thank yellow';
  // A coin at the staking address that is not confirmed (it may be anyone's payment, replaced at
  // will) never funds a join: the join pays.
  {
    const pset = await engine.withWollet(async () => engine.getNetwork().txBuilder()
      .addRecordAuthorization(controller, 150_000n).feeRate(2000).finish(engine.getWollet()).toString());
    const { txid } = await engine.broadcastRaw({ psetB64: await engine.signPset(pset) });
    await engine.syncFresh();
    // The payment spent the wallet's confirmed tSEQ too, so the join either says its coins are still
    // arriving, or pays from confirmed ones; never from the unconfirmed coin at the staking address.
    const r0 = await attempt(() => ui('stakeJoinReview', { signer: P }));
    const rv = r0.ok || { fromKey: null };
    assert.ok(r0.err === SW.joinCoinsArriving || rv.fromKey === false, 'the unconfirmed coin is not used: ' + (r0.err || ''));
    if (r0.ok) await ui('stakeRecordDrop', { id: rv.id }).catch(() => {});
    await mined([txid], 'the coin, confirmed');
    await engine.syncFresh();
    const rv2 = await ui('stakeJoinReview', { signer: P });
    assert.equal(rv2.fromKey, true, 'once confirmed it funds the join');
    await ui('stakeRecordDrop', { id: rv2.id }).catch(() => {});
    results.runs.unconfirmedKeyCoin = { unconfirmed: r0.err || rv.fromKey, confirmed: rv2.fromKey };
  }
  // A join's payment spends only confirmed, explicit coins of the Sequence token: neither a stranger's
  // unconfirmed payment to the staking address nor the wallet's own unconfirmed one. With only
  // unconfirmed tSEQ the join says the coins are still arriving, and is possible once they are mined.
  {
    const STRANGER = 'legal winner thank year wave sausage worth useful legal winner thank yellow';
    await engine.openFromPhrase(STRANGER);
    const strangerAddr = engine.currentAddress(false).address;
    await engine.openFromPhrase(MNEMONIC); await engine.syncFresh();
    const give = await engine.withWollet(async () => engine.getNetwork().txBuilder()
      .addExplicitRecipient(new lwk.Address(strangerAddr), 2n * BigInt(COIN), new lwk.AssetId(policyAsset)).feeRate(2000).finish(engine.getWollet()).toString());
    const gave = (await engine.broadcastRaw({ psetB64: await engine.signPset(give) })).txid;
    await mined([gave], 'a stranger funded');
    await engine.openFromPhrase(MNEMONIC); await engine.syncFresh();
    // Everything the wallet holds moved into one unconfirmed payment of its own.
    const all = await engine.withWollet(async () => engine.getNetwork().txBuilder()
      .drainLbtcWallet().drainLbtcTo(new lwk.Address(engine.currentAddress(false).address)).feeRate(2000).finish(engine.getWollet()).toString());
    const ownPay = (await engine.broadcastRaw({ psetB64: await engine.signPset(all) })).txid;
    await engine.openFromPhrase(STRANGER); await engine.syncFresh();
    const pay = await engine.withWollet(async () => engine.getNetwork().txBuilder()
      .addRecordAuthorization(controller, 150_000n).feeRate(2000).finish(engine.getWollet()).toString());
    const strangerPay = (await engine.broadcastRaw({ psetB64: await engine.signPset(pay) })).txid;
    await engine.openFromPhrase(MNEMONIC); await engine.syncFresh();
    const spendable = engine.spendableCoins().map((u) => u.outpoint().txid().toString());
    assert.ok(spendable.includes(ownPay) && spendable.includes(strangerPay), 'both are in the wallet\'s balance: ' + JSON.stringify(spendable));
    const allowed = (await staking.__test__.paymentChoices()).map((o) => o.split(':')[0]);
    assert.ok(!allowed.includes(strangerPay), 'the stranger\'s unconfirmed payment is never spent by a join');
    assert.ok(!allowed.includes(ownPay), 'nor the wallet\'s own unconfirmed one');
    const early = await attempt(() => ui('stakeJoinReview', { signer: P }));
    assert.equal(early.err, SW.joinCoinsArriving, 'said in true words: the coins are not in a block yet');
    await mined([strangerPay, ownPay], 'both payments');
    await engine.syncFresh();
    const rv = await ui('stakeJoinReview', { signer: P });
    assert.ok(rv.id, 'once they are in a block, the join can be reviewed');
    await ui('stakeRecordDrop', { id: rv.id }).catch(() => {});
    results.runs.paymentCoins = { stranger: 'left out', ownUnconfirmed: 'left out', arriving: early.err };
  }
  // The wallet switched between a review and its confirm.
  {
    const rv = await ui('stakeJoinReview', { signer: P });
    await engine.openFromPhrase(OTHER);
    const r = await attempt(() => ui('stakeRecordConfirm', { id: rv.id, shown: shownOf(rv) }));
    await engine.openFromPhrase(MNEMONIC); await engine.syncFresh();
    assert.equal(r.err, staking.REVIEW_MISMATCH); assert.deepEqual(await mempoolNow(), []);
    results.runs.walletSwitched = r.err;
  }
  // A review confirmed after its ten minutes.
  {
    const rv = await ui('stakeJoinReview', { signer: P });
    const real = Date.now; Date.now = () => real() + staking.REVIEW_MS + 60_000;
    const r = await attempt(() => ui('stakeRecordConfirm', { id: rv.id, shown: shownOf(rv) }));
    Date.now = real;
    assert.equal(r.err, staking.REVIEW_GONE); assert.deepEqual(await mempoolNow(), []);
    results.runs.expired = r.err;
  }
  // One confirm sent twice, and the same confirm replayed at a restarted worker.
  {
    const rv = await ui('stakeJoinReview', { signer: P });
    const first = await ui('stakeRecordConfirm', { id: rv.id, shown: shownOf(rv) });
    const twice = await attempt(() => ui('stakeRecordConfirm', { id: rv.id, shown: shownOf(rv) }));
    const restarted = await import(pathToFileURL(path.join(ROOT, 'src/staking.js')).href + '?worker=3');
    const replay = await attempt(() => restarted.confirmRecordReview(rv.id, shownOf(rv)));
    const mp = await mempoolNow();
    assert.equal(twice.err, staking.REVIEW_GONE); assert.equal(replay.err, staking.REVIEW_GONE);
    assert.equal(mp.length, first.keyCoin ? 1 : 2, 'one join sent: ' + JSON.stringify(mp));
    await mined(mp, 'the join confirmed once');
    assert.equal(await delegationOf(), P);
    await ui('stakingOverview');
    results.runs.twice = { second: twice.err, replayAfterRestart: replay.err, sent: mp.length };
  }
  // The rate moved between review and confirm: up (the shown fee still pays: sent as shown),
  // then down far enough that the shown fee is under the network's minimum (nothing sent; the
  // review again with today's figures, which is then sent).
  {
    const up = await ui('stakeSpendReview', { rotateTo: Q });
    await setRate(400_000_000);
    const r = await ui('stakeRecordConfirm', { id: up.id, shown: shownOf(up) });
    const t = await seq.call('getrawtransaction', [r.txid, 1]);
    const paid = t.vout.filter((o) => o.scriptPubKey.type === 'fee').reduce((a, o) => a + Math.round(o.value * COIN), 0);
    assert.equal(String(paid), up.fee, 'a move pays exactly the fee shown');
    await mined([r.txid], 'move after the rate went up');
    await setRate(100_000_000);
    const down = await ui('stakeSpendReview', { rotateTo: P });
    await setRate(2_500_000);
    const changed = await attempt(() => ui('stakeRecordConfirm', { id: down.id, shown: shownOf(down) }));
    assert.equal(changed.err, SR.STEP_CHANGED); assert.deepEqual(await mempoolNow(), []);
    const again = await ui('stakeSpendReview', { rotateTo: P });
    assert.ok(BigInt(again.fee) > BigInt(down.fee), `today's figures: ${again.fee} > ${down.fee}`);
    const r2 = await ui('stakeRecordConfirm', { id: again.id, shown: shownOf(again) });
    await mined([r2.txid], 'move at the new rate, reviewed again');
    assert.equal(await delegationOf(), P);
    await setRate(100_000_000);
    results.runs.rate = { up: { shown: up.fee, paid: String(paid) }, down: { shown: down.fee, refused: changed.err, again: again.fee } };
    await leave('leave after the rate runs');
  }
  // A record that was sent is in the wallet's view at once: right after Confirm, before any scan,
  // neither a Speed up nor an ordinary send can spend the coin its join's payment made.
  {
    if (await delegationOf()) await leave('leave before the applied-record case');
    await engine.syncFresh();
    // Every coin at the staking address back in the clear first, so this join pays.
    const keyOuts = (await staking.stakeCtx().keyCoins()).map((c) => new lwk.OutPoint(c.txid + ':' + c.vout));
    if (keyOuts.length) {
      const sweep = await engine.withWollet(async () => engine.getNetwork().txBuilder().setWalletUtxos(keyOuts)
        .drainLbtcWallet().drainLbtcTo(new lwk.Address(engine.currentAddress(false).address)).feeRate(2000).finish(engine.getWollet()).toString());
      await mined([(await engine.broadcastRaw({ psetB64: await engine.signPset(sweep) })).txid], 'staking-address coins back in the clear');
      await engine.syncFresh();
    }
    const rv = await staking.prepareJoinReview(P);
    assert.equal(rv.fromKey, false, 'a join that pays');
    const r = await staking.confirmRecordReview(rv.id, shownOf(rv));   // no scan after it
    const payTx = await seq.call('getrawtransaction', [r.authorizationTxid, 1]);
    const coinVout = payTx.vout.findIndex((o) => o.scriptPubKey.hex === staking.stakerScript(controller));
    const coin = r.authorizationTxid + ':' + coinVout;
    assert.equal(engine.stakeTxKinds().get(r.authorizationTxid), 'payment', 'History knows the payment');
    assert.equal(engine.stakeTxKinds().get(r.txid), 'record');
    assert.ok(!engine.spendableCoins().some((u) => u.outpoint().txid().toString() + ':' + u.outpoint().vout() === coin), 'the coin is not spendable');
    const sped = await attempt(() => engine.speedUp({ chain: 'seq', txid: r.authorizationTxid }));
    assert.equal(sped.err, engine.RECORD_NOT_SPED, 'no Speed up of the payment');
    const sped2 = await attempt(() => engine.speedUp({ chain: 'seq', txid: r.txid }));
    assert.equal(sped2.err, engine.RECORD_NOT_SPED, 'nor of the record');
    const drain = await engine.withWollet(async () => engine.getNetwork().txBuilder()
      .drainLbtcWallet().drainLbtcTo(new lwk.Address(engine.currentAddress(false).address)).feeRate(2000).finish(engine.getWollet()));
    const ins = drain.inputs().map((i) => i.previousTxid().toString() + ':' + i.previousVout());
    assert.ok(!ins.includes(coin), 'an ordinary send does not pick it: ' + JSON.stringify(ins));
    await mined([r.authorizationTxid, r.txid], 'the join, untouched');
    assert.equal(await delegationOf(), P);
    results.runs.recordAppliedAtOnce = { payment: r.authorizationTxid, record: r.txid, speedUp: sped.err, drainInputs: ins.length };
    await ui('stakingOverview');
    await leave('leave after the applied-record case');
  }

  // The coins a join was planned on (its payment's, or the coin at the staking address it spends)
  // are spent by another send while its review is open: nothing is sent, the review comes again.
  {
    const rv = await ui('stakeJoinReview', { signer: P });
    const pins = rv.coin.split(',');
    const coins = engine.spendableCoins().filter((u) => { const o = u.outpoint(); return pins.includes(o.txid().toString() + ':' + o.vout()); });
    assert.equal(coins.length, pins.length, 'the planned coins are the wallet\'s');
    const total = coins.reduce((n, u) => n + BigInt(u.unblinded().value()), 0n);
    const pset = await engine.withWollet(async () => engine.getNetwork().txBuilder()
      .addLbtcRecipient(new lwk.Address(engine.currentAddress(true).address), total - 50_000n)
      .setWalletUtxos(coins.map((u) => u.outpoint())).feeRate(2000).finish(engine.getWollet()).toString());
    const spent = (await engine.broadcastRaw({ psetB64: await engine.signPset(pset) })).txid;
    const r = await attempt(() => ui('stakeRecordConfirm', { id: rv.id, shown: shownOf(rv) }));
    assert.equal(r.err, SR.STEP_CHANGED);
    assert.deepEqual(await mempoolNow(), [spent], 'only the other send');
    assert.equal(activeNote(), null, 'nothing noted');
    await mined([spent], 'the send that spent the planned coins');
    results.runs.coinsSpent = { fromKey: rv.fromKey, refused: r.err };
  }
  // No staking step before this worker's first read of today's fees; a read that fails is not a
  // read.
  {
    shim.failFeeRates(true);
    const fresh = await import(pathToFileURL(path.join(ROOT, 'src/staking.js')).href + '?worker=5');
    const review = await attempt(() => fresh.prepareJoinReview(P));
    const state = fresh.ratesState();
    shim.failFeeRates(false);
    assert.equal(review.err, SR.RATES_NOT_READ);
    assert.deepEqual(state, { read: false, failed: true });
    assert.deepEqual(await mempoolNow(), []);
    results.runs.noRates = { review: review.err, state };
  }
  // A join the network refuses says so in plain words, with nothing kept.
  {
    shim.failNextPost(1);                                  // the first broadcast, refused as the node refuses
    const r = await attempt(() => joinVia(P));
    assert.equal(r.err, SR.REFUSED_OTHER);
    assert.equal(activeNote(), null, 'nothing noted');
    assert.deepEqual(await mempoolNow(), []);
    results.runs.refused = r.err;
  }

  // A move and a leave whose worker stops between the review and the confirm: the restarted
  // worker holds no review, sends nothing, and its own review is sent as shown.
  {
    const j = await joinVia(P);
    await mined(await mempoolNow(), 'join before the restarted move and leave');
    await ui('stakingOverview');
    const out = {};
    for (const [kind, to, n] of [['move', Q, 6], ['leave', null, 7]]) {
      const rv = await ui('stakeSpendReview', { rotateTo: to });
      const w = await import(pathToFileURL(path.join(ROOT, 'src/staking.js')).href + '?worker=' + n);
      const r = await attempt(() => w.confirmRecordReview(rv.id, shownOf(rv)));
      assert.equal(r.err, staking.REVIEW_GONE); assert.deepEqual(await mempoolNow(), []);
      const rv2 = await w.prepareSpendReview(to);
      assert.equal(rv2.kind, kind);
      const sent = await w.confirmRecordReview(rv2.id, shownOf(rv2));
      await mined([sent.txid], `the ${kind} from the restarted worker`);
      assert.equal(await delegationOf(), to);
      out[kind] = { stopped: r.err, sent: sent.txid };
    }
    results.runs.workerStoppedSpend = out;
    void j;
  }
  // ---- a wallet holding another asset joins: that asset is untouched, and no output is blinded ----
  // The asset is issued by another wallet and sent here in the clear.
  {
    const STRANGER = 'legal winner thank year wave sausage worth useful legal winner thank yellow';
    await engine.openFromPhrase(STRANGER); await engine.syncFresh();
    const sAddr = new lwk.Address(engine.currentAddress(false).address);
    const iss = await engine.withWollet(async () => engine.getNetwork().txBuilder()
      .issueAsset(5_000_000n, sAddr, 0n, null, null).feeRate(2000).finish(engine.getWollet()).toString());
    const issued = (await engine.broadcastRaw({ psetB64: await engine.signPset(iss) })).txid;
    await mined([issued], 'another asset, issued by another wallet');
    await engine.syncFresh();
    const assetHex = engine.spendableCoins().map((u) => u.unblinded().asset().toString()).find((h) => h !== policyAsset);
    await engine.openFromPhrase(MNEMONIC);
    const mainAddr = new lwk.Address(engine.currentAddress(false).address);
    await engine.openFromPhrase(STRANGER); await engine.syncFresh();
    const send = await engine.withWollet(async () => engine.getNetwork().txBuilder()
      .addExplicitRecipient(mainAddr, 5_000_000n, new lwk.AssetId(assetHex)).feeRate(2000).finish(engine.getWollet()).toString());
    const sent = (await engine.broadcastRaw({ psetB64: await engine.signPset(send) })).txid;
    await mined([sent], 'the other asset, sent here in the clear');
    await engine.openFromPhrase(MNEMONIC); await engine.syncFresh();
    const otherCoins = () => engine.spendableCoins().filter((u) => { try { return u.unblinded().asset().toString() !== policyAsset; } catch { return false; } })
      .map((u) => u.outpoint().txid().toString() + ':' + u.outpoint().vout()).sort();
    const before = otherCoins();
    assert.ok(before.length > 0, 'the wallet holds another asset');
    if (await delegationOf()) await leave('leave before the other-asset join');
    // Every coin at the staking address moved back into the wallet in the clear, so this join pays.
    const keyOuts = (await staking.stakeCtx().keyCoins()).map((c) => new lwk.OutPoint(c.txid + ':' + c.vout));
    if (keyOuts.length) {
      const sweep = await engine.withWollet(async () => engine.getNetwork().txBuilder().setWalletUtxos(keyOuts)
        .drainLbtcWallet().drainLbtcTo(new lwk.Address(engine.currentAddress(false).address)).feeRate(2000).finish(engine.getWollet()).toString());
      const swept = (await engine.broadcastRaw({ psetB64: await engine.signPset(sweep) })).txid;
      await mined([swept], 'the coins at the staking address, back in the clear');
      await engine.syncFresh();
    }
    const j = await joinVia(Q);
    assert.equal(j.keyCoin, false, 'a join that pays');
    const ids = [j.authorizationTxid, j.txid];
    for (const id of ids) {
      const t = await seq.call('getrawtransaction', [id, 1]);
      assert.ok(t.vin.every((i) => !before.includes(i.txid + ':' + i.vout)), 'no coin of the other asset is spent');
      assert.ok(t.vout.every((o) => o.value != null && !o.valuecommitment && !o.assetcommitment), 'no output is blinded: ' + id);
      assert.ok(t.vout.every((o) => o.asset == null || o.asset === policyAsset), 'only the Sequence token moves');
    }
    await mined(ids, 'a join beside another asset');
    await engine.syncFresh();
    assert.deepEqual(otherCoins(), before, 'that asset\'s coins are untouched');
    results.runs.otherAsset = { join: j.txid, payment: j.keyCoin ? null : j.authorizationTxid, otherCoins: before.length, outputsExplicit: true };
    await leave('leave after the other-asset join');
  }

  // ---- a confirm acts only on the review its card showed ----
  {
    const r1 = await ui('stakeJoinReview', { signer: P });
    const r2 = await ui('stakeJoinReview', { signer: Q });
    assert.ok(/^[0-9a-f-]{36}$/.test(r1.id) && r1.id !== r2.id, 'random, unique ids');
    // Another card's details with this id: refused, nothing sent.
    const crossed = await attempt(() => ui('stakeRecordConfirm', { id: r1.id, shown: shownOf(r2) }));
    assert.equal(crossed.err, staking.REVIEW_MISMATCH);
    assert.deepEqual(await seq.call('getrawmempool'), []);
    // A restarted worker (a second instance of the module) holds no review under that id.
    const second = await import(pathToFileURL(path.join(ROOT, 'src/staking.js')).href + '?worker=2');
    const restarted = await attempt(() => second.confirmRecordReview(r2.id, shownOf(r2)));
    assert.equal(restarted.err, staking.REVIEW_GONE);
    // Without what was shown: refused too.
    const bare = await attempt(() => ui('stakeRecordConfirm', { id: r2.id }));
    assert.equal(bare.err, staking.REVIEW_MISMATCH);
    assert.deepEqual(await seq.call('getrawmempool'), []);
    results.reviewIds = { crossed: crossed.err, restarted: restarted.err, bare: bare.err };
    await ui('stakeRecordDrop', { id: r2.id });
  }

  // ---- a confirm after the wallet locked sends nothing ----
  {
    const j = await joinVia(P);
    await mined(j.keyCoin ? [j.txid] : [j.authorizationTxid, j.txid], 'a join before the lock');
    await ui('stakingOverview');
    const rv = await ui('stakeSpendReview', { rotateTo: null });
    results.lockCall = await attempt(() => ui('lock'));
    const locked = await attempt(() => ui('stakeRecordConfirm', { id: rv.id, shown: shownOf(rv) }));
    assert.ok(locked.err === staking.WALLET_LOCKED || locked.err === staking.REVIEW_GONE, String(locked.err));
    assert.deepEqual(await seq.call('getrawmempool'), [], 'nothing sent after the lock');
    await engine.openFromPhrase(MNEMONIC);
    await engine.syncFresh();
    const again = await attempt(() => ui('stakeRecordConfirm', { id: rv.id, shown: shownOf(rv) }));
    assert.equal(again.err, staking.REVIEW_GONE, 'the lock dropped the review');
    results.locked = { confirmLocked: locked.err, afterUnlock: again.err };
    await leave('leave after D');
  }
  // ---- this wallet's tSEQ held in confidential coins: the join says so, and the way forward works ----
  // A send to the wallet's own confidential address makes them; a join spends tSEQ held in the clear
  // only, so it says where the tSEQ is and what to do, sends nothing, and joins once that is done.
  {
    if (await delegationOf()) { await ui('stakingOverview'); await leave('leave before the confidential case'); }
    await engine.syncFresh();
    const keyOuts = (await staking.stakeCtx().keyCoins()).map((c) => new lwk.OutPoint(c.txid + ':' + c.vout));
    const tseq = engine.spendableCoins().filter((u) => u.unblinded().asset().toString() === policyAsset).reduce((n, u) => n + BigInt(u.unblinded().value()), 0n);
    const hide = await engine.withWollet(async () => engine.getNetwork().txBuilder()
      .addLbtcRecipient(new lwk.Address(engine.currentAddress(true).address), tseq - 50_000_000n).feeRate(2000).finish(engine.getWollet()).toString());
    const hid = (await engine.broadcastRaw({ psetB64: await engine.signPset(hide) })).txid;
    await mined([hid], 'a send to the wallet\'s own confidential address');
    await engine.syncFresh();
    void keyOuts;
    const r = await attempt(() => ui('stakeJoinReview', { signer: P }));
    assert.equal(r.err, SW.joinCoinsConfidential, 'said where the tSEQ is and what to do');
    assert.deepEqual(await mempoolNow(), []);
    // The way forward, as the sentence says it: once all of the tSEQ is in a block (it is), send all
    // of it to the usual address, then join once that is in a block.
    const all = await engine.withWollet(async () => engine.getNetwork().txBuilder()
      .drainLbtcWallet().drainLbtcTo(new lwk.Address(engine.currentAddress(false).address)).feeRate(2000).finish(engine.getWollet()).toString());
    const back = await engine.broadcastRaw({ psetB64: await engine.signPset(all) });
    await mined([back.txid], 'all of the tSEQ sent to the usual address');
    await engine.syncFresh();
    const left = (explicit) => engine.spendableCoins().filter((u) => { const x = u.unblinded(); return x.asset().toString() === policyAsset && x.isExplicit() === explicit; })
      .reduce((n, u) => n + BigInt(u.unblinded().value()), 0n);
    const j = await joinVia(P);
    await mined(j.keyCoin ? [j.txid] : [j.authorizationTxid, j.txid], 'the join, once the tSEQ is in the clear');
    assert.equal(await delegationOf(), P);
    results.runs.confidentialTseq = { answer: r.err, path: back.txid, explicitAfter: left(true).toString(), confidentialAfter: left(false).toString(), joined: j.txid };
  }

  // ---- a note's ending by the chain survives a replaced block ----------------------------------
  // On this network every block follows a Bitcoin block, so a replaced block is an ordinary event.
  // A note ended by its record mined, or by its coin spent in a block, is kept and read again: once
  // that block is replaced, the note guards again, the card's "did not go through" for it is
  // withdrawn, and a later ending says it again, once. Read through the worker and its card.
  {
    if (await delegationOf()) { await ui('stakingOverview'); await leave('leave before the replaced blocks'); }
    await chrome.storage.local.set({ 'seq.staking.signerHints': [P, Q] });
    const reorg = results.runs.reorgNotes = {};
    let otherRecord = null;   // a transaction in a block that spends another coin (case 1's record)
    const noteNow = lastRecord;
    const earlierNotes = () => JSON.parse(globalThis.localStorage.getItem(`${SR.EARLIER_RECORDS_KEY}.${controller}`) || '[]');
    const best = () => seq.call('getbestblockhash');
    const rctx = (o = {}) => ctxWith({ statementBlocks: 3, hints: () => [[P, Q], []], ...o });
    // A block at a height whose block was replaced: a member that signed the one replaced signs a
    // rival there only after a round.
    const minedAgain = async (ids, what) => {
      for (let i = 0; ; i++) {
        try { return await mined(ids, what); }
        catch (e) { if (i > 30 || !/signs no other block there|block not accepted|no block/i.test(String(e && e.message))) throw e; await sleep(1000); }
      }
    };
    // A second join is refused by the worker, and nothing is sent.
    const refusedJoin = async (what) => {
      const before = JSON.stringify(await mempoolNow());
      const j = await attempt(() => ui('stakeJoinReview', { signer: Q }));
      assert.equal(j.err, SR.STEP_WAITS, `${what}: a second join is refused`);
      assert.equal(JSON.stringify(await mempoolNow()), before, `${what}: nothing sent`);
    };
    // The way out as the card offers it: all of the wallet's tSEQ to itself, through the mode's review.
    const sendAllToSelf = async () => {
      await engine.syncFresh();
      const home = await ui('sendAllHome', {});
      if (home.mode === 'user') { const was = new Set(await mempoolNow()); await ui('default.confirmSend', { id: home.plan.id }); return (await mempoolNow()).find((t) => !was.has(t)); }
      return (await ui('confirmSend', { id: home.prep.id, kind: home.prep.kind })).txid;
    };
    // A join whose record never leaves the page: its payment goes, the record's broadcast fails.
    const joinNotSent = async (signer) => {
      await engine.syncFresh();
      const p = await SR.prepareJoin(rctx(), signer);
      try { await SR.sendJoin(rctx({ broadcast: async (h) => { if (h === p.createHex) throw new TypeError('Failed to fetch'); return (await engine.broadcastRaw({ hex: h })).txid; } }), p); } catch {}
      return p;
    };

    // 1. A join's record mined, then its block replaced.
    {
      await engine.syncFresh();
      const j1 = await joinVia(P);
      await mined(j1.keyCoin ? [j1.txid] : [j1.authorizationTxid, j1.txid], 'a join, mined');
      let st = await stateNow();
      assert.ok(st.state === 'in-pool' && noteNow() && noteNow().ended && noteNow().ended.by === 'record', 'its note is ended by its record, and kept');
      const h1 = await best();
      await seq.call('invalidateblock', [h1]);
      assert.ok((await mempoolNow()).includes(j1.txid), 'its block replaced: the record is back in the mempool');
      st = await stateNow();
      assert.ok(st.state !== 'none' && !noteNow().ended, `the card reads "${st.state}", the note guards again`);
      await engine.syncFresh();
      assert.equal(engine.seqTxHeld(j1.txid), true, 'the wallet still holds its record');
      await refusedJoin('then');
      await seq.call('reconsiderblock', [h1]);
      st = await stateNow();
      assert.ok(st.state === 'in-pool' && noteNow().ended && noteNow().ended.by === 'record', 'its block back: in a pool, the note ended again');
      reorg.recordMinedThenReplaced = { record: j1.txid, replaced: st.state };
      otherRecord = j1.txid;
      await leave('left after case 1');
    }

    // 2. A join whose record never left the page; its coin spent by the way out in a block, that
    //    block replaced, then back; then replaced again and the record mined in its place.
    {
      const p2 = await joinNotSent(P);
      await mined([p2.authTxid], 'a join whose record never left the page: its payment');
      const drained = await sendAllToSelf();
      await mined([drained], 'all of its tSEQ to itself, the join\'s coin among it');
      let st = await stateNow();
      assert.ok(st.state === 'none' && noteNow() && noteNow().ended && noteNow().ended.txid === drained, 'the note is ended by that payment, and kept');
      assert.deepEqual(st.notices.map((n) => n.kind), ['failed'], 'the card takes "did not go through"');
      const h2 = await best();
      await seq.call('invalidateblock', [h2]);
      // The first reading to see the ending undone is a join's review, which is refused; the card's
      // reading after it is handed the withdrawal all the same.
      await refusedJoin('that block replaced');
      st = await stateNow();
      assert.ok(st.state === 'waiting' && st.waiting.txid === p2.createTxid && !noteNow().ended && noteNow().tried === true, `the note waits again as it was (${st.state})`);
      assert.ok(st.withdrawn.includes(p2.createTxid) && st.notices.length === 0, 'and the card is handed the withdrawal of the notice it took, though a review read it first');
      await seq.call('reconsiderblock', [h2]);
      st = await stateNow();
      assert.ok(st.state === 'none' && noteNow().ended, 'that block back: ended again');
      assert.deepEqual(st.notices.map((n) => n.kind), ['failed'], 'said again');
      assert.deepEqual((await stateNow()).notices, [], 'once');
      // The other order: replaced again, and the join's record mined in its place.
      await seq.call('invalidateblock', [h2]);
      st = await stateNow();
      assert.ok(st.state === 'waiting' && st.withdrawn.includes(p2.createTxid), 'replaced again: waiting, the notice withdrawn');
      await seq.call('prioritisetransaction', [drained, 0, -100_000_000]);
      await engine.broadcastRaw({ hex: p2.createHex });
      await minedAgain([p2.createTxid], 'the join\'s record mined instead');
      st = await stateNow();
      assert.ok(st.state === 'in-pool' && noteNow().ended && noteNow().ended.by === 'record' && st.notices.length === 0, 'in a pool, and no "did not go through" left behind');
      reorg.spenderReplaced = { record: p2.createTxid, spender: drained };
      await leave('left after case 2');
    }

    // 3. An explorer answer naming a spender that does not spend the note's coin: nothing ends.
    {
      const kept = noteNow();
      const { ended, ...was } = kept; void ended;
      const active = { ...was, expiry: (await seq.call('getblockcount')) + 50 };
      globalThis.localStorage.setItem(`${SR.LAST_RECORD_KEY}.${controller}`, JSON.stringify(active));
      const liar = rctx();
      const base = liar.esplora;
      const other = otherRecord;
      assert.ok(other && other !== active.txid, 'a transaction in a block that spends another coin');
      liar.esplora = async (pth) => (pth === `/tx/${active.spends.txid}/outspend/${active.spends.vout}`
        ? { ok: true, status: 200, json: async () => ({ spent: true, txid: other, status: { confirmed: true } }), text: async () => '' }
        : pth === `/tx/${active.txid}/status` ? { ok: false, status: 404, json: async () => null, text: async () => '' } : base(pth));
      const s3 = await SR.stakingState(liar);
      assert.ok(s3.state === 'unknown' && !noteNow().ended, `an answer naming a spender that does not spend its coin: "${s3.state}", nothing ends`);
      globalThis.localStorage.setItem(`${SR.LAST_RECORD_KEY}.${controller}`, JSON.stringify(kept));
      reorg.falseSpender = s3.state;
    }

    // 4. A note an earlier version wrote, without its coin: taken from its record when the wallet
    //    holds it; otherwise it waits for its record or the date, with no way out.
    for (const readable of [true, false]) {
      const p4 = await joinNotSent(P);
      await mined([p4.authTxid], `a join whose note names no coin, its record ${readable ? '' : 'not '}readable`);
      const { spends, tried, ...old } = noteNow(); void tried;
      globalThis.localStorage.setItem(`${SR.LAST_RECORD_KEY}.${controller}`, JSON.stringify(old));
      // Readable: the wallet holds the record (engine.walletTxList, as for a record it sent), for as
      // long as the note takes to read its coin from it; then the wallet forgets it again, so its
      // coin is free for the way out.
      if (readable) { engine.noteOwn(new lwk.Transaction(p4.createHex)); await engine.syncFresh(); }
      let st = await stateNow();
      if (readable) {
        assert.ok(st.state === 'waiting' && JSON.stringify(noteNow().spends) === JSON.stringify(spends), 'its coin taken from its record, as for a new note');
        engine.forgetOwnTx(p4.createTxid); await engine.syncFresh();
        if (!(await ruleBinds())) {
          while ((await seq.call('getblockcount')) < old.expiry + 1) await produce();
          st = await stateNow();
          assert.ok(st.waiting && st.waiting.unsure && !st.waiting.noCoin, 'past its last block: the way out is offered');
        }
        const d4 = await sendAllToSelf();
        await mined([d4], 'all of its tSEQ to itself');
        st = await stateNow();
        assert.ok(st.state === 'none' && noteNow().ended, 'then the note ends');
        reorg.olderNoteReadable = { record: p4.createTxid, spender: d4 };
      } else {
        assert.ok(st.state === 'waiting' && !noteNow().spends, 'its record unreadable: the note waits, naming no coin');
        if (!(await ruleBinds())) {
          while ((await seq.call('getblockcount')) < old.expiry + 1) await produce();
          st = await stateNow();
          assert.ok(st.waiting && st.waiting.unsure && st.waiting.noCoin === true, 'past its last block: no way out; it waits for its record or the date');
        }
        reorg.olderNoteUnreadable = { record: p4.createTxid, noCoin: !!(st.waiting && st.waiting.noCoin), state: st.state };
        globalThis.localStorage.removeItem(`${SR.LAST_RECORD_KEY}.${controller}`);
      }
    }

    // 5. Two notes: join A ended by its coin's spender, join B sent, A's ending undone.
    {
      const pA = await joinNotSent(P);
      await mined([pA.authTxid], 'join A, its record never sent');
      const dA = await sendAllToSelf();
      await mined([dA], 'A\'s coin spent in a block');
      const hA = await best();
      let st = await stateNow();
      assert.equal(st.state, 'none', 'A ended: Join offered');
      await engine.syncFresh();
      const pB = await SR.prepareJoin(rctx(), Q);
      const jB = await SR.sendJoin(rctx(), pB);
      const keptNow = SR.keptNoteTxids(rctx());
      assert.ok(keptNow[0] === pB.createTxid && keptNow.includes(pA.createTxid), 'join B sent: both notes kept');
      await seq.call('invalidateblock', [hA]);
      st = await stateNow();
      assert.ok(st.state === 'waiting' && st.waiting && st.waiting.signer === Q, `A's ending undone: both wait, the card shows B, the newer (${st.state})`);
      await refusedJoin('then');
      await seq.call('reconsiderblock', [hA]);
      const pool5 = await mempoolNow();
      st = await stateNow();
      const a = earlierNotes().find((n) => n.txid === pA.createTxid);
      assert.ok(st.state === 'waiting' && st.waiting.signer === Q && a && a.ended && !noteNow().ended, `A's spender back in a block: A ended again; B still waits (${st.state})`);
      if (!pool5.includes(jB.createTxid)) await engine.broadcastRaw({ hex: pB.createHex });
      await minedAgain([jB.createTxid, ...(pool5.includes(jB.authTxid) ? [jB.authTxid] : [])], 'B mined');
      st = await stateNow();
      assert.ok(st.state === 'in-pool' && st.record.signer === Q && !st.waiting, 'then each ends by its own facts: in pool Q, nothing waiting');
      reorg.twoNotes = { A: pA.createTxid, B: pB.createTxid };
      await leave('left after case 5');
    }
  }
}

console.log(JSON.stringify(results, (k, v) => (typeof v === 'bigint' ? v.toString() : v), 2));

await shim.close();
await stopNode(seq);
await stopNode(parent);
if (process.env.KEEP !== '1') fs.rmSync(WORK, { recursive: true, force: true });
log('OK', MODE);
process.exit(0);
