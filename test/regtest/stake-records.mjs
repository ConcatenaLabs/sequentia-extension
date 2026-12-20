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
// The wallet's notes, newest first (the shared module keeps them as one value), and the newest.
const allNotes = () => JSON.parse(globalThis.localStorage.getItem(`${SR.NOTES_KEY}.${controller}`) || '[]');
const lastRecord = () => allNotes()[0] || null;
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
  // Said at once in the rule's words (R4: "The network did not take this join: …"), until a reading
  // at a later block; the note is kept (an answer never changes a note's life). The card reads the
  // payment waiting (row 8), then in a block (row 7), and Join again spends that payment's coin with
  // one transaction (R3: the family's record coin).
  const o0 = await ui('stakingOverview');
  assert.equal(o0.staking.row, 10);
  shim.failNextPost(2);   // the record, refused as the node refuses
  const half = await attempt(() => joinVia(P));
  assert.ok(String(half.err).startsWith(SW.notTaken('join', '\u0000').split('\u0000')[0]), 'said at once, in the rule\'s words: ' + half.err);
  assert.equal(activeNote() && activeNote().kind, 'join', 'the note is kept');
  const paidNow = await mempoolNow();
  assert.equal(paidNow.length, 1, 'the payment only: ' + JSON.stringify(paidNow));
  const r8 = await stateNow();
  assert.equal(r8.row, 8, 'its payment waits, the join itself shown nowhere');
  assert.equal(r8.answer, half.err, 'the answer\'s sentence, on the card');
  await mined(paidNow, 'the refused join\'s payment');
  const r7 = await stateNow();
  assert.equal(r7.row, 7, 'its payment in a block, the join itself nowhere');
  assert.equal(r7.answer, null, 'the answer\'s sentence goes at a later block');
  results.refusals.recordRefusedAfterPayment = half.err;
  const coinTx = paidNow[0];
  const r = await joinVia(P);
  assert.equal(r.keyCoin, true, 'Join again spends the family\'s coin at the staking address');
  assert.equal(r.authorizationTxid, coinTx);
  const create = await measure(r.txid, 'join record');
  assert.deepEqual(create.vin.map((i) => i.txid), [coinTx]);
  assert.equal(lastRecord().txid, r.txid, 'the note names the record sent');
  const blk = await mined([r.txid], 'join (again, from the same coin, one transaction)');
  results.txs.join = { authorization: coinTx, record: r.txid, block: blk.height, fromKeyCoin: true };
  joinBlock = blk.height;
  assert.equal((await stateNow()).row, 4);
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

  // ---- a record left past its last block: the rule's rows 5, then 6 (where the rule binds) ----
  // The payment is mined and the record kept out of blocks (prioritised down, as a record no
  // producer takes): the card reads "Joining POOL: waiting for a block." (row 5). Where nodes drop
  // records at their expiry, it is gone once the chain passes it: "This join was not included in
  // time." (row 6), and Join again spends the same coin with one transaction. Where the rule is not
  // active nothing drops it: it reads as waiting, and is mined once producers take it.
  {
    const short = ctxWith({ statementBlocks: 3 });
    const p = await SR.prepareJoin(short, Q);
    assert.equal(p.keyCoin, false, 'a join that pays');
    await SR.sendJoin({ ...short, broadcast: async (h) => (h === p.authHex ? await engine.broadcastOwnHex(h) : await engine.broadcastRaw({ hex: h })).txid }, p);
    await seq.call('prioritisetransaction', [p.createTxid, 0, -100_000_000]);
    const b = await produce();
    assert.ok(b.txids.includes(p.authTxid) && !b.txids.includes(p.createTxid), 'the payment is mined, the record waits');
    const w = await stateNow();
    assert.equal(w.row, 5, 'joining, waiting for a block'); assert.equal(w.waiting.txid, p.createTxid);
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
    const binds = await ruleBinds();
    for (let n = 0; n <= 6 && (await mempoolNow()).includes(p.createTxid) && (await seq.call('getblockcount')) <= p.expiry + 1; n++) await produce();
    const coinVout = (await seq.call('getrawtransaction', [p.authTxid, 1])).vout.findIndex((o) => o.scriptPubKey.hex === staking.stakerScript(controller));
    if (binds) {
      assert.ok(!(await mempoolNow()).includes(p.createTxid), 'the network dropped the record at its expiry');
      while ((await seq.call('getblockcount')) < p.expiry) await produce();
      await mempoolRefuses(p.createHex, /^bad-record-auth-expired$/, 'a record past its expiry, sent again');
      const late = await stateNow();
      assert.equal(late.row, 6, 'not included in time, Join again: row ' + late.row);
      assert.ok(activeNote() && activeNote().txid === p.createTxid, 'its note is kept: only a block ends it');
      assert.equal((await staking.stakedSum({ maxAgeMs: 0 })).waiting, '0', 'nothing waiting is counted once it is dropped');
      const again = await joinVia(Q);
      assert.equal(again.keyCoin, true, 'the same coin, one transaction');
      const t = await measure(again.txid, 'join record, from the dropped join\'s coin');
      assert.deepEqual(t.vin.map((i) => [i.txid, i.vout]), [[p.authTxid, coinVout]]);
      await mined([again.txid], 'join again from the same coin');
      results.runs.joinLate = { payment: p.authTxid, record: p.createTxid, expiry: p.expiry, again: again.txid };
    } else {
      const still = await stateNow();
      assert.equal(still.row, 5, 'nothing drops it where the rule is not active: still joining');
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
  // The payment reaches the network, the record's answer never comes: the card says this wallet
  // cannot tell yet, and reads the payment waiting (row 8). A restarted worker reads the note alone:
  // the payment in a block, the join shown nowhere (row 7), Join again offered at once; the join
  // again spends that payment's coin with one transaction.
  {
    shim.failNextPost(2, 'transient');
    const r = await attempt(() => joinVia(R));
    assert.equal(r.err, SW.noAnswer, 'no answer: this wallet cannot tell yet whether the step went out');
    const note = lastRecord();
    const mp = await mempoolNow();
    assert.equal(mp.length, 1, 'the payment only');
    assert.equal((await stateNow()).row, 8, 'its payment waits, the join shown nowhere');
    await mined(mp, 'the payment, before the worker stopped');
    const w2 = await import(pathToFileURL(path.join(ROOT, 'src/staking.js')).href + '?worker=2');
    w2.setStatementRuleHeight(KNOWS_AUTH ? AUTH_HEIGHT : null);
    const seen = await w2.stakingStateNow();
    assert.equal(seen.row, 7, 'a restarted worker, from the note: the payment in a block, Join again');
    assert.equal(seen.family.signer, R);
    const coin = mp[0];
    const again = await joinVia(R);
    assert.equal(again.keyCoin, true); assert.equal(again.authorizationTxid, coin);
    await mined([again.txid], 'join again');
    assert.equal(await delegationOf(), R);
    assert.equal((await stateNow()).row, 4);
    results.runs.workerStopped = { payment: coin, note: note.txid, expiry: note.expiry, again: again.txid };
    await leave('leave 4');
  }

  // ---- a note an earlier build wrote (no `spends`) ------------------------------------------
  // It names no coin, so nothing can be checked against it: it is dropped, and the card reads where
  // the wallet stands without it.
  {
    // As an install of an earlier build keeps it: its notes under the two values it wrote, none in
    // the one value the shared module keeps now (that value set aside for the case, then put back).
    const tip = await seq.call('getblockcount');
    const fake = 'ab'.repeat(32);
    const nowKey = `${SR.NOTES_KEY}.${controller}`, kept = globalThis.localStorage.getItem(nowKey);
    globalThis.localStorage.removeItem(nowKey);
    globalThis.localStorage.setItem(`${SR.LAST_RECORD_KEY}.${controller}`, JSON.stringify({ txid: fake, expiry: tip + 2, at: tip, kind: 'join', signer: P, sent: true }));
    const st = await stateNow();
    assert.equal(st.row, 10, 'not in a pool: the note naming no coin is dropped, never "could not read" for good');
    assert.ok(!allNotes().some((n) => n.txid === fake), 'it is gone');
    if (kept != null) globalThis.localStorage.setItem(nowKey, kept);
    results.runs.oldNote = st.row;
  }

  // ---- two wallets of one phrase join at once ----------------------------------------
  // Each with its own store, each from its own coin at the staking address, both passing their
  // reading before either record is sent (the rule's stated limit: a device knows only what it reads
  // and notes). One record is mined: both read "In POOL." Where the rule binds the other is dropped at
  // its own expiry and its coin is free again; where it does not, it is mined once the winner leaves.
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
    // Each the other device: it sends through the network, not through this wallet's own sends.
    const viaNode = async (h) => seq.call('sendrawtransaction', [h]);
    const A = ctxWith({ statementBlocks: 5, store: memStore(), statementRuleHeight: ruleH, hints: () => [[P, Q], []], broadcast: viaNode });
    const B = ctxWith({ statementBlocks: 5, store: memStore(), statementRuleHeight: ruleH, hints: () => [[P, Q], []], broadcast: viaNode });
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
        assert.ok(st.row === 4 && st.record.txid === winJ.createTxid, 'in the winner\'s pool (row 4): row ' + st.row);
      }
      if (await ruleBinds()) {
        for (let n = 0; (await mempoolNow()).includes(loseJ.createTxid); n++) { assert.ok(n < 10, 'dropped at its expiry'); await produce(); }
        // The wallet that sent it guards through the last block it could be mined in (its expiry).
        while ((await seq.call('getblockcount')) <= loseJ.expiry) await produce();
        const ls = await SR.stakingState(loseC);
        assert.ok(ls.row === 4, 'the other then reads: in a pool');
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
  // The wallet's own payment to its staking address, not in a block and named by no note, spending
  // only its own coins (a second device's join, or this one's before a reinstall): taken for a noted
  // join (the rule's R7), so the card reads its payment waiting (row 8), and a join spends that
  // payment's coin and pays nothing more. Once it is in a block and no note names it, it is a coin
  // at the staking address like any other (row 10), and funds the next join.
  {
    const pset = await engine.withWollet(async () => engine.getNetwork().txBuilder()
      .addRecordAuthorization(controller, 150_000n).feeRate(2000).finish(engine.getWollet()).toString());
    const { txid } = await engine.broadcastRaw({ psetB64: await engine.signPset(pset) });
    await engine.syncFresh();
    assert.equal((await stateNow()).row, 8, 'its own payment, not in a block: taken for a noted join (R7)');
    const rv = await ui('stakeJoinReview', { signer: P });
    assert.equal(rv.fromKey, true, 'a join spends that payment\'s coin');
    assert.ok(rv.coin.startsWith(txid + ':'), 'that coin');
    await ui('stakeRecordDrop', { id: rv.id }).catch(() => {});
    await mined([txid], 'the coin, confirmed');
    await engine.syncFresh();
    assert.equal((await stateNow()).row, 10);
    const rv2 = await ui('stakeJoinReview', { signer: P });
    assert.equal(rv2.fromKey, true, 'once confirmed it funds the join');
    await ui('stakeRecordDrop', { id: rv2.id }).catch(() => {});
    results.runs.ownUnconfirmedKeyCoin = { row: 8, joinFromIt: rv.coin, confirmed: rv2.fromKey };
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
  // A join the network refuses says so in the rule's words; its note is kept (an answer never
  // changes a note's life), and the card offers Join again (row 9), which spends the same coins.
  {
    shim.failNextPost(1);                                  // the first broadcast, refused as the node refuses
    const r = await attempt(() => joinVia(P));
    assert.equal(r.err, SW.notTaken('join', SW.reasonRule));
    assert.ok(activeNote() && activeNote().kind === 'join', 'its note is kept');
    assert.deepEqual(await mempoolNow(), []);
    const st = await stateNow();
    assert.equal(st.row, 9, 'the network has not shown this join: Join again');
    assert.equal(st.answer, r.err, 'the answer\'s sentence on the card');
    const pay = activeNote().payIns.map((c) => `${c.txid}:${c.vout}`);
    // Pressed in the same block, the join made again is the earlier one byte for byte: that step,
    // sent again, never refused as another.
    const again = await joinVia(P);
    const ins = (await seq.call('getrawtransaction', [again.authorizationTxid, 1])).vin.map((v) => `${v.txid}:${v.vout}`);
    assert.ok(pay.every((k) => ins.includes(k)), 'Join again spends the noted payment\'s coins');
    await mined([again.authorizationTxid, again.txid], 'the join made again, mined');
    results.runs.refused = r.err;
    await leave('leave after the refused join');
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

  // ---- the one rule (the specification's §5): a stale step is ended by a coin it shares ------------
  // Every join here is built by the extension's own context (staking.stakeCtx: its payment planned
  // with `must` coins first and alone, its `spendsOnlyOwn`, its rule height); the worker's own Join
  // again (prepareJoinReview: the family out of the replay, a rescan, the family's coins) is run
  // where the case presses it. Each refusal is forced into a block and its reason asserted.
  {
    if (await delegationOf()) { await ui('stakingOverview'); await leave('leave before the one rule'); }
    await chrome.storage.local.set({ 'seq.staking.signerHints': [P, Q] });
    const one = results.runs.oneRule = {};
    const RULE = KNOWS_AUTH ? AUTH_HEIGHT : null;
    const asset = new lwk.AssetId(policyAsset);
    const memStore = () => { const m = new Map(); return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) }; };
    const at = (store, over = {}) => ctxWith({ store, statementRuleHeight: RULE, hints: () => [[P, Q], []], ...over });
    // Taken by a node the explorer does not follow: the wallet applies it, this node never sees it.
    const elsewhere = (c) => ({ ...c, broadcast: async (h) => {
      const tx = new lwk.Transaction(h);
      await engine.withWollet(async () => { try { engine.getWollet().applyTransaction(tx); } catch {} });
      engine.noteOwn(tx);
      return tx.txid().toString();
    } });
    const lost = (c) => ({ ...c, broadcast: async () => { throw new TypeError('Failed to fetch'); } });
    const sendTx = async (pset) => (await engine.broadcastRaw({ psetB64: await engine.signPset(pset.toString()) })).txid;
    const finish = (b) => engine.withWollet(async () => b.finish(engine.getWollet()));
    const pool = () => mempoolNow();
    const own = () => engine.currentAddress(false).address;
    const tip = () => seq.call('getblockcount');
    const coinsHeld = () => engine.spendableCoins().map((u) => { const x = u.unblinded(), o = u.outpoint();
      return { txid: o.txid().toString(), vout: o.vout(), asset: x.asset().toString(), explicit: !x.isExplicit || x.isExplicit(), height: u.height() ?? null, atoms: BigInt(x.value()) }; });
    // Confirmed coins of these amounts at this wallet's address, made in one transaction.
    const coinsOf = async (...amounts) => {
      await engine.syncFresh();
      let b = engine.getNetwork().txBuilder();
      for (const atoms of amounts) b = b.addExplicitRecipient(new lwk.Address(own()), atoms, asset);
      const txid = await sendTx(await finish(b.feeRate(2000)));
      await mined([txid], `coins of ${amounts.join(', ')}`);
      await engine.syncFresh();
      const outs = (await seq.call('getrawtransaction', [txid, 1])).vout.map((o, n) => [Math.round(o.value * COIN), n]);
      return amounts.map((atoms) => { const k = outs.findIndex(([v]) => BigInt(v) === atoms); const n = outs[k][1]; outs.splice(k, 1); return { txid, vout: n }; });
    };
    const coinOf = async (atoms) => (await coinsOf(atoms))[0];
    // After invalidateblock the next block, with nothing new to hold, is the replaced one again: a
    // small payment to itself makes it another.
    const nudge = async () => {
      await engine.syncFresh();
      const t = await tip();
      const mine = coinsHeld().filter((x) => x.explicit && x.asset === policyAsset).sort((x, y) => (y.atoms > x.atoms ? 1 : -1));
      const coin = mine.find((x) => x.height != null && x.height <= t) || mine[0];
      await sendTx(await finish(engine.getNetwork().txBuilder().setWalletUtxos([new lwk.OutPoint(`${coin.txid}:${coin.vout}`)])
        .addExplicitRecipient(new lwk.Address(own()), 1000n, asset).feeRate(2000)));
    };
    // A join paying from exactly `coins` (more only if they do not cover it): the extension's own
    // planned payment with `must`, signed, not sent.
    const joinFrom = async (c, signer, coins) => SR.executeJoin(c, await SR.planJoin({ ...c, planAuthorization: (k, a) => c.planAuthorization(k, a, { must: coins }) }, signer));
    // A join made again as the worker's review makes it: read now, then planned and signed from the
    // family's coins (the family out of the replay for that alone: planAuthorization's `free`).
    const joinAgain = async (c, signer) => {
      const st = await SR.stakingState(c);
      assert.ok(st.row >= 6 && st.row <= 9, `Join again offered (row ${st.row})`);
      await engine.syncFresh();
      return SR.executeJoin(c, await SR.planJoin(c, signer, { family: st.family }));
    };
    const insOf = (hex) => SR.parseTx(hex).inputs.map((x) => `${x.txid}:${x.vout}`);
    const spendsAll = (hex, coins) => coins.every((k) => insOf(hex).includes(k));
    // The way out as the card offers it: all of the wallet's tSEQ to itself, through the mode's own
    // Send review (the worker's sendAllHome); answers the payment's txid, or throws the node's answer.
    const wayOut = async () => {
      await engine.syncFresh();
      const home = await ui('sendAllHome', {});
      if (home.mode === 'user') { const was = new Set(await pool()); const r = await ui('default.confirmSend', { id: home.plan.id }); const t = (await pool()).find((x) => !was.has(x)); if (!t) throw new Error(r && r.text || 'not sent'); return t; }
      return (await ui('confirmSend', { id: home.prep.id, kind: home.prep.kind })).txid;
    };
    // Another wallet, a stranger, pays this wallet's staking address; not in a block.
    const stranger = await (async () => {
      const net = engine.getNetwork();
      const sg = new lwk.Signer(new lwk.Mnemonic('zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo wrong'), net);
      const w = new lwk.Wollet(net, sg.wpkhSlip77Descriptor());
      const cl = new lwk.EsploraClient(net, config.ESPLORA, false, 1, false);
      const fund = await sendTx(await finish(engine.getNetwork().txBuilder().addExplicitRecipient(new lwk.Address(w.address(0).address().toUnconfidential().toString()), 5n * BigInt(COIN), asset).feeRate(2000)));
      await mined([fund], 'a stranger funded');
      return { sg, w, cl };
    })();
    const strangerPaysKey = async (atoms) => {
      const u = await stranger.cl.fullScan(stranger.w); if (u) stranger.w.applyUpdate(u);
      const pset = engine.getNetwork().txBuilder().addRecordAuthorization(controller, atoms).feeRate(2000).finish(stranger.w);
      const tx = stranger.w.finalize(stranger.sg.sign(pset)).extractTx();
      const hex = tx.toString();
      await seq.call('sendrawtransaction', [hex]);
      return { hex, txid: tx.txid().toString() };
    };
    const row = async (c, want, what) => { const st = await SR.stakingState(c); assert.equal(st.row, want, `row ${want}: ${what} (row ${st.row})`); log(`  row ${want}: ${what}`); return st; };
    const minedAgain = async (ids, what) => {
      for (let n = 0; ; n++) { try { return await mined(ids, what); } catch (e) { if (n > 30 || !/signs no other block there|no block/i.test(String(e && e.message))) throw e; await sleep(1000); } }
    };

    // R7's question to the wallet: a payment it has not read is "cannot tell yet" (null), after a
    // scan, never "not ours"; its own, read, is its own.
    assert.equal(await ctxWith({}).spendsOnlyOwn('ab'.repeat(32)), null, 'a payment this wallet has not read: cannot tell yet');
    {
      const p0 = await ui('prepareSend', { rows: [{ addr: own(), amtS: '1', asset: policyAsset }] });
      const { txid: t0 } = await ui('confirmSend', { id: p0.id, kind: p0.kind });
      assert.equal(await ctxWith({}).spendsOnlyOwn(t0), true, 'its own payment, every input its own: its own');
      await mined([t0], 'an own payment');
    }
    // Rows 10 and 1.
    await row(at(memStore()), 10, 'not in a pool');
    await row(at(memStore(), { esplora: async () => { throw new Error('down'); } }), 1, 'the explorer does not answer: could not read');

    // 1. The answers lost; Join again at once; one record mined; the earlier one forced after a leave.
    {
      const a = await coinOf(300_000n);
      const c = at(memStore());
      const j1 = await joinFrom(c, P, [a]);
      for (const [hex, what] of [[j1.authHex, 'the payment'], [j1.createHex, 'the record']]) {
        assert.ok(SR.parseTx(hex).inputs.every((x) => x.sequence < 0xfffffffe), `${what} the extension builds signals replacement`);
      }
      await SR.sendJoin(elsewhere(c), j1);
      assert.ok(!(await pool()).includes(j1.authTxid), 'taken by a node the explorer does not follow: this node never saw it');
      await row(c, 9, 'at once: the network has not shown this join, Join again');
      // The wallet's replay shows the noted payment's coin spent: planned from that view, nothing
      // builds; with the family out of the replay for the build, it does.
      await engine.syncFresh();
      const fam = (await SR.stakingState(c)).family;
      const atoms = SR.joinRecordAtoms(c) + SR.feeFor(c, 'create');
      const stale = await attempt(() => c.planAuthorization(controller, atoms, { must: fam.source.payIns }));
      assert.ok(stale.err, 'from the replayed view, the family\'s coin reads spent: not built: ' + stale.err);
      const freed = await attempt(() => c.planAuthorization(controller, atoms, { must: fam.source.payIns, free: fam.txids }));
      assert.ok(freed.ok && freed.ok.inputs.some((x) => x.txid === a.txid && x.vout === a.vout), 'freed for the build, it spends the family\'s coin');
      const j2 = await joinAgain(c, Q);
      assert.ok(spendsAll(j2.authHex, [`${a.txid}:${a.vout}`]), 'the join again spends the noted payment\'s coin (R3)');
      await SR.sendJoin(c, j2);
      await mined([j2.authTxid, j2.createTxid], 'the join again, mined');
      assert.equal(await delegationOf(), Q);
      await row(c, 4, 'a record in a block wins over the ended family');
      await leave('left after one-rule case 1');
      await blockRefuses(j2.authTxid === j1.authTxid ? [j1.createHex] : [j1.authHex, j1.createHex], /bad-txns-inputs-missingorspent/, 'the earlier record, forced after the leave');
      one.lostThenAgain = { first: j1.createTxid, again: j2.createTxid, samePayment: j2.authTxid === j1.authTxid };
    }

    // 1b. The same through the worker, as the popup presses it: the earlier payment accepted by the
    //     node, the explorer not showing it yet, Join again pressed. The family leaves the replay and
    //     a rescan reads its coins unspent, so the join again is built and goes through.
    {
      await engine.syncFresh();
      shim.failNextPost(2, 'transient');
      const first = await attempt(() => joinVia(P));
      assert.equal(first.err, SW.noAnswer);
      const pay = (await pool())[0];
      assert.ok(pay, 'the earlier payment, accepted by the node');
      shim.hideTx(pay);
      await engine.syncFresh();
      assert.ok(engine.seqTxHeld(pay), 'the wallet\'s replay of its own sends holds that payment: its coins read spent');
      const card = await stateNow();
      assert.equal(card.row, 9, 'the card: the network has not shown this join (row ' + card.row + ')');
      assert.ok(engine.seqTxHeld(pay), 'a transaction a live note names stays in the replay: a node may still hold it');
      await engine.syncFresh();
      await new Promise((r) => setTimeout(r, 61_000));
      await engine.syncFresh();
      assert.ok(engine.seqTxHeld(pay), 'even after two reads a minute apart without it at the explorer: a live note names it');
      // Join again, pressed in the same block: its payment is planned and signed from the explorer's
      // view (the family out of the replay for that alone), and it is that step, sent again.
      const again = await joinVia(P);
      assert.ok(engine.seqTxHeld(pay), 'and the family is back in the replay at once');
      assert.ok(again.txid, 'Join again, pressed: built from the family\'s coins and sent');
      shim.hideTx(pay, false);
      // From the same coins at the same rate, in the same block, it is the earlier join byte for byte.
      assert.equal(again.authorizationTxid, pay, 'the payment made again is the earlier one, from the same coins');
      await mined([pay, again.txid], 'the join again (the earlier step, sent again), mined');
      assert.equal(await delegationOf(), P);
      assert.equal((await stateNow()).row, 4);
      one.workerJoinAgain = { payment: pay, again: again.txid, samePayment: again.authorizationTxid === pay };
      await leave('left after one-rule case 1b');
    }

    // 2. A join again that adds a coin at a higher rate; that coin sent alone in a block; a join then
    //    still spends the first coin.
    {
      const a = await coinOf(110_000n);
      const c = at(memStore());
      const j1 = await joinFrom(c, P, [a]);
      assert.equal(insOf(j1.authHex).length, 1, 'the first payment spends one coin');
      await SR.sendJoin(lost(c), j1).catch(() => {});
      const hi = at(c.store, { feeRate: c.feeRate * 40 });
      const st = await SR.stakingState(hi);
      await engine.syncFresh();
      const j2 = await SR.executeJoin(hi, await SR.planJoin(hi, P, { family: st.family }));
      const added = insOf(j2.authHex).filter((k) => k !== `${a.txid}:${a.vout}`);
      assert.ok(spendsAll(j2.authHex, [`${a.txid}:${a.vout}`]) && added.length >= 1, `at 40 times the rate: the first coin, and ${added.length} added`);
      await SR.sendJoin(lost(hi), j2).catch(() => {});
      const [dt, dv] = added[0].split(':');
      const solo = await sendTx(await finish(engine.getNetwork().txBuilder().setWalletUtxos([new lwk.OutPoint(`${dt}:${dv}`)])
        .addExplicitRecipient(new lwk.Address(own()), 1000n, asset).feeRate(2000)));
      await mined([solo], 'the added coin, sent alone');
      const j3 = await joinAgain(c, Q);
      assert.ok(spendsAll(j3.authHex, [`${a.txid}:${a.vout}`]), 'the next join still spends the first coin');
      await SR.sendJoin(c, j3);
      await mined([j3.authTxid, j3.createTxid], 'mined');
      await leave('left after one-rule case 2');
      await blockRefuses([j1.authHex, j1.createHex], /bad-txns-inputs-missingorspent/, 'the first payment and record, forced after the leave');
      one.addedCoin = { first: j1.createTxid, added: added.length, then: j3.createTxid };
    }

    // 3. Three joins again in a row: each spends a coin every earlier record spends.
    {
      const [a, b, cc, d] = await coinsOf(60_000n, 61_000n, 62_000n, 63_000n);
      const c = at(memStore());
      const j1 = await joinFrom(c, P, [a, b]);
      await SR.sendJoin(lost(c), j1).catch(() => {});
      const j2 = await joinFrom(c, P, [b, cc]);
      await SR.sendJoin(lost(c), j2).catch(() => {});
      assert.equal((await SR.stakingState(c)).family.notes.length, 2, 'J2 {b, c} shares b with J1 {a, b}: one family');
      const j3bad = await joinFrom(c, P, [cc, d]);
      const before = (await pool()).length;
      const bad = await attempt(() => SR.sendJoin(c, j3bad));
      assert.equal(bad.err, SW.joinNotFamily, 'J3 {c, d} shares a coin with J2 only: not sent');
      assert.equal((await pool()).length, before, 'nothing sent');
      const j3 = await joinFrom(c, Q, [b, d]);
      await SR.sendJoin(c, j3);
      await mined([j3.authTxid, j3.createTxid], 'J3 {b, d}: a coin of both, sent and mined');
      await leave('left after one-rule case 3');
      await blockRefuses([j1.authHex, j1.createHex], /bad-txns-inputs-missingorspent/, 'J1 forced after the leave');
      await blockRefuses([j2.authHex, j2.createHex], /bad-txns-inputs-missingorspent/, 'J2 forced after the leave');
      one.threeJoins = { refused: bad.err };
    }

    // 4. A pool's payout in range at the staking address while a family is live; a stranger's payment.
    {
      const full = SR.joinRecordAtoms(ctxWith({})) + SR.feeFor(ctxWith({}), 'create');
      const payout = await payKey(full + 1000n, 'a payout in range at the staking address');
      const a = await coinOf(300_000n);
      const c = at(memStore());
      const j1 = await joinFrom(c, P, [a]);
      await SR.sendJoin(lost(c), j1).catch(() => {});
      const j2 = await joinAgain(c, Q);
      assert.ok(!insOf(j2.createHex).some((k) => k.startsWith(payout.txid + ':')) && spendsAll(j2.authHex, [`${a.txid}:${a.vout}`]),
        'the join again spends the family\'s coin, never the payout');
      await SR.sendJoin(c, j2);
      await mined([j2.authTxid, j2.createTxid], 'mined');
      await leave('left after one-rule case 4');
      // A stranger's payment to the staking address, not in a block: never taken for a step (R7).
      const strangerPay = await strangerPaysKey(full + 2000n);
      await engine.syncFresh();
      await row(at(memStore()), 10, 'a stranger\'s payment to the staking address is not taken for a noted join (R7)');
      const vout = SR.parseTx(strangerPay.hex).outputs.findIndex((o) => o.value === full + 2000n);
      const rec = SR.__test__.buildCreate(ctxWith({}), { coinTxHex: strangerPay.hex, coinVout: vout, coinAtoms: full + 2000n, signer: P, tip: await tip(), fee: SR.feeFor(ctxWith({}), 'create') });
      const before = (await pool()).length;
      const sent = await attempt(() => SR.sendJoin(at(memStore()), { signer: P, authHex: null, authTxid: strangerPay.txid, coinVout: vout, createHex: rec.rawHex, createTxid: rec.txid, expiry: rec.expiryHeight, keyCoin: true }));
      assert.equal(sent.err, SW.joinNotFamily, 'a record spending it is not sent');
      assert.equal((await pool()).length, before, 'nothing sent');
      await mined([strangerPay.txid], '(the stranger\'s payment, mined)');
      one.payoutAndStranger = { payout: payout.txid, stranger: strangerPay.txid };
    }

    // 5. Past its last block where the rule binds; the tip taken back under it.
    if (await ruleBinds()) {
      const a = await coinOf(300_000n);
      const c = at(memStore(), { statementBlocks: 6 });
      const t0 = await tip();
      const j1 = await joinFrom(c, P, [a]);
      await SR.sendJoin(elsewhere(c), j1);
      while ((await tip()) <= j1.expiry) await produce();
      await row(c, 6, `past its expiry ${j1.expiry}: not included in time, Join again`);
      await seq.call('invalidateblock', [await seq.call('getblockhash', [t0 + 1])]);
      assert.equal(await tip(), t0, 'the tip taken back under its expiry');
      await nudge();
      await row(c, 9, 'the family is live again');
      const j2 = await joinAgain(c, Q);
      assert.ok(spendsAll(j2.authHex, [`${a.txid}:${a.vout}`]), 'the join again spends the same coin: it conflicts');
      await blockRefuses([j1.authHex, j1.createHex, j2.authHex], /bad-txns-inputs-missingorspent|conflict|duplicate/, 'the earlier join and the join again in one block');
      await SR.sendJoin(c, j2);
      await minedAgain([j2.authTxid, j2.createTxid], 'the join again, mined');
      await leave('left after one-rule case 5');
      await blockRefuses([j1.authHex, j1.createHex], /bad-txns-inputs-missingorspent/, 'the earlier join forced, within its expiry');
      one.pastExpiryThenBack = { first: j1.createTxid, expiry: j1.expiry, again: j2.createTxid };
    } else log('  (the rule does not bind at this tip: the expiry case runs with the rule from block 1)');

    // 6. The way out in a block ends the family; that block replaced: live again. While a step is held
    //    where the wallet cannot see it, the way out is refused as a conflict (R5's sentence).
    {
      const a = await coinOf(300_000n);
      const c = at(memStore());
      const j1 = await joinFrom(c, P, [a]);
      await SR.sendJoin(lost(c), j1).catch(() => {});
      await engine.syncFresh();
      const drain = await wayOut();
      const blk = await mined([drain], 'all tSEQ to this wallet\'s own address (the way out)');
      await row(c, 10, 'the family ended by the way out');
      assert.deepEqual(SR.takeNotice(c).map((n) => n.kind), ['used'], 'said once: its coins were used by another payment');
      await seq.call('invalidateblock', [await seq.call('getblockhash', [blk.height])]);
      const st = await row(c, 9, 'that block replaced: live again');
      assert.ok((st.withdrawn || []).includes(st.family.id) && SR.takeWithdrawn(c).includes(st.family.id), 'its sentence withdrawn');
      await nudge(); await produce(); await engine.syncFresh();
      await row(c, 10, 'the way out mined again');
      // Held at this node, its answer lost, the explorer not showing it: the way out spends its coin.
      const b = await coinOf(300_000n);
      const c2 = at(memStore());
      const j2 = await joinFrom(c2, P, [b]);
      shim.hideTx(j2.authTxid);
      await SR.sendJoin({ ...c2, broadcast: async (h) => { await seq.call('sendrawtransaction', [h]).catch(() => {}); throw new TypeError('Failed to fetch'); } }, j2).catch(() => {});
      assert.ok((await pool()).includes(j2.authTxid), 'its payment held at this node, the explorer not showing it');
      await row(c2, 9, 'the network has not shown this join');
      await engine.syncFresh();
      const refused = await attempt(() => wayOut());
      log('  the node\'s answer to the way out: ' + refused.err);
      const { explorerWords } = await import(pathToFileURL(path.join(ROOT, 'src/stake-texts.js')).href);
      assert.equal(SR.answerClass(new Error(explorerWords(refused.err))).kind, 'conflict', 'the way out is refused as a conflict: R5\'s sentence on the popup');
      shim.hideTx(j2.authTxid, false);
      await mined([j2.authTxid], '(the held payment, mined)');
      await row(c2, 7, 'its payment in a block, its record nowhere');
      await engine.syncFresh();
      const out = await wayOut();
      await mined([out], 'all tSEQ to itself');
      await row(c2, 10, 'that family ended by it');
      one.wayOut = { drain, refused: refused.err, out };
    }

    // 7 and 8. A join again while the earlier record is held at this node, not shown by the explorer.
    {
      const a = await coinOf(300_000n);
      const c = at(memStore());
      const j1 = await joinFrom(c, P, [a]);
      await SR.sendJoin(c, j1);
      shim.hideTx(j1.authTxid); shim.hideTx(j1.createTxid);
      await row(c, 9, 'accepted, not shown by the explorer: the network has not shown this join');
      const j2 = await joinAgain(c, Q);
      const e = await attempt(() => SR.sendJoin(c, j2));
      assert.equal(e.err, SW.earlierHeld, 'refused: R5\'s sentence');
      assert.equal((await SR.stakingState(c)).answer, SW.earlierHeld, 'said on the card until the next block');
      shim.hideTx(j1.authTxid, false); shim.hideTx(j1.createTxid, false);
      await row(c, 5, 'once the explorer shows it: joining, waiting for a block');
      await mined([j1.authTxid, j1.createTxid], 'the earlier one, mined');
      await row(c, 4, 'in the pool');
      await blockRefuses(j2.authTxid === j1.authTxid ? [j2.createHex] : [j2.authHex, j2.createHex], /bad-txns-inputs-missingorspent/, 'the join again, forced');
      await leave('left after one-rule case 7');
      one.heldThenAgain = { answer: e.err };
    }

    // 10. A second device that sees the first one's payment in the mempool joins by spending its coin.
    {
      const a = await coinOf(300_000n);
      const c1 = at(memStore());
      const j1 = await joinFrom(c1, P, [a]);
      await engine.broadcastOwnHex(j1.authHex);
      await row(c1, 8, 'this device: its payment waits, its record shown nowhere');
      const c2 = at(memStore());
      const st = await SR.stakingState(c2);
      assert.ok(st.row === 8 && st.family.source.coin && st.family.source.coin.txid === j1.authTxid, 'the other device: taken for a noted join (R7), row ' + st.row);
      const j2 = await SR.executeJoin(c2, await SR.planJoin(c2, Q, { family: st.family }));
      assert.ok(insOf(j2.createHex)[0] === `${j1.authTxid}:${st.family.source.coin.vout}` && !j2.authHex, 'it joins by spending that payment\'s coin, paying nothing more');
      await SR.sendJoin(c2, j2);
      await mined([j1.authTxid, j2.createTxid], 'mined');
      await leave('left after one-rule case 10');
      await blockRefuses([j1.createHex], /bad-txns-inputs-missingorspent/, 'the first device\'s record, forced');
      one.secondDevice = { payment: j1.authTxid, record: j2.createTxid };
    }

    // 11. R1: nothing is sent unless its note is written and matches the signed bytes.
    {
      const a = await coinOf(300_000n);
      const j = await joinFrom(at(memStore()), P, [a]);
      const before = (await pool()).length;
      const differs = await attempt(() => SR.sendJoin(at(memStore()), { ...j, createTxid: j.authTxid }));
      assert.equal(differs.err, SW.signedDiffers, 'a record whose id is not its bytes\'');
      const broken = memStore(); broken.setItem = () => { throw new Error('quota'); };
      const noted = await attempt(() => SR.sendJoin(at(broken), j));
      assert.equal(noted.err, SW.noteFailed, 'a note that cannot be written');
      assert.equal((await pool()).length, before, 'nothing sent');
      one.noteChecks = { differs: differs.err, noted: noted.err };
    }

    // 12. A move again and a leave again: the loser forced after the winner.
    {
      const c = at(memStore());
      const j = await SR.prepareJoin(c, P);
      await SR.sendJoin(c, j);
      await mined([j.authTxid, j.createTxid], 'in pool P');
      let st = await row(c, 4, 'in pool P');
      const mp = SR.planMove(c, st.record, Q), m1 = await SR.executeMove(c, mp, st.record);
      assert.ok(SR.parseTx(m1.rawHex).inputs.every((x) => x.sequence < 0xfffffffe), 'a move the extension builds signals replacement');
      await SR.sendMove(elsewhere(c), m1, mp);
      st = await row(c, 3, 'a move taken elsewhere, shown nowhere: Move again, Leave');
      await produce();
      const mp2 = SR.planMove(c, st.record, Q), m2 = await SR.executeMove(c, mp2, st.record);
      assert.notEqual(m2.txid, m1.txid, 'the move again, built a block later');
      await SR.sendMove(c, m2, mp2);
      await mined([m2.txid], 'the move again, mined');
      await blockRefuses([m1.rawHex], /bad-txns-inputs-missingorspent/, 'the first move, forced after');
      st = await row(c, 4, 'in pool Q');
      const lp = SR.planLeave(c, st.record), l1 = await SR.executeLeave(c, lp, st.record, own());
      assert.ok(SR.parseTx(l1.rawHex).inputs.every((x) => x.sequence < 0xfffffffe), 'a leave the extension builds signals replacement');
      await SR.sendLeave(elsewhere(c), l1, lp);
      st = await row(c, 3, 'a leave taken elsewhere, shown nowhere: Leave again, Move');
      await produce();
      const lp2 = SR.planLeave(c, st.record), l2 = await SR.executeLeave(c, lp2, st.record, own());
      await SR.sendLeave(c, l2, lp2);
      await row(c, 2, 'the leave again in the mempool: leaving, waiting for a block');
      await mined([l2.txid], 'the leave again, mined');
      await blockRefuses([l1.rawHex], /bad-txns-inputs-missingorspent/, 'the first leave, forced after');
      engine.forgetOwnTx(l1.txid); engine.forgetOwnTx(m1.txid); await engine.syncFresh();
      await row(c, 10, 'not in a pool');
      one.moveLeaveAgain = { move: m2.txid, leave: l2.txid };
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
