#!/usr/bin/env node
// Drives the idle-stake question in the extension's popup, in headless Chromium, on
// a private chain anchored to a regtest parent. Four wallets, each with one stake
// under the time lock a Sequentia wallet bonds with and no delegation:
//
//  A  Delegate: the question offers the producing pools, smallest first and chosen;
//     Delegate opens the join's review, the join is mined, the node lends the
//     stake to that pool, and the question is not asked again.
//  C  Take back when it unlocks: nothing is signed; once the chain's clock passes
//     the lock, the popup shows a notice when it is opened (nothing built), whose
//     button opens the take-back's review (once per opening: cancelled, it does
//     not come back until the next), and once the unbonding depth has passed, the
//     return's notice and review; each confirmed, the coins are back.
//  D  Not now: not asked again; the pool card says the stake earns nothing and
//     names the coin an earlier join left at the staking key, and Delegate
//     finishes that join with one transaction, paying nothing more.
//  B  No pool producing, lock passed: Join is disabled; Take back opens the
//     unbond's review in the question, the unbond is mined, and the claim's
//     review is shown once it can be brought back.
//  E  Take back when it unlocks, then a delegation made from another wallet of the
//     same phrase: once the lock passes, nothing is offered or signed, and the
//     choice to take it back is dropped.
//
// Only pools whose payout policy is in force are offered; a Back from the join's
// review returns to the question, and an answer is kept only once carried out.
//
// Each step is screenshotted twice: at the popup's size (380 px wide) and with the
// same page in a wide browser tab.
//
// The extension is copied into the work directory with its engine on the private
// chain's network and its unbonding depth at the chain's; the browser reaches every
// endpoint at https://sequentiatestnet.com through a stand-in box serving the
// explorer, the anchor lookup and the pool board.
//
//   CHROME=… SEQUENTIAD=… [PORT_MIN=a PORT_MAX=b] node test/regtest/idle-drive.mjs <evidence-dir> <work-dir>
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { register } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { rpcCall, startEsploraShim } from './esplora-shim.mjs';
import { payingOutputs } from './drain-outputs.mjs';
import { freePort } from './ports.mjs';
import { Browser, sleep } from '../leaves/cdp.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const { CHROME, SEQUENTIAD: EXE } = process.env;
if (!CHROME || !EXE) { console.error('set CHROME and SEQUENTIAD'); process.exit(2); }
const OUT = path.resolve(process.argv[2] || 'idle-evidence');
const WORK = path.resolve(process.argv[3] || fs.mkdtempSync('/tmp/idle-drive-'));
fs.mkdirSync(OUT, { recursive: true }); fs.mkdirSync(WORK, { recursive: true });
const logFile = path.join(OUT, 'drive.log');
fs.writeFileSync(logFile, '');
const note = (s) => { console.log(s); fs.appendFileSync(logFile, s + '\n'); };
let failures = 0;
function check(name, ok, detail) {
  note(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail !== undefined ? ': ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : ''}`);
  if (!ok) failures++;
  return ok;
}
async function until(what, fn, ms = 120000, every = 1000) {
  const t0 = Date.now();
  for (;;) {
    let v; try { v = await fn(); } catch { v = null; }
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error('timed out waiting for ' + what);
    await sleep(every);
  }
}

const COIN = 100_000_000;
const UNBONDING = 5, DEPTH = 3;
const TIME_CSV = (1 << 22) | 2532;
const PARENT_GENESIS = '0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206';
const PW = 'drive-password';

// ---- nodes ---------------------------------------------------------------------
const children = [];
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

const { secp256k1, btc } = await import(pathToFileURL(path.join(ROOT, 'vendor/btc.js')).href);
const hex = (b) => [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
const producerSk = secp256k1.utils.randomSecretKey();
const producer = { wif: btc.WIF({ wif: 0xef }).encode(producerSk), pub: hex(secp256k1.getPublicKey(producerSk, true)) };
const randomKey = () => hex(secp256k1.getPublicKey(secp256k1.utils.randomSecretKey(), true));

const parentPort = await freePort();
const parent = await startNode('parent', ['-chain=regtest'], parentPort);
const parentDescriptor = (await parent.call('getdescriptorinfo', ['raw(51)'])).descriptor;
await parent.call('generatetodescriptor', [5, parentDescriptor]);
const KNOWS_AUTH = /posstakeauthheight/.test(execFileSync(EXE, ['-help-debug'], { encoding: 'utf8' }));
const seqArgs = (extra) => [
  '-chain=elementsregtest', '-par=1', '-persistmempool=0',
  '-con_bitcoin_anchor=1', '-validateanchor=1', '-mainchainrpchost=127.0.0.1', `-mainchainrpcport=${parentPort}`,
  '-mainchainrpcuser=u', '-mainchainrpcpassword=p', `-parentgenesisblockhash=${PARENT_GENESIS}`,
  '-con_parent_chain_signblockscript=51', '-anchorpollinterval=1', '-anchorminconf=1',
  '-con_pos=1', '-posvrf=1', '-posslotinterval=1', '-signblockscript=51', '-initialfreecoins=2100000000000000',
  '-anyonecanspendaremine=0', '-con_blocksubsidy=0', '-con_connect_genesis_outputs=1', '-validatepegin=0',
  '-con_default_blinded_addresses=0', '-con_any_asset_fees=1', `-posunbonding=${UNBONDING}`, `-posunbonddepth=${DEPTH}`, '-pospayoutnotice=3',
  `-staker=${producer.pub}:${COIN}`,
  ...(KNOWS_AUTH ? ['-posstakeauthheight=1'] : []),
  ...extra,
];
const seqPort = await freePort();
let seq = await startNode('sequentia', seqArgs(['-acceptnonstdtxn=1']), seqPort);
note(`node: ${KNOWS_AUTH ? 'the statement rule binds from block 1' : 'no statement rule'}`);

let clock = 0;   // the node's mock time once the clock has been moved, else 0
async function produce() {
  await parent.call('generatetodescriptor', [1, parentDescriptor]);
  for (let i = 0; ; i++) {
    try {
      const r = await seq.call('generateposblock', [producer.wif]);
      return (await seq.call('getblock', [r.hash, 1]));
    } catch (e) {
      if (clock && /time-too-new/.test(e.message)) {
        const tipTime = (await seq.call('getblockheader', [await seq.call('getbestblockhash')])).time;
        clock = Math.max(clock, tipTime) + 3600;
        await seq.call('setmocktime', [clock]);
        continue;
      }
      if (i > 50) throw e;
      await sleep(200);
    }
  }
}
async function mined(txids, what) {
  const b = await produce();
  for (const t of txids) assert.ok(b.tx.includes(t), `${what}: ${t} is not in block ${b.height}`);
  note(`     ${what}: block ${b.height} carries ${txids.join(', ')}`);
  return b;
}

const genesisHash = await seq.call('getblockhash', [0]);
const policyAsset = (await seq.call('getsidechaininfo')).pegged_asset;
await produce();

// ---- the harness's own engine (bonds and pays as the web wallet would) -------------
const shimPort = await freePort();
const board = { block_seconds: 1, pools: [], stakers: 0, network_weight: '0' };
const shim = await startEsploraShim({ rpc: seq.rpc, port: shimPort, pools: board });
register(pathToFileURL(path.join(ROOT, 'test/regtest/loader.mjs')).href, {
  data: { base: shim.url, t4: 'http://127.0.0.1:9/', policyAsset, genesis: genesisHash, recordsV2Height: null, unbondDepth: DEPTH },
});
await import(pathToFileURL(path.join(ROOT, 'test/regtest/sw-stubs.mjs')).href);
const lwk = await import(pathToFileURL(path.join(ROOT, 'pkg/lwk_wasm.js')).href);
lwk.initSync({ module: fs.readFileSync(path.join(ROOT, 'pkg/lwk_wasm_bg.wasm')) });
const engine = await import(pathToFileURL(path.join(ROOT, 'src/engine.js')).href);
await import(pathToFileURL(path.join(ROOT, 'background.js')).href);
const staking = await import(pathToFileURL(path.join(ROOT, 'src/staking.js')).href);
const ui = globalThis.__sw.ui;   // the harness's own service worker, for E's other wallet
const { IDLE_WORDS: W } = await import(pathToFileURL(path.join(ROOT, 'vendor/idle-stake.js')).href);
const { STAKE_WORDS: SW, poolName } = await import(pathToFileURL(path.join(ROOT, 'vendor/stake-words.js')).href);
const { forbiddenIn } = await import(pathToFileURL(path.join(ROOT, 'vendor/user-trade.js')).href);

// Four wallets; their phrases stay in the work directory (a private chain, removed at the end).
const wallets = {};
for (const n of ['A', 'B', 'C', 'D', 'E']) {
  const phrase = await engine.randomMnemonic(12);
  await engine.openFromPhrase(phrase);
  wallets[n] = { phrase, address: engine.currentAddress(false).address, key: engine.stakerPublicKey() };
}
fs.writeFileSync(path.join(WORK, 'phrases.json'), JSON.stringify(Object.fromEntries(Object.entries(wallets).map(([k, v]) => [k, v.phrase]))), { mode: 0o600 });
{
  const g = await seq.call('getblock', [genesisHash, 2]);
  let src = null;
  for (const tx of g.tx) for (const o of tx.vout) if (o.scriptPubKey.hex === '51' && o.value > 0) src = { txid: tx.txid, vout: o.n, value: o.value };
  const opTrue = (await seq.call('decodescript', ['51'])).segwit.address;
  const outs = Object.values(wallets).map((w) => ({ [w.address]: 1000 }));
  const raw = await seq.call('createrawtransaction', [[{ txid: src.txid, vout: src.vout }],
    [...outs, { [opTrue]: Number((src.value - 5000 - 0.001).toFixed(8)) }, { fee: 0.001 }]]);
  await mined([await seq.call('sendrawtransaction', [raw])], 'funding the five wallets');
}
// From here on the node relays under its default policy, as the testnet does.
await stopNode(seq);
seq = await startNode('sequentia', seqArgs([]), seqPort);
shim.setRpc(seq.rpc);

// Each wallet bonds 60 tSEQ under the time lock, as Ambra bonds; D also leaves the coin of a
// join it no longer remembers at its staking key.
for (const [n, w] of Object.entries(wallets)) {
  await engine.openFromPhrase(w.phrase);
  await engine.syncFresh();
  const pset = await engine.withWollet(async () => engine.getNetwork().txBuilder()
    .addStakeOutput(w.key, TIME_CSV, BigInt(60 * COIN)).feeRate(2000).finish(engine.getWollet()).toString());
  w.bond = (await engine.broadcastRaw({ psetB64: await engine.signPset(pset) })).txid;
  if (n === 'D') {
    const p2 = await engine.withWollet(async () => engine.getNetwork().txBuilder()
      .addRecordAuthorization(w.key, 100750n).feeRate(2000).finish(engine.getWollet()).toString());
    w.lostJoin = (await engine.broadcastRaw({ psetB64: await engine.signPset(p2) })).txid;
  }
}
await mined([...Object.values(wallets).map((w) => w.bond), wallets.D.lostJoin], 'five bonds and D\'s lost join');
const delegationOf = async (k) => (await seq.call('getdelegationinfo'))[k] ?? null;
const seqBalance = async (w) => { await engine.openFromPhrase(w.phrase); await engine.syncFresh(); return BigInt((await engine.balances()).seq[policyAsset] || '0'); };
async function stakeOf(w) {
  await engine.openFromPhrase(w.phrase);
  await engine.syncFresh();
  return ((await staking.listStakes()).stakes || []).find((s) => s.txid === w.bond) || null;
}

const P = randomKey(), Q = randomKey(), R = randomKey(), S = randomKey(), M = randomKey();
// A pool as the board (the node's listpools) gives it: `policy_in_force` the policy
// itself, or left out while one is only announced; `reliability` absent until it
// has been due a block.
const pool = (signer, weight, made, inForce = true) => ({ signer, weight: String(weight), declared: true, eligible: true, blocks_produced: made,
  delegators: 1, ...(made ? { reliability: 0.97 } : {}),
  payout: inForce ? 'pays one delegator per block (lottery), operator commission 2.00%' : 'no policy committed: this pool keeps everything the blocks it produces earn',
  ...(inForce ? { policy_in_force: { activation: 1, mode: 'lottery', commission_bp: 200 } } : {}), policy_pending: [] });
// The board: two producing pools under a third of all stake with a policy in force,
// one holding more than a third, one that has produced nothing, and the smallest of
// all, producing, whose policy is only announced.
const producingBoard = () => {
  board.pools = [pool(Q, 9_000 * COIN, 400), pool(M, 2_000 * COIN, 40), pool(P, 1_000 * COIN, 12), pool(R, 500 * COIN, 0), pool(S, 100 * COIN, 30, false)];
  board.network_weight = String(12_600 * COIN); board.stakers = 5;
};

// ---- the extension, its engine on this chain, behind a stand-in box ---------------
const EXT = path.join(WORK, 'extension');
fs.rmSync(EXT, { recursive: true, force: true });
fs.cpSync(ROOT, EXT, { recursive: true, filter: (p) => !/\/(\.git|test|node_modules)(\/|$)/.test(p.slice(ROOT.length)) });
const rewrite = (file, from, to) => {
  const f = path.join(EXT, file), s = fs.readFileSync(f, 'utf8');
  if (s.split(from).length !== 2) throw new Error(`${file}: "${from}" changed; update the drive`);
  fs.writeFileSync(f, s.replace(from, to));
};
rewrite('src/engine.js', 'network = Network.sequentiaTestnet();',
  `network = Network.regtestWithGenesis(new AssetId(${JSON.stringify(policyAsset)}), ${JSON.stringify(genesisHash)});`);
rewrite('src/config.js', 'export const UNBOND_ANCHOR_DEPTH = 2016;', `export const UNBOND_ANCHOR_DEPTH = ${DEPTH};`);
// This chain's nodes require a record's statement, and drop a record at its expiry, from block 1:
// the extension's copy is told so, as the testnet's build is told its own height.
if (KNOWS_AUTH) rewrite('src/staking.js', 'export const STATEMENT_RULE_HEIGHTS = Object.freeze({ testnet: 265_500 });',
  'export const STATEMENT_RULE_HEIGHTS = Object.freeze({ testnet: 1 });');

const key = path.join(WORK, 'box.key'), crt = path.join(WORK, 'box.crt');
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', crt, '-days', '2',
  '-subj', '/CN=sequentiatestnet.com', '-addext', 'subjectAltName=DNS:sequentiatestnet.com'], { stdio: 'ignore' });
const boxPort = await freePort();
const box = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(crt) }, async (req, res) => {
  const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'content-type' };
  if (req.method === 'OPTIONS') { res.writeHead(204, cors); res.end(); return; }
  const p = new URL(req.url, 'https://sequentiatestnet.com').pathname;
  if (p.startsWith('/api/') || p.startsWith('/anchor/') || p.startsWith('/delegation/') || p === '/pools/pools.json' || p === '/feerates') {
    const chunks = []; for await (const c of req) chunks.push(c);
    try {
      const r = await fetch(shim.url + req.url, { method: req.method, body: req.method === 'POST' ? Buffer.concat(chunks) : undefined });
      res.writeHead(r.status, { ...cors, 'Content-Type': r.headers.get('content-type') || 'text/plain' });
      res.end(Buffer.from(await r.arrayBuffer()));
    } catch (e) { res.writeHead(502, cors); res.end(String(e.message)); }
    return;
  }
  res.writeHead(404, cors); res.end('not served by the stand-in box');
});
await new Promise((r) => box.listen(boxPort, '127.0.0.1', r));
note(`box at 127.0.0.1:${boxPort}; extension copied to ${EXT}`);

// ---- the browser ---------------------------------------------------------------------
let browser = null, step = 0, current = null;
async function launch(name) {
  browser = new Browser({ chrome: CHROME, profile: path.join(WORK, 'profile-' + name), ext: EXT, consoleLog: path.join(OUT, `console-${name}.log`),
    headless: true, extraArgs: ['--ignore-certificate-errors', `--host-resolver-rules=MAP sequentiatestnet.com 127.0.0.1:${boxPort}, MAP * ~NOTFOUND, EXCLUDE 127.0.0.1`] });
  await browser.launch(name);
  await browser.serviceWorker();
  const page = await browser.page(`chrome-extension://${browser.extId}/popup/popup.html`);
  await size(page, 'popup');
  current = page;
  return page;
}
async function close() { if (browser) { await browser.close(); browser = null; } }
async function size(page, kind) {
  await browser.send('Emulation.setDeviceMetricsOverride', kind === 'popup'
    ? { width: 380, height: 600, deviceScaleFactor: 2, mobile: false }
    : kind === 'narrow' ? { width: 380, height: 600, deviceScaleFactor: 1, mobile: false }
    : { width: 1200, height: 900, deviceScaleFactor: 1, mobile: false }, page.sessionId);
}
// Every action button of what is open (the question's footer, or a review shown in it) lies
// inside the window: in the popup (380×600), in the full page (a tab, 1200×900), and in the
// full page narrowed to the popup's size. `ids` are the buttons that must be there.
const FOLD = [];
async function foldCheck(page, what, ids) {
  for (const kind of ['popup', 'tab', 'narrow']) {
    await size(page, kind);
    await sleep(200);
    const r = await page.eval(`(() => {
      const H = innerHeight, Wd = innerWidth;
      const rows = ${JSON.stringify(ids)}.map((id) => {
        const b = document.getElementById(id);
        if (!b) return { id, missing: true };
        const x = b.getBoundingClientRect();
        return { id, inside: x.top >= 0 && x.left >= 0 && x.bottom <= H && x.right <= Wd && x.height > 0, bottom: Math.round(x.bottom) };
      });
      const body = document.querySelector('#idleStakeQ .idle-body');
      return { H, Wd, rows, scrolls: body ? body.scrollHeight > body.clientHeight : null };
    })()`);
    const bad = r.rows.filter((x) => x.missing || !x.inside);
    FOLD.push({ what, kind, window: `${r.Wd}x${r.H}`, scrolls: r.scrolls, buttons: r.rows });
    check(`${what}: every action button inside the window (${kind} ${r.Wd}×${r.H}${r.scrolls ? ', the pools scroll' : ''})`, bad.length === 0, bad);
  }
  await size(page, 'popup');
}
async function shot(page, name) {
  step++;
  const base = `${String(step).padStart(2, '0')}-${name}`;
  await page.shot(path.join(OUT, base + '-popup.png'));
  await size(page, 'tab');
  await page.shot(path.join(OUT, base + '-tab.png'));
  await size(page, 'popup');
  note(`     screenshots ${base}-popup.png, ${base}-tab.png`);
}
async function importWallet(page, w) {
  await page.waitFor("document.querySelector('#btnStartImport') && document.querySelector('#btnStartImport').offsetParent !== null && !!document.querySelector('#btnStartImport').onclick", 60000);
  await page.click('#btnStartImport');
  await page.set('importPhrase', w.phrase); await page.set('importPw', PW); await page.set('importPw2', PW);
  await page.click('#btnImportGo');
  await page.waitFor("document.querySelector('#vApp') && !document.querySelector('#vApp').classList.contains('hide')", 120000);
}
async function unlock(page) {
  await page.waitFor("document.querySelector('#unlockPw') && document.querySelector('#unlockPw').offsetParent !== null && !!document.querySelector('#btnUnlock').onclick", 60000);
  await page.set('unlockPw', PW);
  await page.click('#btnUnlock');
  try {
    await page.waitFor("document.querySelector('#vApp') && !document.querySelector('#vApp').classList.contains('hide')", 120000);
  } catch (e) {
    await page.shot(path.join(OUT, 'unlock-failed.png')).catch(() => {});
    const seen = await page.eval("JSON.stringify({ err: (document.querySelector('#unlockErr')||{}).textContent, views: [...document.querySelectorAll('[id^=v]')].filter((v) => !v.classList.contains('hide')).map((v) => v.id), url: location.href })").catch((x) => String(x));
    note('     unlock did not open the wallet: ' + seen);
    throw e;
  }
}
// The popup opened again: a fresh page, its wallet view up and its tabs live.
async function reopen(page) {
  await page.eval('window.__before = 1; location.reload(); true').catch(() => {});
  await page.waitFor("!window.__before && document.querySelector('#vApp') && !document.querySelector('#vApp').classList.contains('hide') && !!document.querySelector('[data-tab=stake]').onclick", 120000);
}
const questionShown = (page, ms = 120000) => page.waitFor("!!document.querySelector('#idleStakeQ')", ms);
const questionText = (page) => page.text('#idleStakeQ');
async function notAskedAgain(page, what) {
  await reopen(page);
  await page.click('[data-tab=stake]');
  await page.waitFor("(document.querySelector('#stakeStatus')||{}).textContent && document.querySelector('#stakeStatus').textContent !== '…'", 120000);
  await sleep(8000);
  check(`${what}: not asked again`, !(await page.eval("!!document.querySelector('#idleStakeQ')")));
}
const mempool = () => seq.call('getrawmempool');
// The pool card's buttons as the page shows them, in its order: the row's own, then Join or Move,
// then Leave; hidden ones left out.
const cardButtons = (page) => page.eval(`[...document.querySelectorAll('#stakeNext button'), document.querySelector('#btnDelegate'), document.querySelector('#btnLeavePool')]
  .filter((b) => b && !b.classList.contains('hide') && b.offsetParent !== null && !b.closest('.hide')).map((b) => b.textContent)`);
// A due step: a notice first, with nothing built or sent; its button opens the step's review.
async function dueNotice(page, what, title) {
  await page.waitFor("!!document.querySelector('#stakeStepNotice')", 120000);
  const text = await page.text('#stakeStepNotice');
  check(`${what}: a notice, nothing built or sent`, text.includes(title) && !(await page.eval("!!document.querySelector('#btnStakeConfirm')")) && (await mempool()).length === 0, text.slice(0, 200));
  return text;
}
function wordsPlain(text, what) {
  check(`${what}: the question's words are plain (none a default screen may not show)`, forbiddenIn(text).length === 0, forbiddenIn(text));
}

async function main() {
  // ---- wallet A: Delegate ----------------------------------------------------------------------
  producingBoard();
  {
    const w = wallets.A;
    note('== A: Delegate');
    const page = await launch('A');
    await importWallet(page, w);
    await questionShown(page);
    const t = await questionText(page);
    check('A: the question names the stake and why it earns nothing', t.includes(W.title) && t.includes('Your 60 tSEQ stake'), t.slice(0, 200));
    const offered = await page.eval("[...document.querySelectorAll('#idleStakeQ input[name=idlePool]')].map((r) => [r.value, r.checked])");
    check('A: producing pools with a policy in force, smallest first and chosen; none holding a third of all stake, none that produced nothing or whose policy is only announced',
      JSON.stringify(offered) === JSON.stringify([[P, true], [M, false]]), offered);
    check('A: each pool says what it pays', t.includes('Pays one member per block, drawn by stake'), t.slice(0, 900));
    wordsPlain(t, 'A');
    await foldCheck(page, 'A: the question', ['idleDelegate', 'idleWithdraw', 'idleLater']);
    if (process.env.FOLD_ONLY === '1') return;   // a mutation run of the fold: stop here
    await shot(page, 'A1-question');
    await page.click('#idleDelegate');
    await page.waitFor("!!document.querySelector('#btnJoinConfirm')", 30000);
    await foldCheck(page, 'A: the join review in the question', ['btnJoinConfirm', 'btnJoinBack']);
    await page.click('#btnJoinBack');
    await page.waitFor("!!document.querySelector('#idleDelegate')", 30000);
    check('A: Back from the review returns to the question', true);
    await page.click('#idleDelegate');
    await page.waitFor("!!document.querySelector('#btnJoinConfirm')", 30000);
    await shot(page, 'A2-join-review');
    check('A: nothing is sent before the review is confirmed', (await mempool()).length === 0);
    const before = await seqBalance(w);
    await page.click('#btnJoinConfirm');
    await page.waitFor("(document.querySelector('#joinStatus')||{}).textContent === 'Signing & broadcasting…' || !document.querySelector('#idleStakeQ')", 30000);
    await shot(page, 'A2b-join-sending');
    const mp = await until('A\'s join in the mempool', async () => { const m = await mempool(); return m.length === 2 ? m : null; }, 120000);
    await mined(mp, 'A: the join (payment and record)');
    check('A: the node lends A\'s stake to the smallest producing pool', (await delegationOf(w.key)) === P, await delegationOf(w.key));
    const spent = before - (await seqBalance(w));
    note(`     A: the join cost the wallet ${spent} atoms (0.001 tSEQ record + fees)`);
    await notAskedAgain(page, 'A');
    await page.waitFor(`document.querySelector('#stakeStatus').textContent === ${JSON.stringify(SW.inPoolRow(poolName(P)))}`, 120000);
    await shot(page, 'A3-delegated');
    await close();
  }

  // ---- wallet C: Take back when it unlocks (its lock has not passed) -------------------------
  {
    const w = wallets.C;
    note('== C: Take back when it unlocks');
    const page = await launch('C');
    await importWallet(page, w);
    await questionShown(page);
    const t = await questionText(page);
    const btn = await page.text('#idleWithdraw');
    check('C: the stake is locked, so taking it back is set for when it unlocks', btn === W.takeBackLaterButton && /It is locked until about/.test(t), { btn });
    wordsPlain(t, 'C');
    await shot(page, 'C1-question');
    await page.click('#idleWithdraw');
    await sleep(3000);
    check('C: nothing is signed now', (await mempool()).length === 0);
    await page.click('[data-tab=stake]');
    await page.waitFor(`(document.querySelector('#stakeList')||{}).innerText && document.querySelector('#stakeList').innerText.includes(${JSON.stringify(W.reminderSet)})`, 60000);
    await shot(page, 'C2-set-to-take-back');
    await close();
  }

  // ---- wallet D: Not now, then the waiting coin -------------------------------------------
  {
    const w = wallets.D;
    note('== D: Not now');
    const page = await launch('D');
    await importWallet(page, w);
    await questionShown(page);
    wordsPlain(await questionText(page), 'D');
    await foldCheck(page, 'D: the question', ['idleDelegate', 'idleWithdraw', 'idleLater']);
    await shot(page, 'D1-question');
    await page.click('#idleLater');
    await notAskedAgain(page, 'D');
    await page.waitFor(`document.querySelector('#stakeStatus').textContent === ${JSON.stringify(SW.notInPool)}`, 60000);
    // The coin an earlier join left at the staking address is money in the balance like any coin:
    // the pool card says nothing about it.
    const lines = await page.eval("(document.querySelector('#stakeWaiting')||{}).textContent || ''");
    check('D: the pool card says the stake earns nothing, and nothing about a coin set aside', !/set aside|waiting/i.test(lines), lines);
    // The pool list is the question's order (rankPools): the pool at a third or more is last and says so.
    const listed = await page.eval(`(() => { const cards = [...document.querySelectorAll('#stakePools .card')];
      return { n: cards.length, large: [...document.querySelectorAll('#stakePools [data-large]')].map((x) => [x.dataset.large, x.textContent]),
               lastIsLarge: !!(cards.length && cards[cards.length - 1].querySelector('[data-large="${Q}"]')) }; })()`);
    check('D: the pool list puts the pool at a third or more last, and says so', listed.n === 5 && listed.large.length === 1 && listed.large[0][0] === Q
      && listed.lastIsLarge && (([pre, post]) => listed.large[0][1].startsWith(pre) && listed.large[0][1].endsWith(post))(SW.poolLarge('§').split('§')), listed);
    await shot(page, 'D2-not-in-a-pool');
    const before = await seqBalance(w);
    await page.set('stakeSigner', P);
    await page.click('#btnDelegate');
    await page.waitFor("!!document.querySelector('#btnJoinConfirm')", 60000);
    { const t = await page.text('.modal');
      check('D: the join\'s review shows the pool, what is kept and one fee: which coin it uses is not the person\'s concern',
        !/set aside|Uses|Replaces/.test(t) && t.includes(SW.rowFee) && !t.includes(SW.rowFees), t.slice(0, 400)); }
    await shot(page, 'D3-join-review');
    await page.click('#btnJoinConfirm');
    const mp = await until('D\'s join in the mempool', async () => { const m = await mempool(); return m.length ? m : null; }, 120000);
    // Waiting for the network: the card says so, and offers no pool step.
    await page.click('[data-tab=balance]'); await page.click('[data-tab=stake]');
    await page.waitFor(`document.querySelector('#stakeStatus').textContent === ${JSON.stringify(SW.joinHeld(poolName(P)))}`, 60000);
    check('D: joining, waiting for a block: no pool step offered', JSON.stringify(await cardButtons(page)) === '[]', await cardButtons(page));
    await shot(page, 'D3b-joining');
    check('D: the join is one transaction, spending the coin at the staking address', mp.length === 1
      && (await seq.call('getrawtransaction', [mp[0], 1])).vin.map((i) => i.txid).join() === w.lostJoin, mp);
    await mined(mp, 'D: the join from the coin at the staking address');
    check('D: delegated', (await delegationOf(w.key)) === P);
    // The coin at the staking address was in the balance; it is now what the membership holds.
    // Nothing else left the wallet.
    { const coin = 100750n;   // what the earlier join paid to the staking address (the setup above)
      const after = await seqBalance(w);
      check('D: nothing more is paid: the balance falls by the coin the membership now holds', before - after === coin, { before: String(before), after: String(after), coin: String(coin) }); }
    await page.waitFor(`document.querySelector('#stakeStatus').textContent === ${JSON.stringify(SW.inPoolRow(poolName(P)))}`, 120000).catch(() => {});
    await page.click('[data-tab=stake]');
    await page.waitFor(`document.querySelector('#stakeStatus').textContent === ${JSON.stringify(SW.inPoolRow(poolName(P)))}`, 120000);
    await shot(page, 'D4-delegated');
    await close();
  }

  // ---- wallet E: Take back when it unlocks, then delegated from another wallet --------------
  {
    const w = wallets.E;
    note('== E: Take back when it unlocks, then delegated elsewhere');
    const page = await launch('E');
    await importWallet(page, w);
    await questionShown(page);
    await page.click('#idleWithdraw');
    await page.click('[data-tab=stake]');
    await page.waitFor(`(document.querySelector('#stakeList')||{}).innerText && document.querySelector('#stakeList').innerText.includes(${JSON.stringify(W.reminderSet)})`, 60000);
    check('E: the stake line offers to keep it staked', await page.eval("!!document.querySelector('#stakeList [data-keep]')"));
    await shot(page, 'E1-set-to-take-back');
    await close();
    // The same phrase in another wallet (the harness's) joins a pool.
    await engine.openFromPhrase(w.phrase); await engine.syncFresh();
    const rv = await ui('stakeJoinReview', { signer: P });
    const r = await ui('stakeRecordConfirm', { id: rv.id, shown: { kind: rv.kind, signer: rv.signer, kept: rv.kept, fee: rv.fee, coin: rv.coin } });
    await mined([r.authorizationTxid, r.txid], 'E: a join from another wallet of the same phrase');
    check('E: delegated', (await delegationOf(w.key)) === P);
  }

  // ---- the clock moves 16 days on: the time locks pass -------------------------------
  {
    clock = Math.floor(Date.now() / 1000) + 16 * 86400;
    await seq.call('setmocktime', [clock]);
    await until('B\'s lock to pass', async () => { await produce(); const s = await stakeOf(wallets.B); return s && s.state === 'unbondable'; }, 600000, 0);
    note(`     the locks have passed at block ${await seq.call('getblockcount')}`);
  }

  // ---- wallet B: no pool producing, lock passed: Withdraw ---------------------------------
  board.pools = [pool(R, 500 * COIN, 0)];
  {
    const w = wallets.B;
    note('== B: no pool producing; Take back');
    const page = await launch('B');
    await importWallet(page, w);
    await questionShown(page);
    const t = await questionText(page);
    check('B: no pool is making blocks, said so, and Join is disabled', t.includes(W.noPoolProducing) && await page.eval("document.querySelector('#idleDelegate').disabled"));
    check('B: the lock has passed: Take back, now', (await page.text('#idleWithdraw')) === W.takeBackButton && t.includes(W.takeBackNow));
    wordsPlain(t, 'B');
    await foldCheck(page, 'B: the question', ['idleDelegate', 'idleWithdraw', 'idleLater']);
    await shot(page, 'B1-question');
    const start = await seqBalance(w);
    await page.click('#idleWithdraw');
    await page.waitFor("!!document.querySelector('#btnStakeConfirm')", 60000);
    await shot(page, 'B2-unbond-review');
    await page.click('#btnStakeConfirm');
    const mp = await until('B\'s unbond in the mempool', async () => { const m = await mempool(); return m.length ? m : null; }, 120000);
    await mined(mp, 'B: the unbond');
    await until('B\'s stake claimable', async () => { await produce(); const s = await stakeOf(w); return s && s.state === 'claimable'; }, 300000, 0);
    await reopen(page);   // the popup opened again
    await dueNotice(page, 'B: opened again, the return', W.returnDueTitle);
    await shot(page, 'B3-return-notice');
    await page.click('#stepNoticeGo');
    await page.waitFor("!!document.querySelector('#btnStakeConfirm')", 120000);
    check('B: the return\'s review; nothing is sent before it is confirmed', (await mempool()).length === 0);
    await shot(page, 'B3b-return-review');
    await page.click('#btnStakeConfirm');
    const claim = await until('B\'s claim in the mempool', async () => { const m = await mempool(); return m.length ? m : null; }, 120000);
    await mined(claim, 'B: the claim, confirmed in its review');
    const back = (await seqBalance(w)) - start;
    check('B: the stake is back in the wallet, less two fees', back > 59n * BigInt(COIN) && back < 60n * BigInt(COIN), back.toString());
    await page.click('[data-tab=balance]'); await page.click('[data-tab=stake]');
    await page.waitFor("(document.querySelector('#stakeList')||{}).innerText === 'No stakes.'", 60000);
    await shot(page, 'B4-back-in-the-wallet');
    await close();
  }

  // ---- C again: each step of the withdrawal is offered as a review ---------------
  {
    const w = wallets.C;
    note('== C: the lock has passed');
    const start = await seqBalance(w);
    const page = await launch('C');
    await unlock(page);
    await dueNotice(page, 'C: opened, the lock has passed', W.dueTitle);
    await shot(page, 'C3-take-back-notice');
    await page.click('#stepNoticeGo');
    await page.waitFor("!!document.querySelector('#btnStakeConfirm')", 120000);
    check('C: the take-back\'s review; nothing is sent before it is confirmed', (await mempool()).length === 0);
    await page.eval("[...document.querySelectorAll('.modal button')].find((b) => b.textContent === 'Cancel').click()");
    await page.click('[data-tab=balance]'); await page.click('[data-tab=stake]');
    await page.waitFor("!!document.querySelector('#stakeList [data-unbond]')", 60000);
    await sleep(8000);
    check('C: cancelled, it is not shown again while the popup stays open', !(await page.eval("!!document.querySelector('.modal')")) && (await mempool()).length === 0);
    check('C: the stake line offers Take back now and Keep staked',
      (await page.text('#stakeList [data-unbond]')) === W.takeBackNowButton && await page.eval("!!document.querySelector('#stakeList [data-keep]')"));
    await shot(page, 'C3b-line-take-back-now');
    await reopen(page);
    await dueNotice(page, 'C: opened again', W.dueTitle);
    await page.click('#stepNoticeGo');
    await page.waitFor("!!document.querySelector('#btnStakeConfirm')", 120000);
    await shot(page, 'C4-take-back-review');
    await page.click('#btnStakeConfirm');
    const unbond = await until('C\'s unbond in the mempool', async () => { const m = await mempool(); return m.length ? m : null; }, 120000);
    await mined(unbond, 'C: the unbond, confirmed in its review');
    check('C: the question was not asked again', !(await page.eval("!!document.querySelector('#idleStakeQ')")));
    await until('C\'s stake claimable', async () => { await produce(); const s = await stakeOf(w); return s && s.state === 'claimable'; }, 300000, 0);
    await reopen(page);
    await dueNotice(page, 'C: opened again, the return', W.returnDueTitle);
    await page.click('#stepNoticeGo');
    await page.waitFor("!!document.querySelector('#btnStakeConfirm')", 120000);
    check('C: the return\'s review', (await mempool()).length === 0);
    await shot(page, 'C5-return-review');
    await page.click('#btnStakeConfirm');
    const claim = await until('C\'s claim in the mempool', async () => { const m = await mempool(); return m.length ? m : null; }, 120000);
    await mined(claim, 'C: the claim, confirmed in its review');
    const back = (await seqBalance(w)) - start;
    check('C: the stake is back in the wallet, less two fees', back > 59n * BigInt(COIN) && back < 60n * BigInt(COIN), back.toString());
    await page.click('[data-tab=balance]'); await page.click('[data-tab=stake]');
    await page.waitFor("(document.querySelector('#stakeList')||{}).innerText === 'No stakes.'", 60000);
    await shot(page, 'C6-back-in-the-wallet');
    await close();
  }

  // ---- E again: the lock has passed while a delegation is live ---------------------
  {
    const w = wallets.E;
    note('== E: the lock has passed; delegated');
    const page = await launch('E');
    await unlock(page);
    await page.click('[data-tab=stake]');
    await page.waitFor("(document.querySelector('#stakeList')||{}).innerText && document.querySelector('#stakeList').innerText.includes('its lock has passed')", 120000);
    await sleep(10000);
    check('E: nothing is offered or signed once the lock passes', !(await page.eval("!!document.querySelector('.modal')")) && (await mempool()).length === 0);
    await page.click('[data-tab=balance]'); await page.click('[data-tab=stake]');
    await page.waitFor("(document.querySelector('#stakeList')||{}).innerText && document.querySelector('#stakeList').innerText.includes('its lock has passed')", 120000);
    { const gone = await page.waitFor(`(() => { const t = (document.querySelector('#stakeList')||{}).innerText || ''; return t.includes('its lock has passed') && !t.includes(${JSON.stringify(W.reminderSet)}) && !t.includes(${JSON.stringify(W.reminderDue)}); })()`, 60000).catch(() => false);
      check('E: the choice to take it back is dropped', !!gone, gone ? undefined : await page.text('#stakeList')); }
    check('E: still delegated, and the stake still counts', (await delegationOf(w.key)) === P && (await stakeOf(w)).state === 'unbondable');
    await shot(page, 'E2-still-staked');
    await close();
  }

  // ---- wallet E again: could not read, then leaving -------------------------------------------
  {
    const w = wallets.E;
    note('== F: could not read; leaving');
    const page = await launch('E');     // E's browser profile, where its wallet is
    await unlock(page);
    shim.failTipHeight(true);
    await page.click('[data-tab=stake]');
    await page.waitFor(`document.querySelector('#stakeStatus').textContent === ${JSON.stringify(SW.couldNotRead)}`, 120000);
    check('F: could not read: Reload alone, nothing about pools, and never "not in a pool"', JSON.stringify(await cardButtons(page)) === JSON.stringify([SW.reload]), await cardButtons(page));
    await shot(page, 'F1-could-not-read');
    shim.failTipHeight(false);
    // The card is drawn again as the stakes are read: Try again is pressed once it has settled.
    await sleep(3000);
    const eSigner = await delegationOf(w.key);
    const eIn = SW.inPoolRow(poolName(eSigner));
    for (let i = 0; ; i++) {
      await page.click('#stakeReload').catch(() => {});
      const ok = await page.waitFor(`document.querySelector('#stakeStatus').textContent === ${JSON.stringify(eIn)}`, 40000).then(() => true, () => false);
      if (ok) break;
      if (i >= 2) throw new Error('F: Try again did not read the state again');
    }
    check('F: read again: in a pool, Leave offered', await page.eval("!document.querySelector('#btnLeavePool').classList.contains('hide') && !document.querySelector('#btnLeavePool').disabled"));
    await page.click('#btnLeavePool');
    await page.waitFor("!!document.querySelector('#btnSpendConfirm')", 60000);
    await page.click('#btnSpendConfirm');
    await until('F\'s leave in the mempool', async () => { const m = await mempool(); return m.length ? m : null; }, 120000);
    await page.click('[data-tab=balance]'); await page.click('[data-tab=stake]');
    await page.waitFor(`document.querySelector('#stakeStatus').textContent === ${JSON.stringify(SW.stepHeld('leave', poolName(eSigner)))}`, 60000);
    check('F: leaving, waiting for a block: no pool step offered', JSON.stringify(await cardButtons(page)) === '[]', await cardButtons(page));
    await shot(page, 'F2-leaving');
    await mined(await mempool(), 'F: the leave');
    check('F: left', (await delegationOf(w.key)) == null);
    await close();
  }

  // ---- wallet G: a join whose tSEQ is held in confidential coins, then not in a block yet ------
  {
    note('== G: a join\'s coins: confidential, then not in a block yet');
    const g = { phrase: await engine.randomMnemonic(12) };
    await engine.openFromPhrase(g.phrase);
    const gConf = engine.currentAddress(true).address, gClear = engine.currentAddress(false).address;
    // E pays G 5 tSEQ at G's confidential address, in a block.
    await engine.openFromPhrase(wallets.E.phrase); await engine.syncFresh();
    const p1 = await engine.withWollet(async () => engine.getNetwork().txBuilder()
      .addLbtcRecipient(new lwk.Address(gConf), 5n * BigInt(COIN)).feeRate(2000).finish(engine.getWollet()).toString());
    await mined([(await engine.broadcastRaw({ psetB64: await engine.signPset(p1) })).txid], 'G: 5 tSEQ, confidential');
    const page = await launch('G');
    await importWallet(page, g);
    await page.click('[data-tab=stake]');
    await page.waitFor("!!document.querySelector('#stakeSigner') && !document.querySelector('#btnDelegate').disabled", 120000);
    const ask = async () => {
      await page.eval("document.querySelector('#stakeMsg').textContent = ''");
      await page.set('stakeSigner', P);
      await page.click('#btnDelegate');
      return page.waitFor("(document.querySelector('#stakeMsg')||{}).textContent", 120000);
    };
    const said1 = await ask();
    check('G: tSEQ held in confidential coins: said, with the way forward', said1.startsWith(SW.joinCoinsConfidential), said1);
    check('G: the way out, a button under the sentence', await page.eval("!!document.querySelector('#stakeMsg #btnSendAllHome')"));
    check('G: nothing sent', (await mempool()).length === 0);
    await shot(page, 'G1-join-confidential-coins');
    // E pays G 3 tSEQ at its usual address, not in a block yet.
    await engine.openFromPhrase(wallets.E.phrase); await engine.syncFresh();
    const p2 = await engine.withWollet(async () => engine.getNetwork().txBuilder()
      .addExplicitRecipient(new lwk.Address(gClear), 3n * BigInt(COIN), new lwk.AssetId(policyAsset)).feeRate(2000).finish(engine.getWollet()).toString());
    const pending = (await engine.broadcastRaw({ psetB64: await engine.signPset(p2) })).txid;
    const said2 = await ask();
    check('G: tSEQ not in a block yet: said, try again once it is', said2 === SW.joinCoinsArriving, said2);
    check('G: nothing more sent', JSON.stringify(await mempool()) === JSON.stringify([pending]));
    await shot(page, 'G2-join-coins-not-in-a-block');
    // Send's figure counts what Max counts: the payment not in a block yet is said as arriving.
    await page.click('[data-tab=send]');
    await page.waitFor(`[...document.querySelectorAll('#sendDAsset option')].some((o) => o.value === ${JSON.stringify(policyAsset)})`, 60000);
    await page.set('sendDAsset', policyAsset);
    const avail = await page.waitFor("(() => { const t = (document.querySelector('#sendDAvail')||{}).innerText || ''; return t.includes('arriving') ? t : ''; })()", 60000).catch(() => '');
    check('G: Send\'s balance leaves the payment not in a block out, and says it as arriving',
      avail.startsWith('balance 5') && avail.includes('3 tSEQ arriving, in about a minute'), avail);
    await shot(page, 'G3-send-arriving');
    await mined([pending], 'G: the 3 tSEQ, in a block');
    await close();
  }

  // ---- wallet H: each row of the rule's R4, in the popup ------------------------------------------
  // Words and buttons read from the page; the rows printed in the table's order at the end.
  {
    note('== H: the pool card, row by row (the rule\'s R4)');
    const rows = {};
    const h = { phrase: await engine.randomMnemonic(12) };
    await engine.openFromPhrase(h.phrase);
    const hClear = engine.currentAddress(false).address;
    await engine.openFromPhrase(wallets.E.phrase); await engine.syncFresh();
    const p1 = await engine.withWollet(async () => engine.getNetwork().txBuilder()
      .addExplicitRecipient(new lwk.Address(hClear), 5n * BigInt(COIN), new lwk.AssetId(policyAsset)).feeRate(2000).finish(engine.getWollet()).toString());
    await mined([(await engine.broadcastRaw({ psetB64: await engine.signPset(p1) })).txid], 'H: 5 tSEQ');
    const page = await launch('H');
    await importWallet(page, h);
    await page.click('[data-tab=stake]');
    const statusIs = (want) => page.waitFor(`(document.querySelector('#stakeStatus')||{}).textContent === ${JSON.stringify(want)}`, 120000);
    const reread = async () => { await page.click('[data-tab=balance]'); await page.click('[data-tab=stake]'); };
    const seen = async (n, want, buttons, extra = null) => {
      await statusIs(want).catch(() => {});
      const status = await page.text('#stakeStatus');
      const got = await cardButtons(page);
      const lines = await page.text('#stakeWaiting');
      rows[n] = { status, buttons: got, lines };
      check(`H: row ${n}: "${want}"`, status === want, status);
      check(`H: row ${n}: buttons ${JSON.stringify(buttons)}`, JSON.stringify(got) === JSON.stringify(buttons), got);
      if (extra) check(`H: row ${n}: ${extra[0]}`, lines.includes(extra[1]), lines);
      await shot(page, `H-row${n}`);
    };
    const pick = async (signer) => { await page.set('stakeSigner', signer); };
    const confirmJoin = async () => { await page.waitFor("!!document.querySelector('#btnJoinConfirm')", 60000); await page.click('#btnJoinConfirm'); };
    const closeModal = async () => { await page.eval("for (const m of document.querySelectorAll('.modal')) m.remove(); true"); };
    // Row 10.
    await page.waitFor("!!document.querySelector('#stakeSigner') && !document.querySelector('#btnDelegate').disabled", 120000);
    await seen(10, SW.notInPool, [SW.joinButton]);
    // Row 9: the payment refused, nothing of the join shown; the answer's sentence beside it.
    shim.failNextPost(1);
    await pick(P); await page.click('#btnDelegate'); await confirmJoin();
    await page.waitFor("(document.querySelector('#joinStatus')||{}).className && document.querySelector('#joinStatus').className.includes('err')", 120000);
    await closeModal(); await reread();
    await seen(9, SW.joinUnseen, [SW.joinAgain, SW.chooseAnother, SW.sendAllToSelf], ['the answer\'s sentence', SW.notTaken('join', SW.reasonRule)]);
    // Row 8: a block later, Join again; its payment taken, its record refused.
    await produce();
    shim.failNextPost(2);
    await page.click('#stakeJoinAgain'); await confirmJoin();
    await page.waitFor("(document.querySelector('#joinStatus')||{}).className && document.querySelector('#joinStatus').className.includes('err')", 120000);
    await closeModal(); await reread();
    await seen(8, SW.joinPayHeld, [SW.joinAgain, SW.chooseAnother, SW.sendAllToSelf]);
    // Row 7: that payment in a block.
    await mined(await mempool(), 'H: the payment');
    await reread();
    await seen(7, SW.joinPaid, [SW.joinAgain, SW.chooseAnother, SW.sendAllToSelf]);
    // Row 6: where the rule binds, past the join's last block.
    if (KNOWS_AUTH) {
      const t0 = await seq.call('getblockcount');
      while ((await seq.call('getblockcount')) < t0 + 146) await produce();
      await reread();
      await seen(6, SW.joinLate, [SW.joinAgain, SW.chooseAnother, SW.sendAllToSelf]);
    }
    // Choose another pool: the list's Join shown beside them.
    await page.click('#stakeChooseAnother');
    await page.waitFor("!document.querySelector('#btnDelegate').classList.contains('hide')", 30000);
    check('H: Choose another pool shows the list\'s Join', (await cardButtons(page)).includes(SW.joinButton), await cardButtons(page));
    // Row 5: Join again, from the family's coin; its record waits for a block.
    await page.click('#stakeJoinAgain'); await confirmJoin();
    await until('H\'s join again in the mempool', async () => { const m = await mempool(); return m.length ? m : null; }, 120000);
    await closeModal(); await reread();
    await seen(5, SW.joinHeld(poolName(P)), []);
    // Row 4.
    await mined(await mempool(), 'H: the join again');
    await reread();
    await seen(4, SW.inPoolRow(poolName(P)), [SW.moveButton, SW.leaveButton]);
    // Row 3, a move: sent, held at the node, not shown by the explorer.
    let hidden = null;
    const hideNext = async () => { const m = await until('H: a step in the mempool', async () => { const x = await mempool(); return x.length ? x : null; }, 120000); hidden = m[0]; shim.hideTx(hidden); };
    await pick(M); await page.click('#btnDelegate');
    await page.waitFor("!!document.querySelector('#btnSpendConfirm')", 60000); await page.click('#btnSpendConfirm');
    await hideNext(); await closeModal(); await reread();
    await seen(3, SW.stepUnseen('move') + ' ' + SW.stepAgain, [SW.moveAgain, SW.leaveButton]);
    rows['3 (move)'] = rows[3];
    // Row 2, moving: the explorer shows it.
    shim.hideTx(hidden, false); await reread();
    await seen(2, SW.stepHeld('move', poolName(M)), []);
    rows['2 (move)'] = rows[2];
    await mined([hidden], 'H: the move');
    await reread();
    await statusIs(SW.inPoolRow(poolName(M)));
    // Row 3, a leave; then row 2, leaving.
    await page.click('#btnLeavePool');
    await page.waitFor("!!document.querySelector('#btnSpendConfirm')", 60000); await page.click('#btnSpendConfirm');
    await hideNext(); await closeModal(); await reread();
    await seen(3, SW.stepUnseen('leave') + ' ' + SW.stepAgain, [SW.leaveAgain, SW.moveButton]);
    rows['3 (leave)'] = rows[3];
    shim.hideTx(hidden, false); await reread();
    await seen(2, SW.stepHeld('leave', poolName(M)), []);
    rows['2 (leave)'] = rows[2];
    await mined([hidden], 'H: the leave');
    await reread();
    await statusIs(SW.notInPool);
    // Row 1: could not read.
    shim.failTipHeight(true);
    await reread();
    await seen(1, SW.couldNotRead, [SW.reload]);
    shim.failTipHeight(false);
    // In the table's order.
    const order = ['1', '2 (move)', '2 (leave)', '3 (move)', '3 (leave)', '4', '5', '6', '7', '8', '9', '10'];
    note('     R4, as the popup shows each row:');
    for (const k of order) if (rows[k]) note(`     row ${k}: "${rows[k].status}" [${rows[k].buttons.join(' | ')}]${rows[k].lines ? ' / ' + rows[k].lines.slice(0, 120) : ''}`);
    fs.writeFileSync(path.join(OUT, 'r4-rows.json'), JSON.stringify(Object.fromEntries(order.filter((k) => rows[k]).map((k) => [k, rows[k]])), null, 1));
    await close();
  }
}

try { await main(); }
catch (e) {
  failures++; note('FAIL ' + (e && e.stack || e));
  // What the popup showed when it stopped: the open card's text, and a screenshot.
  if (browser && current) {
    note('     the popup said: ' + JSON.stringify(await current.eval("(document.querySelector('.modal')||document.body).innerText").catch((x) => String(x))).slice(0, 1500));
    await current.shot(path.join(OUT, 'failed.png')).catch(() => {});
  }
}
finally {
  await close().catch(() => {});
  box.close(); await shim.close();
  await stopNode(seq); await stopNode(parent);
  if (process.env.KEEP !== '1') fs.rmSync(WORK, { recursive: true, force: true });
}
fs.writeFileSync(path.join(OUT, 'fold.json'), JSON.stringify(FOLD, null, 1));
note(failures ? `FAILED: ${failures}` : 'ALL PASSED');
process.exit(failures ? 1 : 0);
