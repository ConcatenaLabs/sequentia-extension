// A site's signPset on a private chain, one case per hash type (src/psetscope.js), through the
// real provider router, each approval read as the approval page reads it and each signature put
// into a block by the node checking scripts one at a time:
//
//  - "all", absent or written: shown as You send / You receive and the fee in its asset, signed,
//    mined; the fee shown is the fee the block recorded;
//  - single, all|anyonecanpay and single|anyonecanpay, declared with `allowSighash`: shown as the
//    input and the output the signature covers, signed with that type; the outputs it leaves free
//    changed after signing and the result mined, as the approval said they could be;
//  - a resting order (single|anyonecanpay): signed by the wallet, completed by a second party
//    with its own coins, mined;
//  - refused before any approval: each type undeclared; none in every combination, declared or
//    not; single with no output at its index; the rangeproof flag; default on a segwit v0 key;
//    other values; a transaction the wallet cannot read;
//  - a key origin the site wrote on its own output is not the wallet's: the approval counts it as
//    paid away.
//
//   SEQUENTIAD=/path/to/sequentiad PORT_BASE=<first of 8 free ports> [CHROME=<headless shell>] \
//     node test/regtest/signpset-scope.mjs [evidence-dir]
//
// PORT_BASE is required (no port is picked at random: ports from 32768 up are the system's).
// With CHROME, each approval is rendered by approval/approval.html, headless with no GPU, into
// the evidence directory.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { register } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { rpcCall, startEsploraShim } from './esplora-shim.mjs';
import { startBox } from '../market/box.mjs';
import { parse, serialize, set, u32, PROP_ASSET, assetBytes } from './pset-edit.mjs';

const EXE = process.env.SEQUENTIAD, PORT_BASE = Number(process.env.PORT_BASE || 0), CHROME = process.env.CHROME || null;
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
const lines = [];
const say = (s) => { console.log('[signpset-scope] ' + s); lines.push(s); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const P = (k) => PORT_BASE + k;

async function warm(ask) {
  for (let i = 0; ; i++) {
    try { return await ask(); } catch (e) { if (e.code !== -28 || i >= 300) throw e; await sleep(200); }
  }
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
  const issue = async (n) => { const a = (await wcall('issueasset', { assetamount: n, tokenamount: 0, blind: false, fee_asset: 'bitcoin' })).asset; await mine(1); return a; };
  const X = await issue(1000), Y = await issue(1000);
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
          '--hide-scrollbars', '--window-size=480,900', '--virtual-time-budget=4000', `--screenshot=${file}`, `http://127.0.0.1:${P(6)}/approval/approval.html?id=${id}`], { stdio: 'ignore' });
        const code = await new Promise((r) => c.once('exit', r));
        assert.equal(code, 0, 'the headless shell exited ' + code);
        say(`  screenshot ${path.basename(file)} (pid ${c.pid}, exited)`);
      },
    };
  }

  // Asks; when an approval opens, reads it as the page reads it, screenshots it, and decides it.
  async function approve(name, params, decide = true) {
    const before = opened.length;
    const pending = ask('signPset', params);
    pending.catch(() => {});
    for (let i = 0; i < 400 && opened.length === before; i++) await sleep(25);
    if (opened.length === before) return { result: await pending, shown: null };
    const id = new URL(opened.at(-1)).searchParams.get('id');
    const { approval } = await ui('approval.get', { id });
    if (shots) await shots.take(name, approval);
    await ui('approval.decide', { id, approve: decide, shown: approval.display.digest });
    return { result: decide ? await pending : await pending.catch((e) => e.message), shown: approval.display };
  }
  const page = (d) => {   // what approval.js renders for a signPset display
    const out = [d.text];
    for (const [k, v] of d.rows || []) out.push(`${k}: ${v}`);
    for (const x of d.deltas || []) {
      const v = BigInt(x.atoms), a = v < 0n ? -v : v, b = 10n ** BigInt(x.precision);
      const f = (a % b).toString().padStart(x.precision, '0').replace(/0+$/, '');
      out.push(`${v < 0n ? 'You send' : 'You receive'}: ${a / b}${f ? '.' + f : ''} ${x.ticker}`);
    }
    if (d.fee != null) out.push(`Network fee: ${d.fee}`);
    return out.join('\n    ');
  };
  async function refused(label, params, want) {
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
    say(`${label}: refused before any approval: ${err.message}`);
  }

  // ---- coins ----
  const me = engine.currentAddress(false).address;
  const other = await wcall('getnewaddress', ['', 'bech32']), other2 = await wcall('getnewaddress', ['', 'bech32']);
  const coins = [];
  for (let k = 0; k < 16; k++) coins.push(await wcall('sendtoaddress', { address: me, amount: 10, assetlabel: X, fee_asset_label: 'bitcoin' }));
  await mine(1);
  await engine.sync();
  let next = 0;
  const coin = async () => { const txid = coins[next++]; const t = await call('getrawtransaction', [txid, true]); return { txid, vout: t.vout.findIndex((o) => o.scriptPubKey && o.scriptPubKey.address === me) }; };
  say(`the wallet ${me} holds 16 coins of 10 GOLD; another wallet's addresses ${other}, ${other2}`);

  // A site's PSET over these coins: outputs [{ address | 'fee', amount, asset? }], X unless named.
  async function sitePset(ins, outs) {
    // The node writes the fee output last, so the site's list keeps it last.
    assert.ok([-1, outs.length - 1].includes(outs.findIndex((o) => o.address === 'fee')), 'the fee output goes last');
    const p = await call('createpsbt', [ins, outs.map((o) => (o.address === 'fee' ? { fee: o.amount } : { [o.address]: o.amount, asset: o.asset || X }))]);
    const d = parse(await call('utxoupdatepsbt', [p]));
    for (const [n, o] of outs.entries()) set(d.outputs[n], PROP_ASSET, assetBytes(o.asset || X));
    return d;
  }
  const withType = (d, i, t) => { if (t != null) set(d.inputs[i], Buffer.from([0x03]), u32(t)); return d; };
  const sigType = (b64, i) => { const s = parse(b64).inputs[i].find(([k]) => k[0] === 0x02 && k.length === 34); return s ? s[1][s[1].length - 1] : null; };
  // Moves the wallet's signature on input 0 onto a PSET with other outputs, and mines it.
  async function changeAndMine(label, signedB64, ins, outs) {
    const d = await sitePset(ins, outs);
    for (const [k, v] of parse(signedB64).inputs[0]) if (k[0] === 0x02 || (k.length === 1 && k[0] === 0x03)) set(d.inputs[0], k, v);
    const fin = await call('finalizepsbt', [serialize(d)]);
    assert.ok(fin.complete, label + ': finalized');
    const blk = await call('generateblock', [other, [fin.hex]]);
    const tx = await call('decoderawtransaction', [fin.hex]);
    say(`  ${label}: changed where the approval said it could be, ${tx.txid} is in block ${blk.hash}: ` + tx.vout.map((o, n) => `out ${n} ${o.value} ${o.asset === X ? 'GOLD' : 'USDX'} to ${o.scriptPubKey.address === me ? 'this wallet' : o.scriptPubKey.address || 'fee'}`).join('; '));
    return tx;
  }

  // ---- all: absent, and written ----
  for (const [label, t] of [['all (absent)', null], ['all (0x01)', 0x01]]) {
    const c = await coin();
    const d = withType(await sitePset([c], [{ address: other, amount: 3 }, { address: me, amount: 6.999 }, { address: 'fee', amount: 0.001 }]), 0, t);
    const { result, shown } = await approve(label.replace(/\W+/g, '_'), { pset: serialize(d) });
    say(`${label}: 3 GOLD to another wallet, 6.999 GOLD change, 0.001 GOLD fee; approval:\n    ${page(shown)}`);
    assert.match(page(shown), /You send: 3\.001 GOLD/); assert.match(page(shown), /Network fee: 0\.001 GOLD/);
    assert.equal(sigType(result.pset, 0), 0x01);
    const fin = await call('finalizepsbt', [result.pset]);
    const blk = await call('generateblock', [other, [fin.hex]]);
    const tx = await call('getrawtransaction', [(await call('decoderawtransaction', [fin.hex])).txid, true, blk.hash]);
    const feeOut = tx.vout.find((o) => o.scriptPubKey.type === 'fee');
    assert.equal(feeOut.value, 0.001); assert.equal(feeOut.asset, X);
    say(`  signed with 0x01, mined in ${blk.hash}; the block records a fee of ${feeOut.value} in ${feeOut.asset === X ? 'GOLD' : feeOut.asset}, the fee shown`);
  }

  // ---- refused before any approval ----
  const one = async (t, allow, outs) => { const c = await coin(); next--; const d = withType(await sitePset([c], outs || [{ address: other, amount: 3 }, { address: me, amount: 6.999 }, { address: 'fee', amount: 0.001 }]), 0, t); return { pset: serialize(d), ...(allow ? { allowSighash: allow } : {}) }; };
  await refused('single (0x03) undeclared', await one(0x03), /hash type single, which the site did not declare \(allowSighash: "single"\)/);
  await refused('all|anyonecanpay (0x81) undeclared', await one(0x81), /which the site did not declare \(allowSighash: "all\|anyonecanpay"\)/);
  await refused('single|anyonecanpay (0x83) undeclared', await one(0x83), /which the site did not declare \(allowSighash: "single\|anyonecanpay"\)/);
  await refused('single|anyonecanpay declared as single', await one(0x83, 'single'), /which the site did not declare/);
  await refused('none (0x02)', await one(0x02), /cover none of the outputs/);
  await refused('none|anyonecanpay (0x82)', await one(0x82), /cover none of the outputs/);
  await refused('none declared', await one(0x02, 'none'), /allowSighash: "none" covers no output, and this wallet never signs it/);
  await refused('none|anyonecanpay declared', await one(0x82, ['none|anyonecanpay']), /never signs it/);
  await refused('none with the rangeproof flag (0x42)', await one(0x42), /cover none of the outputs/);
  await refused('single|anyonecanpay with the rangeproof flag (0xc3)', await one(0xc3, 'single|anyonecanpay'), /the rangeproof flag\), which this wallet does not sign with/);
  await refused('all with the rangeproof flag (0x41)', await one(0x41), /the rangeproof flag\)/);
  await refused('default (0x00) on a segwit v0 key', await one(0x00), /hash type 0x00, which this wallet does not sign with/);
  await refused('0x04', await one(0x04), /hash type 0x04, which this wallet does not sign with/);
  await refused('0xff', await one(0xff), /hash type 0xff, which this wallet does not sign with/);
  await refused('a name the kit does not use', await one(0x83, 'SIGHASH_SINGLE'), /is not a hash type name/);
  {
    // The wallet's coin at input 2, single|anyonecanpay declared; two outputs: no output 2.
    const c = await coin(); const c2 = await coin(); const c3 = await coin();
    const d = withType(await sitePset([c2, c3, c], [{ address: other, amount: 29.999 }, { address: 'fee', amount: 0.001 }]), 2, 0x83);
    await refused('single|anyonecanpay declared, no output at the input\'s index', { pset: serialize(d), allowSighash: 'single|anyonecanpay' }, /input 2 asks for a signature with hash type single\|anyonecanpay, and the transaction has no output 2: the signature would cover no output; this wallet never signs that/);
    next -= 3;
  }
  {
    // Unreadable: the wallet's coin's witness utxo carries a value commitment.
    const c = await coin(); next--;
    const d = await sitePset([c], [{ address: other, amount: 9.999 }, { address: 'fee', amount: 0.001 }]);
    const wu = d.inputs[0].find(([k]) => k.length === 1 && k[0] === 0x01)[1];
    set(d.inputs[0], Buffer.from([0x01]), Buffer.concat([wu.subarray(0, 33), Buffer.from('08' + '79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798', 'hex'), wu.subarray(42)]));
    await refused('the wallet\'s coin read as a commitment', { pset: serialize(d) }, /^this wallet cannot read that transaction, so it signs nothing$/);
    await refused('not a PSET', { pset: 'bm90IGEgcHNldA==' }, /^this wallet cannot read that transaction, so it signs nothing$/);
  }
  {
    // Nothing of the wallet's: a coin of another wallet.
    const u = (await wcall('listunspent')).find((x) => x.asset === X && x.amount >= 1);
    const d = await sitePset([{ txid: u.txid, vout: u.vout }], [{ address: other2, amount: u.amount - 0.001 }, { address: 'fee', amount: 0.001 }]);
    await refused('another wallet\'s coin only', { pset: serialize(d) }, /^this wallet holds none of the inputs in that transaction$/);
  }

  // ---- declared types: shown as the signature covers, signed, then changed where it said ----
  for (const [label, t, name] of [['single (0x03) declared', 0x03, 'single'], ['single|anyonecanpay (0x83) declared', 0x83, 'single|anyonecanpay']]) {
    const c = await coin();
    const d = withType(await sitePset([c], [{ address: other, amount: 1 }, { address: me, amount: 8.999 }, { address: 'fee', amount: 0.001 }]), 0, t);
    const { result, shown } = await approve(label.replace(/\W+/g, '_'), { pset: serialize(d), allowSighash: name });
    say(`${label}: 1 GOLD to another wallet at output 0, 8.999 GOLD change at output 1; approval:\n    ${page(shown)}`);
    assert.match(page(shown), /You send: 10 GOLD/, 'the change is not counted: the signature does not cover it');
    assert.doesNotMatch(page(shown), /You receive:/);
    assert.match(page(shown), /The one payment it covers: 1 GOLD to ert1/);
    assert.match(page(shown), /Network fee: not covered by your signature/);
    assert.equal(sigType(result.pset, 0), t);
    say(`  signed with 0x${t.toString(16)}`);
    await changeAndMine(label, result.pset, [c], [{ address: other, amount: 1 }, { address: other2, amount: 8.999 }, { address: 'fee', amount: 0.001 }]);
  }
  {
    // The site's transaction already pays out a coin someone else will add (a USDX coin of the
    // other wallet, paid back to it): the wallet's signature covers every output, and the
    // input is added after it signs.
    const c = await coin();
    const u = (await wcall('listunspent')).find((x) => x.asset === Y && x.amount >= 1);
    const outs = [{ address: other, amount: 3 }, { address: me, amount: 6.999 }, { address: other2, amount: u.amount, asset: Y }, { address: 'fee', amount: 0.001 }];
    const d = withType(await sitePset([c], outs), 0, 0x81);
    const { result, shown } = await approve('all_anyonecanpay_declared', { pset: serialize(d), allowSighash: ['all|anyonecanpay'] });
    say(`all|anyonecanpay (0x81) declared: 3 GOLD to another wallet, 6.999 GOLD change, 0.001 GOLD fee, ${u.amount} USDX to another wallet from a coin not yet in the transaction; approval:\n    ${page(shown)}`);
    assert.match(page(shown), /You send: 3\.001 GOLD/); assert.match(page(shown), /covers every payment but only this coin/);
    assert.equal(sigType(result.pset, 0), 0x81);
    const d2 = await sitePset([c, { txid: u.txid, vout: u.vout }], outs);
    for (const [k, v] of parse(result.pset).inputs[0]) if (k[0] === 0x02 && k.length === 34) set(d2.inputs[0], k, v);   // the signature alone: its last byte is its type
    const signed2 = await wcall('walletprocesspsbt', [serialize(d2)]);
    const fin = await call('finalizepsbt', [signed2.psbt]);
    assert.ok(fin.complete, 'the transaction with the added input finalizes');
    const blk = await call('generateblock', [other, [fin.hex]]);
    say(`  signed with 0x81; the other wallet's USDX coin added as input 1 after signing, as the approval said it could be; mined in ${blk.hash}`);
  }

  // ---- a resting order: sell 10 GOLD for 5 USDX, completed by a second party ----
  {
    const c = await coin();
    const d = withType(await sitePset([c], [{ address: me, amount: 5, asset: Y }]), 0, 0x83);
    const { result, shown } = await approve('resting_order', { pset: serialize(d), allowSighash: 'single|anyonecanpay' });
    say(`resting order (single|anyonecanpay declared): the wallet's 10 GOLD at input 0, 5 USDX to it at output 0; approval:\n    ${page(shown)}`);
    assert.match(page(shown), /You send: 10 GOLD/); assert.match(page(shown), /You receive: 5 USDX/);
    assert.match(page(shown), /The one payment it covers: 5 USDX to this wallet/);
    assert.equal(sigType(result.pset, 0), 0x83);
    // The taker: the order's input and output as signed, its own USDX, the GOLD to itself, its
    // change and the fee in USDX.
    const u = (await wcall('listunspent')).find((x) => x.asset === Y && x.amount >= 6);
    const fill = await sitePset([c, { txid: u.txid, vout: u.vout }], [
      { address: me, amount: 5, asset: Y }, { address: other, amount: 10 }, { address: other2, amount: u.amount - 5 - 0.001, asset: Y }, { address: 'fee', amount: 0.001, asset: Y }]);
    for (const [k, v] of parse(result.pset).inputs[0]) if (k[0] === 0x02 && k.length === 34) set(fill.inputs[0], k, v);   // the signature alone: its last byte is its type
    const taker = await wcall('walletprocesspsbt', [serialize(fill)]);
    const fin = await call('finalizepsbt', [taker.psbt]);
    assert.ok(fin.complete, 'the fill finalizes');
    const blk = await call('generateblock', [other, [fin.hex]]);
    const tx = await call('decoderawtransaction', [fin.hex]);
    assert.equal(tx.vout[0].scriptPubKey.address, me); assert.equal(tx.vout[0].value, 5); assert.equal(tx.vout[0].asset, Y);
    say(`  signed with 0x83; completed by the other wallet with its own USDX, ${tx.txid} is in block ${blk.hash}: the wallet got 5 USDX at output 0, the taker 10 GOLD`);
  }

  // ---- a key origin the site wrote on its own output is not the wallet's ----
  {
    const c = await coin();
    const d = await sitePset([c], [{ address: other, amount: 9.999 }, { address: 'fee', amount: 0.001 }]);
    const anyKey = Buffer.from('0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798', 'hex');
    d.outputs[0].push([Buffer.concat([Buffer.from([0x02]), anyKey]), Buffer.from('deadbeef', 'hex')]);   // a fingerprint, path m
    const { result, shown } = await approve('site_written_origin', { pset: serialize(d) }, false);
    say(`a key origin the site wrote on the output paying it: approval (rejected):\n    ${page(shown)}`);
    assert.match(page(shown), /You send: 10 GOLD/);
    say(`  ${result}`);
  }

  // ---- the plan is re-read on the object signed: a different transaction is not signed ----
  {
    const engineMod = engine;
    const c = await coin(); next--;
    const d = await sitePset([c], [{ address: other, amount: 3 }, { address: me, amount: 6.999 }, { address: 'fee', amount: 0.001 }]);
    const shownKey = (await import(pathToFileURL(path.join(ROOT, 'src/psetscope.js')).href)).planKey(engineMod.describeSitePset(serialize(d)));
    const d2 = await sitePset([c], [{ address: other, amount: 4 }, { address: me, amount: 5.999 }, { address: 'fee', amount: 0.001 }]);
    await assert.rejects(engineMod.signSitePset(serialize(d2), null, shownKey), /the transaction is not the one shown; nothing was signed/);
    say('a transaction other than the one shown, handed to the signer with the shown plan: refused (the transaction is not the one shown; nothing was signed)');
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
