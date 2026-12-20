// A site's signPset on a private chain, through the real provider router and the wallet kit's
// reading (Wollet.signingScope) and signer (Signer.signScoped). Each case names the rows of the
// field table it walks (what a signature commits to, and where the approval takes it from): the
// approval is read as the approval page reads it, and every signature is put into a block by a
// node checking scripts one at a time (-par=1).
//
//  r16/r17 "all", absent or written: You send / Network fee, the fee equal to the block's
//  r17     refused before any approval: every hash type the wallet does not sign, or that the
//          request did not declare; single with no output at its index (r14)
//  r6      no transaction; nothing of the wallet's; a coin of the wallet it no longer holds
//  r7/r8   the wallet's coin described with another value (a commitment)
//  r9      the wallet's coin described with another asset, under all and under a declared order
//  r13     explicit amounts beside commitments: the approval reads the commitments, as signed
//  r11     an issuance on the wallet's coin; r5 another coin issuing, with its amount
//  r12     the wallet's coin marked as a peg-in
//  r2      a lock time: named only when a signed coin's sequence makes a node enforce it (refused
//          by blocks until then, mined after); with every sequence final, not named, mined at once
//  K1      two fee outputs in one asset (0.001 and 0.002: a fee of 0.003), and in two assets
//  K2      another coin's reissuance under all|anyonecanpay: not stated, the signature leaves that
//          coin free; completed by the token's holder and mined
//  K3      a relative lock on the signed coin, in blocks (a block refuses it until then; mined
//          after) and in time
//  blinded the wallet's coin blinded to its own key, payments blinded
//  R1/R2   a change, and a resting order's payment, blinded to the wallet's own key: not counted,
//          the note says so; mined as signed and, with SWAP, after the payment's range proof was
//          replaced with one the wallet cannot open (no signature covers range proofs)
//  r14     single and single|anyonecanpay declared: the free payments changed after signing,
//          mined; all|anyonecanpay with a coin added after; a resting order completed by a
//          second party
//          a key origin the site wrote is not the wallet's; a transaction other than the one shown
//          is not signed; a plain send through the engine's own signer, mined
//
//   SEQUENTIAD=/path/to/sequentiad PORT_BASE=<first of 8 free ports> [CHROME=<headless shell>] \
//     [WEB=<web wallet checkout>] [SWAP=<rangeproof-swap>] node test/regtest/signpset-scope.mjs [evidence-dir]
//
// PORT_BASE is required (no port is picked at random: ports from 32768 up are the system's).
// With CHROME, each approval is rendered by approval/approval.html, headless with no GPU. With
// WEB, each request is also put through the web wallet's own wallet-api.js over its page channel,
// on the same wallet and kit, and the two must say the same thing (or refuse alike). SWAP is a tool
// taking `<tx hex> <output index> <owner's blinding key hex>` and printing `<range proof hex> <value>
// <asset>`: another valid range proof for that output, made with a rewind nonce the owner cannot
// derive (the party that blinded an output can make one).
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { register } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { rpcCall, startEsploraShim } from './esplora-shim.mjs';
import { startBox } from '../market/box.mjs';
import { parse, serialize, set, u32, PROP_ASSET, assetBytes } from './pset-edit.mjs';

const EXE = process.env.SEQUENTIAD, PORT_BASE = Number(process.env.PORT_BASE || 0), CHROME = process.env.CHROME || null, WEB = process.env.WEB || null, SWAP = process.env.SWAP || null;
if (!EXE || !PORT_BASE) { console.log('SKIP: set SEQUENTIAD and PORT_BASE'); process.exit(0); }
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const EVIDENCE = process.argv[2] || null;
if (EVIDENCE) fs.mkdirSync(EVIDENCE, { recursive: true });
const SHM = fs.existsSync('/dev/shm') ? '/dev/shm' : os.tmpdir();
const WORK = fs.mkdtempSync(path.join(SHM, 'ext-signpset-scope-'));
const ORIGIN = 'https://site.example';
// A public test phrase, never funded anywhere but a local chain.
const PHRASE = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const COIN = 100000000;
const G = '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798';   // the site's blinding key: private key 1
const lines = [];
const say = (s) => { console.log('[signpset-scope] ' + s); lines.push(s); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const P = (k) => PORT_BASE + k;
const prop = (sub) => Buffer.from('fc0470736574' + sub.toString(16).padStart(2, '0'), 'hex');

async function warm(ask) {
  for (let i = 0; ; i++) {
    try { return await ask(); } catch (e) { if (e.code !== -28 || i >= 300) throw e; await sleep(200); }
  }
}
// An Elements transaction with witness, read into its outputs and their proofs.
function readTx(hex) {
  const b = Buffer.from(hex, 'hex'); let o = 0;
  const vi = () => { const x = b[o++]; if (x < 0xfd) return x; if (x === 0xfd) { const v = b.readUInt16LE(o); o += 2; return v; } const v = b.readUInt32LE(o); o += 4; return v; };
  const bytes = (n) => { const s = b.subarray(o, o + n); o += n; return Buffer.from(s); };
  const vbytes = () => bytes(vi());
  const conf = (n) => { const p = b[o]; if (p === 0) return bytes(1); if (p === 1) return bytes(1 + n); return bytes(33); };
  o += 4; const flags = b[o++];
  const nIn = vi();
  for (let i = 0; i < nIn; i++) { o += 32; const n = b.readUInt32LE(o); o += 4; vbytes(); o += 4; if (n !== 0xffffffff && (n & 0x80000000)) { o += 64; conf(8); conf(8); } }
  const nOut = vi(); const outs = [];
  for (let i = 0; i < nOut; i++) outs.push({ asset: conf(32), value: conf(8), nonce: conf(32), script: vbytes() });
  o += 4;
  if (flags & 1) {
    for (let i = 0; i < nIn; i++) { vbytes(); vbytes(); for (let k = vi(); k > 0; k--) vbytes(); for (let k = vi(); k > 0; k--) vbytes(); }
    for (let i = 0; i < nOut; i++) { outs[i].surjection = vbytes(); outs[i].rangeproof = vbytes(); }
  }
  return outs;
}

const procs = [];
let shim = null, box = null, shots = null, failed = false;
const rpc = { url: `http://127.0.0.1:${P(2)}/`, auth: 'u:p' };
const call = (m, p = []) => warm(() => rpcCall(rpc, m, p));
const wcall = (m, p = []) => warm(() => rpcCall({ ...rpc, url: rpc.url + 'wallet/bank' }, m, p));
const pcall = (m, p = []) => warm(() => rpcCall({ url: `http://127.0.0.1:${P(0)}/`, auth: 'u:p' }, m, p));
try {
  // ---- the chain: a regtest parent and the anchored chain, X and Y issued, fees in both ----
  for (const d of ['parent', 'node']) fs.mkdirSync(path.join(WORK, d));
  procs.push(spawn(EXE, [`-datadir=${path.join(WORK, 'parent')}`, '-chain=regtest', `-rpcport=${P(0)}`, `-port=${P(1)}`, '-listen=0', '-server',
    '-printtoconsole=0', '-rpcuser=u', '-rpcpassword=p', '-disablewallet'], { stdio: 'ignore' }));
  for (let i = 0; ; i++) { try { await pcall('getblockcount'); break; } catch (e) { if (i > 300) throw e; await sleep(200); } }
  const burn = (await pcall('getdescriptorinfo', ['raw(51)'])).descriptor;
  await pcall('generatetodescriptor', [5, burn]);
  procs.push(spawn(EXE, [`-datadir=${path.join(WORK, 'node')}`, '-chain=elementsregtest', '-con_bitcoin_anchor=1', '-validateanchor=1', '-mainchainrpchost=127.0.0.1',
    `-mainchainrpcport=${P(0)}`, '-mainchainrpcuser=u', '-mainchainrpcpassword=p', '-parentgenesisblockhash=0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206',
    '-anchorpollinterval=1', '-anchorminconf=1', `-rpcport=${P(2)}`, `-port=${P(3)}`, '-listen=0', '-server',
    '-printtoconsole=0', '-rpcuser=u', '-rpcpassword=p', '-txindex=1', '-par=1', '-initialfreecoins=2100000000000000',
    '-anyonecanspendaremine=1', '-blindedaddresses=0', '-con_default_blinded_addresses=0', '-validatepegin=0', '-con_parent_chain_signblockscript=51',
    '-con_any_asset_fees=1', '-fallbackfee=0.0001', '-maxtxfee=100'], { stdio: 'ignore' }));
  for (let i = 0; ; i++) { try { await call('getblockcount'); break; } catch (e) { if (i > 300) throw e; await sleep(200); } }
  await sleep(2000);
  await call('createwallet', ['bank']);
  const mine = async (n = 1) => call('generatetoaddress', [n, await wcall('getnewaddress')]);
  await mine(101); await wcall('rescanblockchain');
  const policy = (await call('getsidechaininfo')).pegged_asset;
  const genesis = await call('getblockhash', [0]);
  const issue = async (n, token = 0) => { const r = await wcall('issueasset', { assetamount: n, tokenamount: token, blind: false, fee_asset: 'bitcoin' }); await mine(1); return r; };
  const X = (await issue(1000)).asset, Y = (await issue(1000)).asset;
  const rates = await call('getfeeexchangerates'); rates[X] = COIN; rates[Y] = COIN;
  await call('setfeeexchangerates', [rates]);
  shim = await startEsploraShim({ rpc, port: P(4) });
  box = await startBox({ port: P(5), esplora: shim.url, relay: null, rpc, site: null,
    assets: { [X]: ['GOLD', 'Gold (test)', 8], [Y]: ['USDX', 'Dollar (test)', 8] }, prices: { GOLD: 1000, USDX: 1, SEQ: 0.37, tBTC: 84200 } });
  say(`chain: X (GOLD) ${X}, Y (USDX) ${Y}, node pids ${procs.map((p) => p.pid).join(', ')}`);

  // ---- the extension, in Node, pointed at the chain ----
  register(pathToFileURL(path.join(ROOT, 'test/regtest/loader.mjs')).href, { data: { base: box.url, t4: 'http://127.0.0.1:9/', policyAsset: policy, genesis, recordsV2Height: null } });
  await import(pathToFileURL(path.join(ROOT, 'test/regtest/sw-stubs.mjs')).href);
  const opened = [];
  globalThis.chrome.tabs.create = async ({ url }) => { opened.push(url); return { id: opened.length }; };
  const lwk = await import(pathToFileURL(path.join(ROOT, 'pkg/lwk_wasm.js')).href);
  lwk.initSync({ module: fs.readFileSync(path.join(ROOT, 'pkg/lwk_wasm_bg.wasm')) });
  const engine = await import(pathToFileURL(path.join(ROOT, 'src/engine.js')).href);
  await import(pathToFileURL(path.join(ROOT, 'background.js')).href);
  const router = await import(pathToFileURL(path.join(ROOT, 'src/provider-router.js')).href);
  const perms = await import(pathToFileURL(path.join(ROOT, 'src/permissions.js')).href);
  const vault = await import(pathToFileURL(path.join(ROOT, 'src/vault.js')).href);
  const A = await import(pathToFileURL(path.join(ROOT, 'src/assets.js')).href);
  const ui = globalThis.__sw.ui;
  await perms.grant(ORIGIN);
  const ask = (m, p) => router.handleDappRequest(ORIGIN, m, p);
  await vault.vaultCreate(PHRASE, 'regtest-only');
  await engine.ensureOpen();
  await Promise.allSettled([A.loadRegistry(), A.loadPrices(), A.fetchFeeRates()]);

  // ---- the web wallet's page channel on the same wallet and kit (WEB) ----
  let web = null;
  if (WEB) {
    const { mountPageApi } = await import(pathToFileURL(path.join(WEB, 'wallet-api.js')).href);
    // index.html's site functions for a site's transaction (scope, scriptAddress), over this
    // wallet's kit objects; the dialog is rejected, so nothing is signed through it here.
    const site = {
      unlocked: () => true, account: () => ({ network: 'sequentia-regtest', address: engine.currentAddress(false).address }),
      scope: (b64, allow) => {
        let p; try { p = new lwk.Pset(String(b64)); } catch { throw new Error('this wallet cannot read that transaction, so it signs nothing'); }
        return JSON.parse(engine.getWollet().signingScope(p, allow));
      },
      scriptAddress: (hex) => engine.scriptAddress(hex),
      signPset: async () => { throw new Error('not signed through the page here'); },
    };
    const posted = [], shown = [];
    const ch = { postMessage: (m) => posted.push(m), onmessage: null };
    mountPageApi({ leaves: { mode: () => 'user', isOpen: () => false }, assetMeta: (h) => A.assetMeta(h),
      fmtAtoms: (a, p) => { const b = 10n ** BigInt(p); const f = (a % b).toString().padStart(p, '0').replace(/0+$/, ''); return (a / b).toString() + (f ? '.' + f : ''); },
      confirm: async (d) => { shown.push(d); return shown.length === 1; }, channel: ch, site });
    const askCh = async (msg) => { const n = posted.length; ch.onmessage({ data: msg }); for (let i = 0; i < 4000 && posted.length === n; i++) await sleep(5); return posted[posted.length - 1]; };
    ch.onmessage({ data: { type: 'hello', from: 's' } });
    const wid = posted.pop().wallet;
    let id = 1;
    const req = (method, params) => askCh({ type: 'request', id: id++, from: 's', wallet: wid, page: 'https://sequentiatestnet.com/lending/', method, params });
    await req('connect');
    web = {
      // The page's dialog rows for the same request (its dialog is rejected), or its refusal.
      async rows(params) {
        const n = shown.length;
        const a = await req('signPset', params);
        return shown.length > n ? shown.pop().rows.filter(([k]) => k !== 'Asked by') : { refused: a.error };
      },
    };
    say('the web wallet\'s wallet-api.js answers on the same wallet and kit');
  }

  // Approval screenshots: approval/approval.html as the extension serves it, its one message
  // to the service worker answered with the approval the router made.
  if (CHROME && EVIDENCE) {
    const pending = new Map();
    const server = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://x');
      if (u.pathname === '/__approval.json') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(pending.get(u.searchParams.get('id')))); return; }
      if (u.pathname === '/approval/approval.html') {
        const html = fs.readFileSync(path.join(ROOT, 'approval/approval.html'), 'utf8').replace('<script type="module"',
          `<script>window.chrome={runtime:{lastError:null,sendMessage:(m,cb)=>{fetch('/__approval.json'+location.search).then(r=>r.json()).then(a=>cb({ok:true,result:{approval:a,unlocked:true}}))}},tabs:{getCurrent(){}}};</script><script type="module"`);
        res.writeHead(200, { 'content-type': 'text/html' }); res.end(html); return;
      }
      const f = path.normalize(path.join(ROOT, u.pathname));
      if (!f.startsWith(ROOT) || !fs.existsSync(f) || !fs.statSync(f).isFile()) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { 'content-type': f.endsWith('.js') ? 'text/javascript' : f.endsWith('.css') ? 'text/css' : 'application/octet-stream' }); res.end(fs.readFileSync(f));
    });
    await new Promise((r) => server.listen(P(6), '127.0.0.1', r));
    shots = {
      server,
      async take(name, approval) {
        const id = String(pending.size + 1);
        pending.set(id, approval);
        const file = path.join(EVIDENCE, name + '.png');
        const profile = fs.mkdtempSync(path.join(WORK, 'chrome-'));
        const c = spawn(CHROME, ['--headless', '--disable-gpu', '--use-angle=swiftshader', `--user-data-dir=${profile}`, '--no-first-run',
          '--hide-scrollbars', '--window-size=480,1000', '--virtual-time-budget=4000', `--screenshot=${file}`, `http://127.0.0.1:${P(6)}/approval/approval.html?id=${id}`], { stdio: 'ignore' });
        const code = await new Promise((r) => c.once('exit', r));
        assert.equal(code, 0, 'the headless shell exited ' + code);
        say(`  screenshot ${path.basename(file)} (pid ${c.pid}, exited)`);
      },
    };
  }

  // Asks; when an approval opens, reads it as the page reads it, screenshots it, compares it with
  // the web wallet's dialog, and decides it.
  async function approve(name, params, decide = true) {
    const webRows = web ? await web.rows(params) : null;
    const before = opened.length;
    const pending = ask('signPset', params);
    pending.catch(() => {});
    for (let i = 0; i < 400 && opened.length === before; i++) await sleep(25);
    if (opened.length === before) return { result: await pending, shown: null };
    const id = new URL(opened.at(-1)).searchParams.get('id');
    const { approval } = await ui('approval.get', { id });
    if (shots) await shots.take(name, approval);
    if (web) {
      assert.deepEqual(webRows, approval.display.rows, name + ': the web wallet says the same thing');
      say(`  ${name}: the web wallet's dialog has the same rows`);
    }
    await ui('approval.decide', { id, approve: decide, shown: approval.display.digest });
    return { result: decide ? await pending : await pending.catch((e) => e.message), shown: approval.display };
  }
  const page = (d) => [d.text, ...(d.rows || []).map(([k, v]) => `${k}: ${v}`)].join('\n    ');
  async function refused(label, params, want) {
    const webRefusal = web ? await web.rows(params) : null;
    const before = opened.length;
    const pending = ask('signPset', params);
    let err = null;
    pending.catch((e) => { err = e; });
    for (let i = 0; i < 400 && !err && opened.length === before; i++) await sleep(25);
    if (opened.length !== before) {
      const id = new URL(opened.at(-1)).searchParams.get('id');
      await ui('approval.decide', { id, approve: false });
      throw new Error(label + ': an approval opened where a refusal was expected');
    }
    assert.ok(err, label + ': refused');
    assert.match(err.message, want);
    if (web) assert.deepEqual(webRefusal, { refused: err.message }, label + ': the web wallet refuses alike');
    say(`${label}: refused before any approval${web ? ', by both wallets' : ''}: ${err.message}`);
  }

  // ---- coins ----
  const me = engine.currentAddress(false).address;
  const meConf = engine.currentAddress(true).address;
  const other = await wcall('getnewaddress', ['', 'bech32']), other2 = await wcall('getnewaddress', ['', 'bech32']);
  const coins = [];
  for (let k = 0; k < 27; k++) {
    if (k === 20) await mine(1);   // the node's wallet spends no change behind 25 unconfirmed transactions
    coins.push(await wcall('sendtoaddress', { address: me, amount: 10, assetlabel: X, fee_asset_label: 'bitcoin' }));
  }
  const confCoin = await wcall('sendtoaddress', { address: meConf, amount: 10, assetlabel: X, fee_asset_label: 'bitcoin' });
  await mine(1);   // the node's wallet spends no change behind 25 unconfirmed transactions
  // The other wallet's USDX in several coins, so a case that blinds its change away leaves it others.
  {
    const to = [];
    for (let k = 0; k < 4; k++) to.push(await wcall('getnewaddress', ['', 'bech32']));
    await wcall('sendmany', { dummy: '', amounts: Object.fromEntries(to.map((a) => [a, 100])), output_assets: Object.fromEntries(to.map((a) => [a, Y])), fee_asset: policy });
  }
  await mine(1);
  await engine.sync();
  const vout = async (txid, addr) => (await call('getrawtransaction', [txid, true])).vout.findIndex((o) => o.scriptPubKey && o.scriptPubKey.address === addr);
  let next = 0;
  const coin = async () => { const txid = coins[next++]; return { txid, vout: await vout(txid, me) }; };
  // A coin of the other wallet's in the clear (zero blinders), of `asset`, holding at least `min`.
  const bankCoin = async (asset, min) => {
    const all = await wcall('listunspent');
    const u = all.find((x) => x.asset === asset && x.amount >= min && (!x.amountblinder || /^0+$/.test(x.amountblinder)));
    if (!u) throw new Error('no coin in the clear of ' + asset + ': ' + JSON.stringify(all.filter((x) => x.asset === asset).map((x) => [x.amount, x.amountblinder, x.confirmations])));
    return { txid: u.txid, vout: u.vout, amount: u.amount };
  };
  say(`the wallet ${me} holds ${coins.length} coins of 10 GOLD in the clear and one of 10 GOLD blinded to its own key; another wallet's addresses ${other}, ${other2}`);

  // A site's PSET over these coins: outputs [{ address | 'fee', amount, asset? }], X unless named.
  async function sitePset(ins, outs, locktime = 0) {
    assert.ok([-1, outs.length - 1].includes(outs.findIndex((o) => o.address === 'fee')), 'the fee output goes last');
    const p = await call('createpsbt', [ins, outs.map((o) => (o.address === 'fee' ? { fee: o.amount } : { [o.address]: o.amount, asset: o.asset || X })), locktime]);
    const d = parse(await call('utxoupdatepsbt', [p]));
    for (const [n, o] of outs.entries()) set(d.outputs[n], PROP_ASSET, assetBytes(o.asset || X));
    return d;
  }
  const withType = (d, i, t) => { if (t != null) set(d.inputs[i], Buffer.from([0x03]), u32(t)); return d; };
  const sigType = (b64, i) => { const s = parse(b64).inputs[i].find(([k]) => k[0] === 0x02 && k.length === 34); return s ? s[1][s[1].length - 1] : null; };
  const sigOnto = (from, d, i = 0) => { for (const [k, v] of parse(from).inputs[i]) if (k[0] === 0x02 && k.length === 34) set(d.inputs[i], k, v); };
  const wu = (d, i) => d.inputs[i].find(([k]) => k.length === 1 && k[0] === 0x01)[1];
  // The node's createrawtransaction writes the fee output in the policy asset: the site writes its own.
  const feeIn = (d, asset) => { for (const o of d.outputs) { const sc = o.find(([k]) => k.length === 1 && k[0] === 0x04); if (sc && sc[1].length === 0) set(o, PROP_ASSET, assetBytes(asset)); } return d; };
  const noOrigins = (b64) => { const d = parse(b64); return !d.inputs.some((m) => m.some(([k]) => (k[0] === 0x06 || k[0] === 0x16) && k.length > 1)) && !d.outputs.some((m) => m.some(([k]) => (k[0] === 0x02 || k[0] === 0x07) && k.length > 1)); };
  async function mineHex(label, hex) {
    const blk = await call('generateblock', [other, [hex]]);
    const tx = await call('getrawtransaction', [(await call('decoderawtransaction', [hex])).txid, true, blk.hash]);
    say(`  ${label}: ${tx.txid} is in block ${blk.hash}: ` + tx.vout.map((o, n) => `out ${n} ${o.value ?? 'blinded'} ${o.asset === X ? 'GOLD' : o.asset === Y ? 'USDX' : o.asset ? o.asset.slice(0, 8) : ''} to ${o.scriptPubKey.address === me ? 'this wallet' : o.scriptPubKey.address || 'fee'}`).join('; '));
    return tx;
  }

  // ---- r16 r17: all, absent and written ----
  let spentCoin = null;
  for (const [label, t] of [['r17 all (absent)', null], ['r17 all (0x01)', 0x01]]) {
    const c = await coin();
    const d = withType(await sitePset([c], [{ address: other, amount: 3 }, { address: me, amount: 6.999 }, { address: 'fee', amount: 0.001 }]), 0, t);
    const { result, shown } = await approve(label.replace(/\W+/g, '_'), { pset: serialize(d) });
    say(`${label}: 3 GOLD to another wallet, 6.999 GOLD change, 0.001 GOLD fee; approval:\n    ${page(shown)}`);
    assert.deepEqual(shown.rows, [['You send', '3.001 GOLD'], ['Payment', `3 GOLD to ${other}`], ['Network fee', '0.001 GOLD for the whole transaction; what your coins pay of it is in You send']]);
    assert.equal(shown.pset, undefined, 'no PSET blob outside developer mode');
    assert.doesNotMatch(shown.text, /PSET/);
    assert.equal(sigType(result.pset, 0), 0x01);
    assert.ok(noOrigins(result.pset), 'no key origin goes back');
    const fin = await call('finalizepsbt', [result.pset]);
    const tx = await mineHex(label, fin.hex);
    const feeOut = tx.vout.find((o) => o.scriptPubKey.type === 'fee');
    assert.equal(feeOut.value, 0.001); assert.equal(feeOut.asset, X);
    say(`  r16: the block records a fee of ${feeOut.value} GOLD, the fee shown`);
    spentCoin = c;
  }
  await engine.sync();

  // ---- r17 refused before any approval ----
  const one = async (t, allow) => { const c = await coin(); next--; const d = withType(await sitePset([c], [{ address: other, amount: 3 }, { address: me, amount: 6.999 }, { address: 'fee', amount: 0.001 }]), 0, t); return { pset: serialize(d), ...(allow ? { allowSighash: allow } : {}) }; };
  await refused('r17 single (0x03) undeclared', await one(0x03), /hash type single, which the site did not declare \(allowSighash: "single"\)/);
  await refused('r17 all|anyonecanpay (0x81) undeclared', await one(0x81), /which the site did not declare \(allowSighash: "all\|anyonecanpay"\)/);
  await refused('r17 single|anyonecanpay (0x83) undeclared', await one(0x83), /which the site did not declare \(allowSighash: "single\|anyonecanpay"\)/);
  await refused('r17 single|anyonecanpay declared as single', await one(0x83, 'single'), /which the site did not declare/);
  await refused('r17 none (0x02)', await one(0x02), /cover none of the outputs/);
  await refused('r17 none|anyonecanpay (0x82), declared single|anyonecanpay', await one(0x82, 'single|anyonecanpay'), /cover none of the outputs/);
  await refused('r17 none declared', await one(0x02, 'none'), /allowSighash: "none" covers no output, and this wallet never signs it/);
  await refused('r17 none with the rangeproof flag (0x42)', await one(0x42), /cover none of the outputs/);
  await refused('r15 single|anyonecanpay with the rangeproof flag (0xc3)', await one(0xc3, 'single|anyonecanpay'), /the rangeproof flag\), which this wallet does not sign with/);
  await refused('r15 all with the rangeproof flag (0x41)', await one(0x41), /the rangeproof flag\)/);
  await refused('r17 default (0x00) on a segwit v0 key', await one(0x00), /hash type default, which this wallet does not sign with/);
  await refused('r17 0x04', await one(0x04), /hash type 0x04, which this wallet does not sign with/);
  await refused('r17 0xff', await one(0xff), /hash type 0xff, which this wallet does not sign with/);
  await refused('r17 a name the kit does not use', await one(0x83, 'SIGHASH_SINGLE'), /is not a hash type name/);
  {
    const cs = [await coin(), await coin(), await coin()];
    const d = withType(await sitePset(cs, [{ address: other, amount: 29.999 }, { address: 'fee', amount: 0.001 }]), 2, 0x83);
    await refused('r14 single|anyonecanpay declared, no output at the input\'s index', { pset: serialize(d), allowSighash: 'single|anyonecanpay' }, /input 2 asks for a signature with hash type single\|anyonecanpay, and the transaction has no output 2/);
    next -= 3;
  }
  // ---- r6 r7 r8 r9: whose coin, and as the wallet holds it ----
  await refused('r6 not a PSET', { pset: 'bm90IGEgcHNldA==' }, /^this wallet cannot read that transaction, so it signs nothing$/);
  {
    const u = await bankCoin(X, 1);
    const d = await sitePset([{ txid: u.txid, vout: u.vout }], [{ address: other2, amount: Number((u.amount - 0.001).toFixed(8)) }, { address: 'fee', amount: 0.001 }]);
    await refused('r6 another wallet\'s coin only', { pset: serialize(d) }, /^this wallet holds none of the inputs in that transaction$/);
  }
  {
    // The wallet's coin spent in r17 above, offered again, with the witness utxo a coin of the
    // same shape has (same script, asset and value).
    const c = await coin(); next--;
    const twin = await sitePset([c], [{ address: other, amount: 9.999 }, { address: 'fee', amount: 0.001 }]);
    const d = parse(await call('createpsbt', [[spentCoin], [{ [other]: 9.999, asset: X }, { fee: 0.001 }]]));
    for (const o of d.outputs) set(o, PROP_ASSET, assetBytes(X));
    set(d.inputs[0], Buffer.from([0x01]), wu(twin, 0));
    await refused('r6 a coin of the wallet it no longer holds', { pset: serialize(d) }, /input 0 spends a coin of this wallet that it does not hold unspent/);
  }
  {
    const c = await coin(); next--;
    const d = await sitePset([c], [{ address: other, amount: 9.999 }, { address: 'fee', amount: 0.001 }]);
    const w = wu(d, 0);
    set(d.inputs[0], Buffer.from([0x01]), Buffer.concat([w.subarray(0, 33), Buffer.from('08' + G.slice(2), 'hex'), w.subarray(42)]));
    await refused('r7/r8 the wallet\'s coin with a value commitment for its value', { pset: serialize(d) }, /input 0 describes this wallet's coin differently from the coin the wallet holds/);
  }
  {
    // r12: the wallet's coin marked as a peg-in (the peg-in flag of its output index).
    const c = await coin(); next--;
    const d = await sitePset([c], [{ address: other, amount: 9.999 }, { address: 'fee', amount: 0.001 }]);
    set(d.inputs[0], Buffer.from([0x0f]), u32(c.vout | 0x40000000));
    await refused('r12 the wallet\'s coin marked as a peg-in', { pset: serialize(d) }, /input 0 claims this wallet's coin is a peg-in; it signs nothing/);
  }
  {
    // A: the wallet's 10 GOLD written as 10 USDX; the site pays the wallet 10 USDX.
    const c = await coin(); next--;
    const u = await bankCoin(Y, 50);
    const d = await sitePset([c, { txid: u.txid, vout: u.vout }], [{ address: me, amount: 10, asset: Y }, { address: other, amount: 10 }, { address: other2, amount: Number((u.amount - 10.001).toFixed(8)), asset: Y }, { address: 'fee', amount: 0.001, asset: Y }]);
    const w = wu(d, 0);
    set(d.inputs[0], Buffer.from([0x01]), Buffer.concat([w.subarray(0, 1), assetBytes(Y), w.subarray(33)]));
    await refused('r9 the wallet\'s GOLD coin written as USDX (all)', { pset: serialize(d) }, /input 0 describes this wallet's coin differently from the coin the wallet holds/);
    const d2 = withType(await sitePset([c], [{ address: me, amount: 9 }]), 0, 0x83);
    const w2 = wu(d2, 0);
    set(d2.inputs[0], Buffer.from([0x01]), Buffer.concat([w2.subarray(0, 1), assetBytes(Y), w2.subarray(33)]));
    await refused('r9 the same under a declared resting order', { pset: serialize(d2), allowSighash: 'single|anyonecanpay' }, /input 0 describes this wallet's coin differently/);
  }

  // ---- r13: explicit amounts beside commitments; the approval reads what is signed ----
  {
    const c = await coin();
    const meC = await call('createblindedaddress', [me, G]), otherC = await call('createblindedaddress', [other, G]);
    const raw = await call('createrawtransaction', [[c], [{ [meC]: 0.001, asset: X }, { [otherC]: 9.998, asset: X }, { fee: 0.001, asset: X }]]);
    const z = '00'.repeat(32);
    const blinded = await call('rawblindrawtransaction', [raw, [z], [10], [X], [z]]);
    const real = readTx(blinded);
    const d = await sitePset([c], [{ address: me, amount: 6.999 }, { address: other, amount: 3 }, { address: 'fee', amount: 0.001 }]);
    for (const n of [0, 1]) {
      set(d.outputs[n], prop(0x01), real[n].value); set(d.outputs[n], prop(0x03), real[n].asset);
      set(d.outputs[n], prop(0x07), real[n].nonce); set(d.outputs[n], prop(0x04), real[n].rangeproof); set(d.outputs[n], prop(0x05), real[n].surjection);
    }
    const { result, shown } = await approve('r13_explicit_beside_commitments', { pset: serialize(d) });
    say(`r13 the site's PSET says 6.999 GOLD to the wallet and 3 GOLD to the site in the clear, beside commitments to 0.001 GOLD (the wallet's script, the site's key) and 9.998 GOLD; approval:\n    ${page(shown)}`);
    assert.deepEqual(shown.rows, [['You send', '10 GOLD'], ['Payment', `a hidden amount (amount and asset cannot be read) to ${other}`], ['Network fee', '0.001 GOLD for the whole transaction; what your coins pay of it is in You send'], ['Note', 'A hidden payment to this wallet is not counted: whoever built this transaction can make it one this wallet can never read or spend.']]);
    const s = parse(result.pset);
    for (const n of [0, 1]) s.outputs[n] = s.outputs[n].filter(([k]) => !(k.length === 1 && k[0] === 0x03) && !k.equals(PROP_ASSET));
    const fin = await call('finalizepsbt', [serialize(s)]);
    assert.ok(fin.complete);
    await mineHex('r13 the signed transaction', fin.hex);
    say('  r13: the wallet gave its 10 GOLD coin and counts nothing it received: the approval said 10 GOLD sent');
  }

  // ---- r11: an issuance on the wallet's coin; r5: another coin issuing ----
  {
    const iss = await issue(100, 1);
    const tok = await wcall('sendtoaddress', { address: me, amount: 1, assetlabel: iss.token, fee_asset_label: 'bitcoin' });
    await mine(1); await engine.sync();
    const tc = { txid: tok, vout: await vout(tok, me) };
    const u = await bankCoin(Y, 5);
    const raw = await call('createrawtransaction', [[tc, { txid: u.txid, vout: u.vout }], [{ [me]: 1, asset: iss.token }, { [other2]: Number((u.amount - 0.001).toFixed(8)), asset: Y }, { fee: 0.001, asset: Y }]]);
    const re = await call('rawreissueasset', [raw, [{ asset_amount: 1000000, asset_address: other, input_index: 0, asset_blinder: '00'.repeat(32), entropy: iss.entropy }]]);
    const d = parse(await call('utxoupdatepsbt', [await call('converttopsbt', [re.hex])]));
    for (const [n, o] of (await call('decoderawtransaction', [re.hex])).vout.entries()) if (o.asset && !d.outputs[n].some(([k]) => k.equals(PROP_ASSET))) set(d.outputs[n], PROP_ASSET, assetBytes(o.asset));
    feeIn(d, Y);
    await refused('r11 the wallet\'s reissuance token reissuing 1,000,000 units to the site', { pset: serialize(d) }, /input 0 would issue an asset with this wallet's coin; this wallet does not sign that for a site/);
  }
  {
    const iss = await issue(100, 1);
    const tokU = (await wcall('listunspent')).find((x) => x.asset === iss.token);
    const c = await coin();
    const raw = await call('createrawtransaction', [[c, { txid: tokU.txid, vout: tokU.vout }], [{ [other]: 3, asset: X }, { [me]: 6.999, asset: X }, { [other2]: 1, asset: iss.token }, { fee: 0.001, asset: X }]]);
    const re = await call('rawreissueasset', [raw, [{ asset_amount: 50, asset_address: other2, input_index: 1, asset_blinder: '00'.repeat(32), entropy: iss.entropy }]]);
    const d = parse(await call('utxoupdatepsbt', [await call('converttopsbt', [re.hex])]));
    for (const [n, o] of (await call('decoderawtransaction', [re.hex])).vout.entries()) if (o.asset && !d.outputs[n].some(([k]) => k.equals(PROP_ASSET))) set(d.outputs[n], PROP_ASSET, assetBytes(o.asset));
    feeIn(d, X);
    const { result, shown } = await approve('r5_another_coin_issues', { pset: serialize(d) });
    say(`r5 the site's own token reissues 50 units in the transaction; approval:\n    ${page(shown)}`);
    assert.deepEqual(shown.rows[0], ['You send', '3.001 GOLD']);
    assert.ok(shown.rows.some(([k, v]) => k === 'Payment' && v === `3 GOLD to ${other}`));
    assert.ok(shown.rows.some(([k, v]) => k === 'Network fee' && v === '0.001 GOLD for the whole transaction; what your coins pay of it is in You send'));
    // The reissued asset has no name in either wallet, which show it by the start of its id: the
    // note counts it in its smallest units (grouped in threes) and says so.
    assert.deepEqual(shown.rows.at(-1), ['Note', `Another coin in this transaction creates 5 000 000 000 of the smallest units of an asset this wallet has no name for (${iss.asset.slice(0, 8)}…); none of yours are used for it.`]);
    const bank = await wcall('walletprocesspsbt', [result.pset]);
    const fin = await call('finalizepsbt', [bank.psbt]);
    assert.ok(fin.complete);
    await mineHex('r5 the transaction, completed by the token\'s holder', fin.hex);
  }

  // ---- r2: a lock time, named only when a node enforces it ----
  {
    // Every sequence final: no node enforces the lock time, so the approval says nothing of it, and
    // the transaction is mined at once.
    const h = (await call('getblockcount')) + 100;
    const c = await coin();
    const d = await sitePset([c], [{ address: other, amount: 3 }, { address: me, amount: 6.999 }, { address: 'fee', amount: 0.001 }], h);
    set(d.inputs[0], Buffer.from([0x10]), u32(0xffffffff));
    const { result, shown } = await approve('r2_lock_time_not_enforced', { pset: serialize(d) });
    say(`r2 a lock time of block ${h}, every sequence final; approval:\n    ${page(shown)}`);
    assert.ok(!shown.rows.some(([, v]) => /cannot be confirmed/.test(v)), 'no lock-time note');
    await mineHex('r2 every sequence final', (await call('finalizepsbt', [result.pset])).hex);
    say(`  r2: mined at height ${await call('getblockcount')}, ${h - (await call('getblockcount'))} blocks before the lock time`);
  }
  {
    // The signed coin's sequence not final: the lock time binds and the approval says so.
    const tip = await call('getblockcount');
    const h = tip + 3;
    const c = await coin();
    const d = await sitePset([c], [{ address: other, amount: 3 }, { address: me, amount: 6.999 }, { address: 'fee', amount: 0.001 }], h);
    set(d.inputs[0], Buffer.from([0x10]), u32(0xfffffffe));
    const { result, shown } = await approve('r2_lock_time', { pset: serialize(d) });
    say(`r2 a lock time of block ${h}, the signed coin's sequence not final; approval:\n    ${page(shown)}`);
    assert.deepEqual(shown.rows.at(-1), ['Note', `It cannot be confirmed until after block ${h}.`]);
    const hex = (await call('finalizepsbt', [result.pset])).hex;
    for (;;) {
      const height = (await call('getblockcount')) + 1;
      if (height > h) break;
      await assert.rejects(call('generateblock', [other, [hex]]), /bad-txns-nonfinal/);
      say(`  r2: block ${height} refuses it (bad-txns-nonfinal)`);
      await mine(1);
    }
    await mineHex(`r2 in block ${(await call('getblockcount')) + 1}`, hex);
  }

  // ---- blinded: the wallet's coin blinded to its own key, payments blinded ----
  {
    const cc = { txid: confCoin, vout: await vout(confCoin, me) };
    const u = engine.getWollet().utxos().find((x) => x.outpoint().txid().toString() === confCoin);
    const sec = u.unblinded();
    const otherC = await call('createblindedaddress', [other, G]);
    const raw = await call('createrawtransaction', [[cc], [{ [otherC]: 3, asset: X }, { [meConf]: 6.999, asset: X }, { fee: 0.001, asset: X }]]);
    const blinded = await call('rawblindrawtransaction', [raw, [sec.valueBlindingFactor().toString()], [10], [X], [sec.assetBlindingFactor().toString()]]);
    // The site's PSET: the same transaction, its two payments carrying the blinded transaction's
    // commitments and proofs (the node's converttopsbt does not take a blinded transaction).
    const real = readTx(blinded);
    const d = await sitePset([cc], [{ address: other, amount: 3 }, { address: me, amount: 6.999 }, { address: 'fee', amount: 0.001 }]);
    for (const n of [0, 1]) {
      set(d.outputs[n], prop(0x01), real[n].value); set(d.outputs[n], prop(0x03), real[n].asset);
      set(d.outputs[n], prop(0x07), real[n].nonce); set(d.outputs[n], prop(0x04), real[n].rangeproof); set(d.outputs[n], prop(0x05), real[n].surjection);
    }
    const { result, shown } = await approve('blinded_site_transaction', { pset: serialize(d) });
    say(`blinded: the wallet's 10 GOLD coin blinded to its own key; 3 GOLD to the site blinded to the site's key, 6.999 GOLD change blinded to the wallet's key, 0.001 GOLD fee; approval:\n    ${page(shown)}`);
    assert.deepEqual(shown.rows, [['You send', '10 GOLD'], ['Payment', `a hidden amount (amount and asset cannot be read) to ${other}`], ['Network fee', '0.001 GOLD for the whole transaction; what your coins pay of it is in You send'], ['Note', 'A hidden payment to this wallet is not counted: whoever built this transaction can make it one this wallet can never read or spend.']]);
    const sp = parse(result.pset);
    for (const n of [0, 1]) sp.outputs[n] = sp.outputs[n].filter(([k]) => !(k.length === 1 && k[0] === 0x03) && !k.equals(PROP_ASSET));
    const fin = await call('finalizepsbt', [serialize(sp)]);
    assert.ok(fin.complete);
    await mineHex('blinded: the signed transaction', fin.hex);
  }

  // ---- R1 R2: payments blinded to the wallet's own key are not counted ----
  const HIDDEN = 'A hidden payment to this wallet is not counted: whoever built this transaction can make it one this wallet can never read or spend.';
  const FEE = (a) => a + ' for the whole transaction; what your coins pay of it is in You send';
  const meU = (await call('validateaddress', [meConf])).unconfidential;
  // Another valid range proof for output n of a blinded transaction, the wallet unable to open it.
  const swapProof = (blindedHex, n, script) => {
    const slip = /slip77\(([0-9a-f]{64})\)/.exec(engine.getWollet().descriptor().toString())[1];
    const key = crypto.createHmac('sha256', Buffer.from(slip, 'hex')).update(script).digest('hex');
    return execFileSync(SWAP, [blindedHex, String(n), key], { encoding: 'utf8' }).trim().split(' ')[0];
  };
  const inject = (d, real, ns) => { for (const n of ns) {
    set(d.outputs[n], prop(0x01), real[n].value); set(d.outputs[n], prop(0x03), real[n].asset);
    set(d.outputs[n], prop(0x07), real[n].nonce); set(d.outputs[n], prop(0x04), real[n].rangeproof); set(d.outputs[n], prop(0x05), real[n].surjection);
  } };
  const clearExplicit = (d, ns) => { for (const n of ns) d.outputs[n] = d.outputs[n].filter(([k]) => !(k.length === 1 && k[0] === 0x03) && !k.equals(PROP_ASSET)); };
  {
    // R1: 3 GOLD to the site and 6.999 GOLD change, both blinded, the change to the
    // wallet's own key (a site gets it from getAddress({ confidential: true })).
    const c = await coin();
    const otherC = await call('createblindedaddress', [other, G]);
    const raw = await call('createrawtransaction', [[c], [{ [otherC]: 3, asset: X }, { [meConf]: 6.999, asset: X }, { fee: 0.001, asset: X }]]);
    const z = '00'.repeat(32);
    const blinded = await call('rawblindrawtransaction', [raw, [z], [10], [X], [z]]);
    const real = readTx(blinded);
    const d = await sitePset([c], [{ address: other, amount: 3 }, { address: meU, amount: 6.999 }, { address: 'fee', amount: 0.001 }]);
    inject(d, real, [0, 1]);
    const { result, shown } = await approve('R1_change_blinded_to_the_wallet', { pset: serialize(d) });
    say(`R1 the wallet's 10 GOLD coin; 3 GOLD to the site and 6.999 GOLD change, both blinded, the change to the wallet's own key; approval:\n    ${page(shown)}`);
    assert.deepEqual(shown.rows, [['You send', '10 GOLD'], ['Payment', `a hidden amount (amount and asset cannot be read) to ${other}`], ['Network fee', FEE('0.001 GOLD')], ['Note', HIDDEN]]);
    const sp = parse(result.pset);
    if (SWAP) {
      const proof = swapProof(blinded, 1, real[1].script);
      set(sp.outputs[1], prop(0x04), Buffer.from(proof, 'hex'));
      say('  R1: after signing, the change\'s range proof replaced with another valid one the wallet cannot open');
    } else say('  R1: SWAP not given: mined as signed');
    clearExplicit(sp, [0, 1]);
    const fin = await call('finalizepsbt', [serialize(sp)]);
    assert.ok(fin.complete);
    const tx = await mineHex('R1 the signed transaction', fin.hex);
    if (SWAP) {
      await engine.sync();
      const sees = engine.getWollet().utxos().some((u) => u.outpoint().txid().toString() === tx.txid);
      assert.equal(sees, false, 'the wallet cannot open its change');
      say('  R1: the wallet cannot open the change; it lost the 10 GOLD coin, which is what the approval said it sends');
    }
  }
  {
    // R2: a resting order whose payment (5 USDX) is blinded to the wallet's own key, completed by
    // another wallet whose USDX change is blinded too.
    const c = await coin();
    const u = await bankCoin(Y, 6);
    const otherC = await call('createblindedaddress', [other2, G]);
    const change = Number((u.amount - 5.001).toFixed(8));
    const raw = await call('createrawtransaction', [[c, { txid: u.txid, vout: u.vout }], [{ [meConf]: 5, asset: Y }, { [other]: 10, asset: X }, { [otherC]: change, asset: Y }, { fee: 0.001, asset: Y }]]);
    const z = '00'.repeat(32);
    const blinded = await call('rawblindrawtransaction', [raw, [z, z], [10, u.amount], [X, Y], [z, z]]);
    const real = readTx(blinded);
    const outs = [{ address: meU, amount: 5, asset: Y }, { address: other, amount: 10 }, { address: other2, amount: change, asset: Y }, { address: 'fee', amount: 0.001, asset: Y }];
    const d = withType(await sitePset([c, { txid: u.txid, vout: u.vout }], outs), 0, 0x83);
    inject(d, real, [0, 2]);
    const { result, shown } = await approve('R2_resting_order_paid_hidden', { pset: serialize(d), allowSighash: 'single|anyonecanpay' });
    say(`R2 a resting order: the wallet's 10 GOLD for 5 USDX blinded to the wallet's own key; approval:\n    ${page(shown)}`);
    assert.deepEqual(shown.rows.filter(([k]) => ['You send', 'You receive', 'The one payment it covers'].includes(k)), [['The one payment it covers', 'a hidden amount to this wallet'], ['You send', '10 GOLD']]);
    assert.ok(shown.rows.some(([k, v]) => k === 'Note' && v === HIDDEN));
    const fill = await sitePset([c, { txid: u.txid, vout: u.vout }], outs);
    inject(fill, real, [0, 2]);
    sigOnto(result.pset, fill);
    if (SWAP) {
      set(fill.outputs[0], prop(0x04), Buffer.from(swapProof(blinded, 0, real[0].script), 'hex'));
      say('  R2: after signing, the payment\'s range proof replaced with another valid one the wallet cannot open');
    } else say('  R2: SWAP not given: completed as signed');
    clearExplicit(fill, [0, 2]);
    const fin = await call('finalizepsbt', [(await wcall('walletprocesspsbt', [serialize(fill)])).psbt]);
    assert.ok(fin.complete);
    await mineHex('R2 the order, completed by another wallet', fin.hex);
  }

  // ---- K1: every fee output, totalled per asset ----
  const le64 = (n) => { const b = Buffer.alloc(8); b.writeBigInt64LE(BigInt(n)); return b; };
  // A further fee output: the last output's map (the fee) with another amount and asset.
  const addFee = (d, asset, atoms) => {
    const f = d.outputs.at(-1).map(([k, v]) => [Buffer.from(k), Buffer.from(v)]);
    set(f, Buffer.from([0x03]), le64(atoms)); set(f, PROP_ASSET, assetBytes(asset));
    d.outputs.push(f);
    set(d.global, Buffer.from([0x05]), Buffer.from([d.outputs.length]));
    return d;
  };
  const feesIn = (tx) => tx.vout.filter((o) => o.scriptPubKey.type === 'fee').map((o) => `${o.value} ${o.asset === X ? 'GOLD' : o.asset === Y ? 'USDX' : o.asset}`);
  {
    const c = await coin();
    const d = addFee(await sitePset([c], [{ address: other, amount: 3 }, { address: me, amount: 6.997 }, { address: 'fee', amount: 0.001 }]), X, 200000);
    const { result, shown } = await approve('K1_two_fees_one_asset', { pset: serialize(d) });
    say(`K1 two fee outputs, 0.001 and 0.002 GOLD; approval:\n    ${page(shown)}`);
    assert.deepEqual(shown.rows, [['You send', '3.003 GOLD'], ['Payment', `3 GOLD to ${other}`], ['Network fee', FEE('0.003 GOLD')]]);
    const tx = await mineHex('K1 two fees', (await call('finalizepsbt', [result.pset])).hex);
    say(`  K1: the block's fee outputs: ${feesIn(tx).join(', ')}`);
  }
  {
    const c = await coin();
    const u = await bankCoin(Y, 1);
    const d = addFee(await sitePset([c, { txid: u.txid, vout: u.vout }], [{ address: other, amount: 3 }, { address: me, amount: 6.999 }, { address: other2, amount: Number((u.amount - 0.002).toFixed(8)), asset: Y }, { address: 'fee', amount: 0.001 }]), Y, 200000);
    const { result, shown } = await approve('K1_fees_in_two_assets', { pset: serialize(d) });
    say(`K1 fees in two assets, 0.001 GOLD from the wallet's coin and 0.002 USDX from another wallet's; approval:\n    ${page(shown)}`);
    // One fee row per asset, in the kit's order (by asset id); USDX has no balance change for this wallet.
    assert.deepEqual(shown.rows[0], ['You send', '3.001 GOLD']);
    assert.ok(shown.rows.some(([k, v]) => k === 'Payment' && v === `3 GOLD to ${other}`));
    assert.deepEqual(shown.rows.filter(([k]) => k === 'Network fee').sort(), [
      ['Network fee', FEE('0.001 GOLD')],
      ['Network fee', '0.002 USDX for the whole transaction; none of it comes out of your balance'],
    ]);
    const fin = await call('finalizepsbt', [(await wcall('walletprocesspsbt', [result.pset])).psbt]);
    assert.ok(fin.complete);
    const tx = await mineHex('K1 fees in two assets', fin.hex);
    say(`  K1: the block's fee outputs: ${feesIn(tx).join(', ')}`);
  }

  // ---- K2: another input's reissuance, outside a signature that covers only its own coin ----
  {
    const iss = await issue(100, 1);
    const tokU = (await wcall('listunspent')).find((x) => x.asset === iss.token);
    const c = await coin();
    const raw = await call('createrawtransaction', [[c, { txid: tokU.txid, vout: tokU.vout }], [{ [other]: 3, asset: X }, { [me]: 6.999, asset: X }, { [other2]: 1, asset: iss.token }, { fee: 0.001, asset: X }]]);
    const re = await call('rawreissueasset', [raw, [{ asset_amount: 50, asset_address: other2, input_index: 1, asset_blinder: '00'.repeat(32), entropy: iss.entropy }]]);
    const d = parse(await call('utxoupdatepsbt', [await call('converttopsbt', [re.hex])]));
    for (const [n, o] of (await call('decoderawtransaction', [re.hex])).vout.entries()) if (o.asset && !d.outputs[n].some(([k]) => k.equals(PROP_ASSET))) set(d.outputs[n], PROP_ASSET, assetBytes(o.asset));
    feeIn(d, X);
    withType(d, 0, 0x81);
    const { result, shown } = await approve('K2_reissuance_outside_the_signature', { pset: serialize(d), allowSighash: 'all|anyonecanpay' });
    say(`K2 under all|anyonecanpay, another input reissues 50 units; approval:\n    ${page(shown)}`);
    assert.ok(!shown.rows.some(([, v]) => /creates/.test(v)), 'no note on an input the signature leaves free');
    assert.ok(shown.rows.some(([, v]) => /covers every payment but only this coin/.test(v)));
    const sp = parse(result.pset);
    sp.inputs[0] = sp.inputs[0].filter(([k]) => !(k.length === 1 && k[0] === 0x03));
    const fin = await call('finalizepsbt', [(await wcall('walletprocesspsbt', [serialize(sp)])).psbt]);
    assert.ok(fin.complete);
    await mineHex('K2 completed by the token\'s holder', fin.hex);
  }

  // ---- K3: a relative lock on the signed coin ----
  {
    const fresh = await wcall('sendtoaddress', { address: me, amount: 10, assetlabel: X, fee_asset_label: 'bitcoin' });
    await mine(1); await engine.sync();
    const c = { txid: fresh, vout: await vout(fresh, me) };
    const d = await sitePset([c], [{ address: other, amount: 3 }, { address: me, amount: 6.999 }, { address: 'fee', amount: 0.001 }]);
    set(d.inputs[0], Buffer.from([0x10]), u32(3));
    const { result, shown } = await approve('K3_relative_lock_blocks', { pset: serialize(d) });
    say(`K3 the signed coin's sequence is a relative lock of 3 blocks (the coin has 1 confirmation); approval:\n    ${page(shown)}`);
    assert.ok(shown.rows.some(([k, v]) => k === 'Note' && v === 'This transaction cannot confirm until 3 blocks after your coin of 10 GOLD confirmed.'));
    const hex = (await call('finalizepsbt', [result.pset])).hex;
    await assert.rejects(call('generateblock', [other, [hex]]), /bad-txns-nonfinal/);
    say('  K3: a block now refuses it (bad-txns-nonfinal), as the note said');
    await mine(2);
    await mineHex('K3 two blocks later', hex);
  }
  {
    const c = await coin(); next--;
    const d = await sitePset([c], [{ address: other, amount: 3 }, { address: me, amount: 6.999 }, { address: 'fee', amount: 0.001 }]);
    set(d.inputs[0], Buffer.from([0x10]), u32(0x0040000a));
    const { result, shown } = await approve('K3_relative_lock_time', { pset: serialize(d) }, false);
    say(`K3 a time-based relative lock (sequence 0x0040000a); approval (rejected):\n    ${page(shown)}`);
    assert.ok(shown.rows.some(([k, v]) => k === 'Note' && v === 'This transaction cannot confirm until about 85 minutes after your coin of 10 GOLD confirmed.'));
    void result;
  }

  // ---- r14: declared types, signed, then changed where the approval said they could be ----
  for (const [label, t, name] of [['r14 single (0x03) declared', 0x03, 'single'], ['r14 single|anyonecanpay (0x83) declared', 0x83, 'single|anyonecanpay']]) {
    const c = await coin();
    const d = withType(await sitePset([c], [{ address: other, amount: 1 }, { address: me, amount: 8.999 }, { address: 'fee', amount: 0.001 }]), 0, t);
    const { result, shown } = await approve(label.replace(/\W+/g, '_'), { pset: serialize(d), allowSighash: name });
    say(`${label}: 1 GOLD to another wallet at output 0, 8.999 GOLD change at output 1; approval:\n    ${page(shown)}`);
    assert.deepEqual(shown.rows.filter(([k]) => ['You send', 'You receive'].includes(k)), [['You send', '10 GOLD']], 'the change is not counted: the signature does not cover it');
    assert.ok(shown.rows.some(([k, v]) => k === 'The one payment it covers' && /^1 GOLD to ert1/.test(v)));
    assert.equal(sigType(result.pset, 0), t);
    const d2 = await sitePset([c], [{ address: other, amount: 1 }, { address: other2, amount: 8.999 }, { address: 'fee', amount: 0.001 }]);
    sigOnto(result.pset, d2);
    const fin = await call('finalizepsbt', [serialize(d2)]);
    assert.ok(fin.complete);
    await mineHex(label + ': the change then paid elsewhere, as the approval said it could be', fin.hex);
  }
  {
    const c = await coin();
    const u = await bankCoin(Y, 1);
    const outs = [{ address: other, amount: 3 }, { address: me, amount: 6.999 }, { address: other2, amount: u.amount, asset: Y }, { address: 'fee', amount: 0.001 }];
    const d = withType(await sitePset([c], outs), 0, 0x81);
    const { result, shown } = await approve('r14_all_anyonecanpay_declared', { pset: serialize(d), allowSighash: ['all|anyonecanpay'] });
    say(`r14 all|anyonecanpay (0x81) declared, a USDX payment for a coin not yet in it; approval:\n    ${page(shown)}`);
    assert.ok(shown.rows.some(([, v]) => /covers every payment but only this coin/.test(v)));
    assert.deepEqual(shown.rows.filter(([k]) => ['You send', 'You receive'].includes(k) || k === 'Network fee'), [['You send', '3.001 GOLD'], ['Network fee', '0.001 GOLD for the whole transaction; what your coins pay of it is in You send']]);
    const d2 = await sitePset([c, { txid: u.txid, vout: u.vout }], outs);
    sigOnto(result.pset, d2);
    const fin = await call('finalizepsbt', [(await wcall('walletprocesspsbt', [serialize(d2)])).psbt]);
    assert.ok(fin.complete);
    await mineHex('r14 0x81: another wallet\'s coin added after signing', fin.hex);
  }
  {
    const c = await coin();
    const d = withType(await sitePset([c], [{ address: me, amount: 5, asset: Y }]), 0, 0x83);
    const { result, shown } = await approve('r14_resting_order', { pset: serialize(d), allowSighash: 'single|anyonecanpay' });
    say(`r14 resting order: sell 10 GOLD for 5 USDX; approval:\n    ${page(shown)}`);
    assert.deepEqual(shown.rows.filter(([k]) => ['You send', 'You receive'].includes(k)), [['You send', '10 GOLD'], ['You receive', '5 USDX']]);
    assert.ok(shown.rows.some(([k, v]) => k === 'Note' && v === 'It stays valid until this coin is spent: to cancel the order, send all your GOLD to yourself, which spends this coin too.'));
    const u = await bankCoin(Y, 6);
    const fill = await sitePset([c, { txid: u.txid, vout: u.vout }], [{ address: me, amount: 5, asset: Y }, { address: other, amount: 10 }, { address: other2, amount: Number((u.amount - 5.001).toFixed(8)), asset: Y }, { address: 'fee', amount: 0.001, asset: Y }]);
    sigOnto(result.pset, fill);
    const fin = await call('finalizepsbt', [(await wcall('walletprocesspsbt', [serialize(fill)])).psbt]);
    assert.ok(fin.complete);
    const tx = await mineHex('r14 the order, completed by another wallet with its own USDX', fin.hex);
    assert.equal(tx.vout[0].scriptPubKey.address, me); assert.equal(tx.vout[0].value, 5);
  }
  {
    const c = await coin();
    const d = await sitePset([c], [{ address: other, amount: 9.999 }, { address: 'fee', amount: 0.001 }]);
    d.outputs[0].push([Buffer.concat([Buffer.from([0x02]), Buffer.from(G, 'hex')]), Buffer.from('deadbeef', 'hex')]);
    const { shown } = await approve('site_written_origin', { pset: serialize(d) }, false);
    say(`a key origin the site wrote on the output paying it; approval (rejected):\n    ${page(shown)}`);
    assert.deepEqual(shown.rows, [['You send', '10 GOLD'], ['Payment', `9.999 GOLD to ${other}`], ['Network fee', '0.001 GOLD for the whole transaction; what your coins pay of it is in You send']]);
    next--;
  }
  {
    const c = await coin(); next--;
    const d = await sitePset([c], [{ address: other, amount: 3 }, { address: me, amount: 6.999 }, { address: 'fee', amount: 0.001 }]);
    const shownDigest = engine.describeSitePset(serialize(d)).digest;
    const d2 = await sitePset([c], [{ address: other, amount: 4 }, { address: me, amount: 5.999 }, { address: 'fee', amount: 0.001 }]);
    await assert.rejects(engine.signSitePset(serialize(d2), null, shownDigest), /the transaction is not the one shown; nothing was signed/);
    say('a transaction other than the one shown, handed to the kit with the shown digest: refused (the transaction is not the one shown; nothing was signed)');
  }
  {
    // A standalone send through the engine's plain signer (Signer.sign, which refuses only types
    // that cover no output): 1 GOLD to another wallet, the fee in GOLD.
    await mine(1); await engine.sync();
    const { txid } = await engine.sendToAddress({ chain: 'seq', asset: X, amount: String(COIN), address: other });
    const blk = await call('generateblock', [other, [await call('getrawtransaction', [txid])]]).catch(async () => ({ hash: (await mine(1))[0] }));
    const tx = await call('getrawtransaction', [txid, true]);
    assert.ok(tx.confirmations > 0, 'the send is in a block');
    say(`a standalone send through the plain signer: ${txid} in block ${blk.hash}`);
  }
  say('every case passed');
} catch (e) {
  failed = true;
  say('FAILED: ' + (e.stack || e.message));
} finally {
  try { if (shots) await new Promise((r) => shots.server.close(r)); } catch {}
  try { await box?.close(); } catch {}
  try { await shim?.close(); } catch {}
  try { await call('stop'); } catch {}
  try { await pcall('stop'); } catch {}
  for (const p of procs) if (p.exitCode == null) await new Promise((r) => p.once('exit', r));
  if (EVIDENCE) fs.writeFileSync(path.join(EVIDENCE, 'signpset-scope.txt'), lines.join('\n') + '\n');
  fs.rmSync(WORK, { recursive: true, force: true });
  setTimeout(() => process.exit(failed ? 1 : 0), 200);
}
