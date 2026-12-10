// Max of the Send screen (developer mode) against a private sequentiad chain, through the service
// worker's own message handlers, the node relaying under its default policy.
//
//   SEQUENTIAD=/path/to/sequentiad [PORT_MIN=a PORT_MAX=b] node test/regtest/send-max.mjs
//
// Max of tSEQ with its fee in tSEQ, to an address in the clear, is the kit's drain of the tSEQ coins
// in a block and the change of the wallet's own sends: they all go in and one explicit output comes
// out, nothing left, whether the wallet holds one coin, several, a confidential one among them, or
// only its own change right after a send. Someone else's payment not in a block yet is left out.
// Max of an asset that is not the fee's is its balance. The way out of a join's wait, all of the
// wallet's tSEQ to its own address, is the same drain through either mode's Send review.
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

const EXE = process.env.SEQUENTIAD;
if (!EXE) { console.error('set SEQUENTIAD to a sequentiad binary'); process.exit(2); }
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const WORK = process.env.REGTEST_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'ext-send-max-'));
const MNEMONIC = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const COIN = 100_000_000;
const UNBONDING = 5;
const PARENT_GENESIS = '0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206';
const log = (...a) => console.log('[send-max]', ...a);
const attempt = async (f) => { try { return { ok: await f() }; } catch (e) { return { err: String(e && e.message || e) }; } };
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

const forkHeight = null;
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

const results = { runs: {} };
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
await engine.openFromPhrase(MNEMONIC);
await engine.syncFresh();
const walletAddr = engine.currentAddress(false).address;
log('wallet', walletAddr);

// A second wallet of another phrase, the payer of the arriving case, read through the kit alone.
const payer = (() => {
  const net = engine.getNetwork();
  const s = new lwk.Signer(new lwk.Mnemonic('legal winner thank year wave sausage worth useful legal winner thank yellow'), net);
  const w = new lwk.Wollet(net, s.wpkhSlip77Descriptor());
  const c = new lwk.EsploraClient(net, config.ESPLORA, false, 1, false);
  return { s, w, c, async sync() { const u = await c.fullScan(w); if (u) w.applyUpdate(u); } };
})();
const payerAddr = payer.w.address(0).address().toUnconfidential().toString();
{
  const g = await seq.call('getblock', [genesisHash, 2]);
  let src = null;
  for (const tx of g.tx) for (const o of tx.vout) if (o.scriptPubKey.hex === '51' && o.value > 0) src = { txid: tx.txid, vout: o.n, value: o.value };
  assert.ok(src, 'an OP_TRUE genesis output');
  const opTrue = (await seq.call('decodescript', ['51'])).segwit.address;
  const raw = await seq.call('createrawtransaction', [[{ txid: src.txid, vout: src.vout }],
    [{ [walletAddr]: 1000 }, { [payerAddr]: 100 }, { [opTrue]: Number((src.value - 1100 - 0.001).toFixed(8)) }, { fee: 0.001 }]]);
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

await engine.syncFresh();
const A = await import(pathToFileURL(path.join(ROOT, 'src/assets.js')).href);
await A.fetchFeeRates();   // today's rates, as the popup reads them before a send

// ---- what Max does, and what the send it fills does on the chain ---------------------------------
const own = walletAddr;
const coinsOf = (hex) => engine.spendableCoins().filter((u) => u.unblinded().asset().toString() === hex);
const isConf = (u) => { try { return u.unblinded().isExplicit && !u.unblinded().isExplicit(); } catch { return false; } };
async function maxThenSend(what, { asset, addr, feeAsset }, parents = []) {
  await engine.syncFresh();
  const before = coinsOf(asset);
  const fig = await ui('sendFigures', { asset });
  const m = await ui('sendMax', { asset, addr, feeAssetHex: feeAsset });
  // The popup sends the amount Max filled, marked as the drain when Max said so.
  const row = m.drain ? { addr, amtS: m.amtS, asset, drain: true } : { addr, amtS: m.amtS, asset };
  const prep = await ui('prepareSend', { rows: [row], feeAsset });
  assert.equal(prep.review.rows[0].atoms, m.atoms, `${what}: the review shows what Max filled`);
  const { txid } = await ui('confirmSend', { id: prep.id, kind: prep.kind });
  const t = await seq.call('getrawtransaction', [txid, 1]);
  await mined([...parents, txid], what);
  await engine.syncFresh();
  const outs = payingOutputs(t.vout);
  const fee = t.vout.filter((o) => o.scriptPubKey.type === 'fee').reduce((n, o) => n + BigInt(Math.round(o.value * COIN)), 0n);
  const r = { txid, max: m.atoms, drain: m.drain, inputs: t.vin.length, coinsBefore: before.length, confidentialBefore: before.filter(isConf).length,
    outputs: outs.map((o) => ({ to: o.scriptPubKey.address || o.scriptPubKey.hex, value: o.value ?? null, asset: o.asset ?? null, commitment: !!o.valuecommitment })), fee: fee.toString() };
  results.runs[what] = r;
  log(what, JSON.stringify(r));
  r.figure = fig;
  return { m, t, outs, fee, before, r, fig };
}
const drainChecks = (what, x, addr) => {
  assert.equal(x.m.drain, true, `${what}: Max is the drain`);
  assert.equal(x.t.vin.length, x.before.length, `${what}: every tSEQ coin goes in`);
  assert.equal(x.outs.length, 1, `${what}: one output, no change`);
  const o = x.outs[0];
  assert.ok(!o.valuecommitment && o.asset === policyAsset && o.scriptPubKey.address === addr, `${what}: explicit, to the address`);
  assert.equal(BigInt(Math.round(o.value * COIN)), BigInt(x.m.atoms), `${what}: it pays what Max showed`);
  const sum = x.before.reduce((n, u) => n + BigInt(u.unblinded().value()), 0n);
  assert.equal(BigInt(x.m.atoms) + x.fee, sum, `${what}: all of it, less the fee`);
  assert.equal(BigInt(x.m.atoms) + x.fee, BigInt(x.fig.available), `${what}: Send's figure is what Max drains`);
  assert.equal(x.fig.arriving, '0', `${what}: nothing arriving`);
};

// One coin.
{
  assert.equal(coinsOf(policyAsset).length, 1, 'the wallet holds one tSEQ coin');
  const x = await maxThenSend('one coin', { asset: policyAsset, addr: own });
  drainChecks('one coin', x, own);
  assert.equal(coinsOf(policyAsset).length, 1);
}
// Several coins: three payments to itself in one transaction first.
{
  const rows = [10, 11, 12].map((n) => ({ addr: engine.newAddress(false).address, amtS: String(n), asset: policyAsset }));
  const p = await ui('prepareSend', { rows });
  const { txid } = await ui('confirmSend', { id: p.id, kind: p.kind });
  await mined([txid], 'three payments to itself');
  await engine.syncFresh();
  assert.equal(coinsOf(policyAsset).length, 4, 'several coins');
  const x = await maxThenSend('several coins', { asset: policyAsset, addr: own });
  drainChecks('several coins', x, own);
  assert.equal(coinsOf(policyAsset).length, 1);
}
// A confidential coin among them: a payment to its own confidential address, beside explicit coins.
{
  const p = await ui('prepareSend', { rows: [{ addr: engine.currentAddress(true).address, amtS: '25', asset: policyAsset }] });
  const { txid } = await ui('confirmSend', { id: p.id, kind: p.kind });
  await mined([txid], 'a payment to its confidential address');
  await engine.syncFresh();
  assert.ok(coinsOf(policyAsset).some(isConf), 'a confidential tSEQ coin');
  assert.ok(coinsOf(policyAsset).length >= 2, 'beside an explicit one');
  const x = await maxThenSend('a confidential coin among them', { asset: policyAsset, addr: own });
  drainChecks('a confidential coin among them', x, own);
  assert.equal(coinsOf(policyAsset).length, 1, 'nothing left but the one coin');
  assert.equal(coinsOf(policyAsset).filter(isConf).length, 0, 'and it is explicit');
}
// Right after its own send: every tSEQ coin is that send's change, not in a block yet. Max drains it.
{
  await engine.syncFresh();
  const p = await ui('prepareSend', { rows: [{ addr: payerAddr, amtS: '3', asset: policyAsset }] });
  const { txid: sent } = await ui('confirmSend', { id: p.id, kind: p.kind });
  await engine.syncFresh();
  const coins = coinsOf(policyAsset);
  assert.ok(coins.length >= 1 && coins.every((u) => u.height() == null && u.outpoint().txid().toString() === sent), 'all of it is the own send\'s change');
  const x = await maxThenSend('right after its own send', { asset: policyAsset, addr: own }, [sent]);
  drainChecks('right after its own send', x, own);
}
// One coin in a block beside the change of its own send not in a block yet: both drained.
{
  const rows = [5, 6].map((n) => ({ addr: engine.newAddress(false).address, amtS: String(n), asset: policyAsset }));
  const p0 = await ui('prepareSend', { rows });
  const { txid: t0 } = await ui('confirmSend', { id: p0.id, kind: p0.kind });
  await mined([t0], 'two coins and a change');
  await engine.syncFresh();
  // A small send that leaves one coin in a block untouched: its coins are handed over by hand.
  const big = coinsOf(policyAsset).sort((a, b) => Number(BigInt(b.unblinded().value()) - BigInt(a.unblinded().value())))[0];
  const pset = await engine.withWollet(async () => engine.getNetwork().txBuilder().setWalletUtxos([big.outpoint()])
    .addExplicitRecipient(new lwk.Address(payerAddr), BigInt(COIN), new lwk.AssetId(policyAsset)).feeRate(2000).finish(engine.getWollet()).toString());
  const { txid: sent } = await engine.broadcastRaw({ psetB64: await engine.signPset(pset) });
  await engine.syncFresh();
  const coins = coinsOf(policyAsset);
  assert.ok(coins.some((u) => u.height() != null) && coins.some((u) => u.height() == null && u.outpoint().txid().toString() === sent), 'a coin in a block beside the own send\'s change');
  const x = await maxThenSend('a coin in a block beside its own change', { asset: policyAsset, addr: own }, [sent]);
  drainChecks('a coin in a block beside its own change', x, own);
}
// Someone else's payment arriving, not in a block: Send's figure and the drain leave it out, and
// Send says it as arriving.
{
  await payer.sync();
  const pset = engine.getNetwork().txBuilder().addExplicitRecipient(new lwk.Address(own), 5n * BigInt(COIN), new lwk.AssetId(policyAsset)).feeRate(2000).finish(payer.w);
  const arriving = String(await payer.c.broadcast(payer.w.finalize(payer.s.sign(pset))));
  await engine.syncFresh();
  const coins = coinsOf(policyAsset);
  assert.ok(coins.some((u) => u.height() == null && u.outpoint().txid().toString() === arriving), 'a payment arriving');
  const inBlock = coins.filter((u) => u.height() != null);
  const sum = inBlock.reduce((n, u) => n + BigInt(u.unblinded().value()), 0n);
  const fig = await ui('sendFigures', { asset: policyAsset });
  assert.equal(fig.available, sum.toString(), 'Send\'s figure leaves the arriving payment out');
  assert.equal(fig.arriving, String(5n * BigInt(COIN)), 'and says it as arriving');
  const m = await ui('sendMax', { asset: policyAsset, addr: own });
  assert.equal(m.drain, true, 'the drain, of the coins in a block');
  const prep = await ui('prepareSend', { rows: [{ addr: own, amtS: m.amtS, asset: policyAsset, drain: true }] });
  assert.equal(prep.review.rows[0].atoms, m.atoms, 'the review shows what Max filled');
  const { txid } = await ui('confirmSend', { id: prep.id, kind: prep.kind });
  const t = await seq.call('getrawtransaction', [txid, 1]);
  assert.ok(!t.vin.some((v) => v.txid === arriving), 'the arriving payment is left out');
  assert.equal(t.vin.length, inBlock.length, 'every coin in a block goes in');
  const outs = payingOutputs(t.vout);
  const fee = t.vout.filter((o) => o.scriptPubKey.type === 'fee').reduce((n, o) => n + BigInt(Math.round(o.value * COIN)), 0n);
  assert.ok(outs.length === 1 && !outs[0].valuecommitment && outs[0].scriptPubKey.address === own, 'one explicit output, no change');
  assert.equal(BigInt(Math.round(outs[0].value * COIN)), BigInt(m.atoms), 'it pays what Max showed');
  assert.equal(BigInt(m.atoms) + fee, sum, 'all that is in a block, less the fee');
  await mined([arriving, txid], 'the arriving payment and the drain of what was in a block');
  await engine.syncFresh();
  assert.equal(coinsOf(policyAsset).length, 2, 'the drained coin and the arrived one');
  results.runs['a payment arriving'] = { arriving, max: m.atoms, inBlock: sum.toString(), figure: fig, drain: m.drain, inputs: t.vin.length, txid };
  log('a payment arriving', JSON.stringify(results.runs['a payment arriving']));
}
// A coin from a transaction with one input of someone else's, not in a block: not the wallet's own
// change (the other side can still replace it), so Send's figure, Max and the staking module's
// spendsOnlyOwn leave it out; a payment of the wallet's own coins alone is counted at once.
{
  await engine.syncFresh(); await payer.sync();
  const mine = engine.getWollet().utxos().find((u) => u.height() != null && u.unblinded().asset().toString() === policyAsset);
  const theirs = payer.w.utxos().find((u) => u.height() != null && u.unblinded().asset().toString() === policyAsset);
  assert.ok(mine && theirs, 'a coin of each, in a block');
  const v = BigInt(mine.unblinded().value()) + BigInt(theirs.unblinded().value());
  const to = engine.newAddress(false).address;
  const fee = 2000n;
  const b64 = await seq.call('createpsbt', [[
    { txid: mine.outpoint().txid().toString(), vout: mine.outpoint().vout() },
    { txid: theirs.outpoint().txid().toString(), vout: theirs.outpoint().vout() }],
    [{ [to]: Number(v - fee) / COIN }, { fee: Number(fee) / COIN }]]);
  // The coins' outputs from the chain (witness utxo), so each signer recognises its own input.
  const filled = await seq.call('utxoupdatepsbt', [b64]);
  const mineDetailed = new lwk.Pset(filled);
  await engine.withWollet(async () => mineDetailed.addDetails(engine.getWollet()));
  // Signed by a plain signer of this wallet's phrase: making the joint payment is the test's, not the
  // wallet's own signing path, which is not what this case is about.
  const ours = new lwk.Signer(new lwk.Mnemonic(MNEMONIC), engine.getNetwork()).sign(mineDetailed);
  const other = new lwk.Pset(filled); other.addDetails(payer.w);
  ours.combine(payer.s.sign(other));
  let hex;
  try { hex = engine.getWollet().finalize(ours).extractTx().toString(); }
  catch { hex = (await seq.call('finalizepsbt', [ours.toString()])).hex; }
  const joint = await seq.call('sendrawtransaction', [hex]);
  await engine.syncFresh();
  const out = engine.spendableCoins().find((u) => u.outpoint().txid().toString() === joint);
  assert.ok(out && out.height() == null, 'the wallet holds its coin, not in a block');
  assert.equal(engine.ownUnconfirmed()(joint), false, 'not the wallet\'s own: one input is someone else\'s');
  const fig = await ui('sendFigures', { asset: policyAsset });
  assert.equal(BigInt(fig.arriving), BigInt(out.unblinded().value()), 'Send says it as arriving, in no figure that can be spent');
  const m = await ui('sendMax', { asset: policyAsset, addr: own });
  const prep = await ui('prepareSend', { rows: [{ addr: own, amtS: m.amtS, asset: policyAsset, drain: true }] });
  const { txid } = await ui('confirmSend', { id: prep.id, kind: prep.kind });
  const t = await seq.call('getrawtransaction', [txid, 1]);
  assert.ok(!t.vin.some((x) => x.txid === joint), 'Max leaves it out');
  await mined([joint, txid], 'the joint payment and Max');
  results.runs['a stranger\'s input'] = { joint, figure: fig, max: m.atoms, maxInputs: t.vin.length };
  log('a stranger\'s input', JSON.stringify(results.runs['a stranger\'s input']));
}
// An own payment a node holds while the explorer lags behind it. Once the explorer has not had it at
// two reads a minute apart, the wallet drops it from its list of own sends, and from the next scan
// that brings anything new its coins read as the explorer shows them. A
// later send of those coins is refused by the node that holds the first (a conflict): nothing is sent,
// the person reads the refusal, and once the explorer shows the first payment the wallet reads it
// again. Nothing is lost: the first payment stands, and the balance is what it would have been.
{
  await engine.syncFresh();
  const before = BigInt(((await engine.balances()).seq || {})[policyAsset] || '0');
  const p = await ui('prepareSend', { rows: [{ addr: payerAddr, amtS: '2', asset: policyAsset }] });
  const { txid: held } = await ui('confirmSend', { id: p.id, kind: p.kind });
  assert.equal(engine.seqTxHeld(held), true, 'held by the wallet at once, before any scan');
  await engine.syncFresh();   // the scan the send starts by itself, done while the explorer shows it
  shim.hideTx(held);
  await engine.syncFresh();
  assert.equal(engine.seqTxHeld(held), true, 'one read without it: still held (one miss is not enough)');
  await engine.syncFresh();
  assert.equal(engine.seqTxHeld(held), true, 'a second read within the minute: still held');
  await new Promise((r) => setTimeout(r, 61_000));
  await engine.syncFresh();                           // a second read a minute later: out of the list
  // The next scan that brings anything new (a block, which the node is told to make without the
  // first payment, so that it still holds it unconfirmed) lets it go.
  await seq.call('prioritisetransaction', [held, 0, -100000000]);
  const emptyish = await produce();
  assert.ok(!emptyish.txids.includes(held), 'the block leaves the first payment out');
  await seq.call('prioritisetransaction', [held, 0, 100000000]);
  await engine.syncFresh();
  assert.equal(engine.seqTxHeld(held), false, 'two reads a minute apart, then a scan with something new: out of the list');
  assert.ok((await seq.call('getrawmempool')).includes(held), 'and the node still holds it unconfirmed');
  const m = await ui('sendMax', { asset: policyAsset, addr: own });
  const prep = await ui('prepareSend', { rows: [{ addr: own, amtS: m.amtS, asset: policyAsset, drain: true }] });
  const sent = await attempt(() => ui('confirmSend', { id: prep.id, kind: prep.kind }));
  const { explorerWords } = await import(pathToFileURL(path.join(ROOT, 'src/stake-texts.js')).href);
  const SRm = await import(pathToFileURL(path.join(ROOT, 'vendor/stake-records.js')).href);
  log('a later send of its coins, the node\'s answer as the popup gets it: ' + sent.err);
  assert.ok(sent.err && SRm.answerClass(new Error(explorerWords(sent.err))).kind === 'conflict', 'refused by the node that holds the first: ' + (sent.err || 'sent'));
  shim.hideTx(held, false);
  await mined([held], 'the first payment, mined');
  await engine.syncFresh();
  const after = BigInt(((await engine.balances()).seq || {})[policyAsset] || '0');
  const fee = (await seq.call('getrawtransaction', [held, 1])).vout.filter((o) => o.scriptPubKey.type === 'fee').reduce((n, o) => n + BigInt(Math.round(o.value * COIN)), 0n);
  assert.equal(before - after, 2n * BigInt(COIN) + fee, 'the first payment stands; nothing else left the wallet');
  results.runs['an own payment the explorer lags behind'] = { held, refusal: sent.err, paid: String(before - after) };
}
// An asset that is not the fee's: its balance, the fee paid in tSEQ.
{
  await engine.syncFresh();
  const pset = await engine.withWollet(async () => engine.getNetwork().txBuilder()
    .issueAsset(1_000_000n, new lwk.Address(own), 0n, null, null).feeRate(2000).finish(engine.getWollet()).toString());
  const { txid } = await engine.broadcastRaw({ psetB64: await engine.signPset(pset) });
  await mined([txid], 'issue an asset');
  const tx = await seq.call('getrawtransaction', [txid, 1]);
  const X = (tx.vin.find((v) => v.issuance) || {}).issuance?.asset;
  assert.ok(X, 'the issued asset');
  await A.saveLabel(X, { ticker: 'TXA', name: 'Test asset', precision: 2 });
  const addr = payerAddr;
  const x = await maxThenSend('an asset that is not the fee\'s', { asset: X, addr, feeAsset: policyAsset });
  assert.equal(x.m.drain, false);
  assert.equal(x.m.atoms, '1000000', 'its whole balance');
  const xo = x.outs.filter((o) => o.asset === X);
  assert.ok(xo.length === 1 && xo[0].scriptPubKey.address === addr && BigInt(Math.round(xo[0].value * COIN)) === 1_000_000n, 'all of it to the address, no change of it');
  assert.equal(coinsOf(X).length, 0, 'none of it left');
}
// All of the wallet's tSEQ to its own address (the way out of a join's wait), in either mode: the
// drain through that mode's Send review; one explicit output to the address in the clear.
for (const m of ['developer', 'user']) {
  const M = await import(pathToFileURL(path.join(ROOT, 'src/mode.js')).href);
  await M.setMode(m);
  // A confidential coin first, so the way out has one to bring back.
  const pc = await ui('prepareSend', { rows: [{ addr: engine.currentAddress(true).address, amtS: '2', asset: policyAsset }] });
  await mined([(await ui('confirmSend', { id: pc.id, kind: pc.kind })).txid], `${m}: a confidential coin`);
  await engine.syncFresh();
  const before = coinsOf(policyAsset);
  const r = await ui('sendAllHome', {});
  assert.equal(r.mode, m);
  // Default mode's confirm answers with its sentence; the payment is the one in the mempool.
  let txid;
  if (m === 'user') { await ui('default.confirmSend', { id: r.plan.id }); const mp = await seq.call('getrawmempool'); assert.equal(mp.length, 1); txid = mp[0]; }
  else txid = (await ui('confirmSend', { id: r.prep.id, kind: r.prep.kind })).txid;
  const t = await seq.call('getrawtransaction', [txid, 1]);
  const outs = payingOutputs(t.vout);
  assert.equal(t.vin.length, before.length, `${m}: every tSEQ coin goes in`);
  assert.ok(outs.length === 1 && !outs[0].valuecommitment && outs[0].scriptPubKey.address === engine.currentAddress(false).address,
    `${m}: one explicit output to its own address, the one on the Receive tab`);
  await mined([txid], `${m}: all tSEQ to its own address`);
  await engine.syncFresh();
  assert.ok(coinsOf(policyAsset).length === 1 && !isConf(coinsOf(policyAsset)[0]), `${m}: nothing left but one explicit coin`);
  results.runs[`sendAllHome ${m}`] = { txid, inputs: t.vin.length, confidentialBefore: before.filter(isConf).length, title: r.plan ? r.plan.title : null };
  log(`sendAllHome ${m}`, JSON.stringify(results.runs[`sendAllHome ${m}`]));
}
// Without an address, Max of the fee's asset says why it cannot size the fee.
{
  let err = null; try { await ui('sendMax', { asset: policyAsset, addr: '' }); } catch (e) { err = e.message; }
  assert.equal(err, 'enter the address first, so the fee can be sized');
}

fs.writeFileSync(path.join(WORK, 'send-max.json'), JSON.stringify(results, null, 2));
console.log(JSON.stringify(results, null, 2));
log('OK');
await stopNode(seq); await stopNode(parent);
process.exit(0);
