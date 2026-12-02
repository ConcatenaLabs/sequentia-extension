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

const results = { mode: MODE, rule: KNOWS_AUTH ? `from block ${AUTH_HEIGHT}` : 'none', txs: {}, refusals: {}, sizes: {} };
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
  await mined([txid], 'bond');
  await engine.syncFresh();
}

const keyOf = async () => {
  const { secp256k1 } = await import(pathToFileURL(path.join(ROOT, 'vendor/btc.js')).href);
  return [...secp256k1.getPublicKey(secp256k1.utils.randomSecretKey(), true)].map((x) => x.toString(16).padStart(2, '0')).join('');
};
const P = await keyOf(), Q = await keyOf(), R = await keyOf();
const delegationOf = async () => (await seq.call('getdelegationinfo'))[controller] ?? null;
const forgetHints = () => chrome.storage.local.remove('seq.staking.signerHints');
const pendingKey = `${SR.PENDING_JOIN_KEY}.${controller}`;
const stored = () => JSON.parse(globalThis.localStorage.getItem(pendingKey) || 'null');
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
const attempt = async (f) => { try { return { ok: await f() }; } catch (e) { return { err: String(e && e.message || e) }; } };

// ---- overview before ---------------------------------------------------------
{
  const o = await ui('stakingOverview');
  assert.equal(o.supported, true);
  assert.equal(o.delegation, null);
  assert.equal(o.stakerKey, controller);
  assert.equal(o.waiting, '0');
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

  // ---- a join whose record is refused, finished from its payment ---------------
  // Where the released join left its payment at the key, this join spends that
  // coin (its only broadcast is the record); otherwise it pays the key first.
  const o0 = await ui('stakingOverview');
  const coinFirst = o0.waiting !== '0';
  if (old && await ruleBinds()) assert.equal(o0.waiting, '100520', 'the released join\'s payment is shown as waiting');
  shim.failNextPost(coinFirst ? 1 : 2, 'transient');   // the record's POST never reaches the node
  let err = null;
  try { await joinVia(P); } catch (e) { err = e; }
  // The popup is told the join is kept and finished by itself, never "Failed".
  assert.ok(err && err.message === staking.JOIN_KEPT, String(err && err.message));
  const paid = stored().authTxid;
  if (coinFirst) assert.equal(paid, releasedCoin.txid, 'the join spends the coin the released join left');
  results.refusals.recordRefusedOnce = err.message;
  log('record refused once (forced by the shim); the join is kept, payment', paid);
  // Joining again replaces the kept join with one spending the same coin: nothing
  // more is paid.
  const r = await joinVia(P);
  assert.equal(r.keyCoin, true, 'the second join spends the coin the first one paid');
  assert.equal(r.authorizationTxid, paid);
  assert.equal(stored().createTxid, r.txid, 'the kept join is the new one');
  const create = await measure(r.txid, 'join record');
  assert.deepEqual(create.vin.map((i) => i.txid), [paid]);
  const blk = await mined(coinFirst ? [r.txid] : [paid, r.txid], 'join (again, from the same coin)');
  results.txs.join = { authorization: paid, record: r.txid, block: blk.height, replaced: true, spentReleasedCoin: coinFirst };
  joinBlock = blk.height;
  await ui('stakingOverview');      // clears the stored join once it reads confirmed
  assert.equal(stored(), null, 'the finished join is no longer kept');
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
  assert.ok(err && /could not read the chain height/.test(err.message), String(err && err.message));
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

  // ---- a stored join past its statement's expiry -------------------------------
  {
    const short = ctxWith({ statementBlocks: 3 });
    const p = await SR.prepareJoin(short, Q);
    shim.failNextPost(2, 'transient');          // the payment goes, the record never reaches the node
    await assert.rejects(SR.commitJoin(short, p));
    await mined([p.authTxid], 'expiring join: payment');
    const coinAtoms = BigInt(stored().coinAtoms);
    while ((await seq.call('getblockcount')) < p.expiry) await produce();
    assert.equal(await seq.call('getblockcount'), p.expiry, 'the next block is past the statement');
    if (await ruleBinds()) {
      await mempoolRefuses(p.createHex, /^bad-record-auth-expired$/, 'stored join past its expiry');
      await blockRefuses([p.createHex], /bad-record-auth-expired/, 'stored join past its expiry');
    } else {
      results.refusals['stored join past its expiry'] = 'not refused: the rule does not bind';
    }
    const o = await ui('stakingOverview');      // the extension's own resume
    assert.equal(o.joined, 'rebuilt');
    const again = stored();
    assert.notEqual(again.createTxid, p.createTxid);
    assert.ok(again.expiry > p.expiry);
    const t = await measure(again.createTxid, 'join record, rebuilt');
    assert.deepEqual(t.vin.map((i) => i.txid), [p.authTxid], 'the rebuilt join spends the coin paid');
    const recordOut = t.vout.find((o2) => o2.scriptPubKey.type !== 'fee' && o2.scriptPubKey.type !== 'nulldata');
    const fee = BigInt(results.sizes['join record, rebuilt'].fee);
    assert.equal(BigInt(Math.round(recordOut.value * COIN)) + fee, coinAtoms, 'record + fee = the coin paid');
    await mined([again.createTxid], 'expired join, rebuilt');
    assert.equal(await delegationOf(), Q);
    results.txs.expiredJoin = { payment: p.authTxid, expired: p.createTxid, expiry: p.expiry, rebuilt: again.createTxid,
                                newExpiry: again.expiry, coinAtoms: coinAtoms.toString(), fee: fee.toString() };
    await ui('stakingOverview');
    assert.equal(stored(), null);
    await leave('leave 3');
  }

  // ---- a lost join: its coin at the key spent by the next join ---------------------
  {
    const ctx = staking.stakeCtx();
    const p = await SR.prepareJoin(ctx, R);
    shim.failNextPost(2, 'transient');
    await assert.rejects(SR.commitJoin(ctx, p));
    await mined([p.authTxid], 'lost join: payment');
    globalThis.localStorage.removeItem(pendingKey);       // the extension's storage, cleared
    const o = await ui('stakingOverview');
    assert.equal(o.joined, 'none');
    assert.equal(o.waiting, String(p.coinAtoms), 'the coin is shown as waiting');
    const balBefore = await balanceSeq();
    const r = await joinVia(R);
    assert.equal(r.keyCoin, true);
    assert.equal(r.authorizationTxid, p.authTxid, 'the next join spends that coin');
    const t = await measure(r.txid, 'join record, from a waiting coin');
    await mined([r.txid], 'join from a waiting coin');
    assert.equal(await delegationOf(), R);
    assert.equal(await balanceSeq(), balBefore, 'nothing more is paid');
    assert.equal(BigInt(r.recordAtoms) + BigInt(r.feeAtoms), BigInt(p.coinAtoms));
    results.txs.lostJoin = { coin: p.authTxid, coinAtoms: String(p.coinAtoms), record: r.txid, fee: r.feeAtoms };
    void t;
    await leave('leave 4');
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
    const keyCoin = await SR.joinableKeyCoin(at);
    assert.equal(keyCoin.txid, coin.txid);
    const p = await SR.prepareJoin(at, P, { keyCoin });
    await SR.commitJoin(at, p);
    await measure(p.createTxid, 'join record at the floor rate');
    await mined([p.createTxid], 'join at the floor rate');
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
  // ---- F: fees at tSEQ's rate on the node, 4 and 12 times lower and at 4,000,000 ----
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

  // ---- C: a moved membership, no hint, its pool off the board: shown and left ----
  {
    const j = await joinVia(P);
    await mined(j.keyCoin ? [j.txid] : [j.authorizationTxid, j.txid], 'C: join');
    await ui('stakingOverview');
    const mv = await spendVia(R);
    await mined([mv.txid], 'C: move to a pool off the board');
    await forgetHints();                                  // a restore, or a move made in another wallet
    assert.equal(pools.pools.length, 0, 'R is not on the board');
    const o = await ui('stakingOverview');
    assert.ok(o.delegation && o.delegation.signer === R && o.delegation.confirmed, 'the overview finds the moved membership: ' + JSON.stringify(o.delegation));
    const staked = await staking.stakedSum({ maxAgeMs: 0 });
    assert.ok(BigInt(staked.delegation) > 0n, 'the balance counts it');
    const lv = await spendVia(null);
    assert.equal(lv.review.from, R);
    await mined([lv.txid], 'C: leave the moved membership');
    assert.equal(await delegationOf(), null);
    results.moved = { found: R.slice(0, 8), staked: staked.delegation, left: lv.txid };
  }

  // ---- the runs nobody had made (SA5c): each through the worker, the node's answer as evidence ----
  results.runs = {};
  const mempoolNow = () => seq.call('getrawmempool');
  const OTHER = 'legal winner thank year wave sausage worth useful legal winner thank yellow';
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
  // The coins a join's payment was planned on are spent while its review is open (N1): nothing
  // is sent, and the review comes again; no join is kept.
  {
    const rv = await ui('stakeJoinReview', { signer: P });
    assert.ok(!rv.keyCoin, 'a join that pays');
    const bal = await balanceSeq();
    const pset = await engine.withWollet(async () => engine.getNetwork().txBuilder()
      .addLbtcRecipient(new lwk.Address(engine.currentAddress(true).address), bal - 100_000_000n).feeRate(2000).finish(engine.getWollet()).toString());
    const spent = (await engine.broadcastRaw({ psetB64: await engine.signPset(pset) })).txid;
    const r = await attempt(() => ui('stakeRecordConfirm', { id: rv.id, shown: shownOf(rv) }));
    assert.equal(r.err, SR.STEP_CHANGED);
    assert.deepEqual(await mempoolNow(), [spent], 'only the other send');
    assert.equal(stored(), null, 'nothing kept');
    await mined([spent], 'the send that spent the planned coins');
    results.runs.coinsSpent = r.err;
  }
  // The worker stops between a join's two transactions: the payment went, the record never
  // reached the node; a restarted worker finishes the join from what was kept, paying nothing more.
  {
    const bal0 = await balanceSeq();
    shim.failNextPost(2, 'transient');
    const r = await attempt(() => joinVia(P));
    assert.equal(r.err, staking.JOIN_KEPT);
    const kept = stored();
    assert.deepEqual(await mempoolNow(), [kept.authTxid], 'the payment only');
    const restarted = await import(pathToFileURL(path.join(ROOT, 'src/staking.js')).href + '?worker=4');
    const did = await restarted.resumeJoin();
    assert.equal(did, 'rebroadcast');
    const mp = await mempoolNow();
    assert.deepEqual(mp.sort(), [kept.authTxid, kept.createTxid].sort());
    await mined(mp, 'the kept join, finished by a restarted worker');
    assert.equal(await delegationOf(), P);
    await ui('stakingOverview');
    const spentAll = bal0 - await balanceSeq();
    assert.equal(spentAll, BigInt(kept.coinAtoms) + BigInt((await seq.call('getrawtransaction', [kept.authTxid, 1])).vout
      .filter((o) => o.scriptPubKey.type === 'fee').reduce((a, o) => a + Math.round(o.value * COIN), 0)), 'paid once');
    results.runs.workerStopped = { kept: r.err, resumed: did };
    await leave('leave after the restarted worker');
  }

  // No staking step, and no resend of a kept join, before this worker's first read of today's
  // fees; a read that fails is not a read (decision 2, N2).
  {
    shim.failFeeRates(true);
    const fresh = await import(pathToFileURL(path.join(ROOT, 'src/staking.js')).href + '?worker=5');
    const review = await attempt(() => fresh.prepareJoinReview(P));
    const state = fresh.ratesState();
    shim.failNextPost(2, 'transient');
    const kept = await attempt(() => joinVia(P));          // the main worker has read its rates
    assert.equal(kept.err, staking.JOIN_KEPT);
    const resumed = await fresh.resumeJoin();
    const mp = await mempoolNow();
    shim.failFeeRates(false);
    assert.equal(review.err, SR.RATES_NOT_READ);
    assert.deepEqual(state, { read: false, failed: true });
    assert.equal(resumed, 'no-rates', 'a kept join is not sent before the rates are read');
    assert.deepEqual(mp, [stored().authTxid], 'the payment only: the record waits');
    const after = await fresh.resumeJoin();                 // the read succeeds now
    assert.equal(after, 'rebroadcast');
    await mined(await mempoolNow(), 'the kept join, once the rates were read');
    assert.equal(await delegationOf(), P);
    await ui('stakingOverview');
    results.runs.noRates = { review: review.err, resume: resumed, then: after };
    await leave('leave after the rates run');
  }
  // A join the network refuses says so in plain words, with nothing kept (decision 8, N1).
  {
    shim.failNextPost(1);                                  // the payment, refused as the node refuses
    const r = await attempt(() => joinVia(P));
    assert.equal(r.err, SR.REFUSED_OTHER);
    assert.equal(stored(), null, 'not kept: it cannot be finished');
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
  // Decision 7: a join whose record waits (kept out of blocks here), retired after a day; the
  // next Join replaces that record from the same coin, and its review says what it replaces.
  {
    const first = await joinVia(P);
    const kept = stored();
    await seq.call('prioritisetransaction', [first.txid, 0, -100_000_000]);   // the record waits
    const blk = await produce();
    assert.ok(!blk.txids.includes(first.txid), 'the record is not mined');
    if (!first.keyCoin) assert.ok(blk.txids.includes(kept.authTxid), 'its payment is');
    const real = Date.now; Date.now = () => real() + SR.JOIN_MAX_AGE_MS + 60_000;
    try {
      assert.equal(await staking.resumeJoin(), 'retired');
      const rv = await ui('stakeJoinReview', { signer: Q });
      assert.ok(rv.replaces && rv.replaces.txid === first.txid, 'the review names the record it replaces: ' + JSON.stringify(rv.replaces));
      assert.equal(rv.coin.split(':')[0], kept.authTxid, 'from the same coin: its payment\'s');
      const r = await ui('stakeRecordConfirm', { id: rv.id, shown: shownOf(rv) });
      const mp = await mempoolNow();
      assert.ok(!mp.includes(first.txid), 'the waiting record is replaced');
      await mined([r.txid], 'the join that replaced the waiting record');
      assert.equal(await delegationOf(), Q);
      results.runs.replaces = { waiting: first.txid, replacedBy: r.txid, fee: rv.fee, row: rv.replaces.signer === P ? 'names the pool' : 'no pool' };
    } finally { Date.now = real; }
    await ui('stakingOverview');
    await leave('leave after the replacement');
  }

  // ---- A: a confirm acts only on the review its card showed ----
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

  // ---- D: a confirm after the wallet locked sends nothing ----
  {
    const j = await joinVia(P);
    await mined(j.keyCoin ? [j.txid] : [j.authorizationTxid, j.txid], 'D: join');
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
}

console.log(JSON.stringify(results, (k, v) => (typeof v === 'bigint' ? v.toString() : v), 2));

await shim.close();
await stopNode(seq);
await stopNode(parent);
if (process.env.KEEP !== '1') fs.rmSync(WORK, { recursive: true, force: true });
log('OK', MODE);
process.exit(0);
