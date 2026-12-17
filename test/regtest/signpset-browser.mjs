#!/usr/bin/env node
// A site's signPset from a real page, with this extension loaded in headless Chromium (no GPU) on
// a private chain anchored to a regtest parent (test/market/chain.mjs), every endpoint reached at
// https://sequentiatestnet.com through the stand-in box (test/market/box.mjs), which also serves
// the site: a page of one heading at /dex/. The page calls window.sequentia.request as a site does;
// the approval opens as the extension's own approval page, whose rows are read from its DOM and
// whose Approve or Reject is clicked.
//
//  - a payment with two fee outputs (0.001 and 0.002 GOLD): the approval sends 3.003 GOLD and
//    states the whole 0.003 GOLD fee; approved; mined;
//  - a resting order (single|anyonecanpay declared): the coin, the one payment, how it is
//    cancelled; rejected, and the page hears the refusal;
//  - a hash type the request did not declare: refused before any approval, in the site's words.
// The service worker's console is read at the end.
//
//   CHROME=… SEQUENTIAD=… SEQOBD=… [DEVTOOLS_PORT=…] node test/regtest/signpset-browser.mjs <evidence-dir> <work-dir>
//
// CHROME is a Chromium that loads extensions (chrome-headless-shell does not). DEVTOOLS_PORT fixes
// the browser's DevTools port; without it the browser picks one.
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync, appendFileSync, readFileSync, cpSync, rmSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startChain } from '../market/chain.mjs';
import { startBox } from '../market/box.mjs';
import { Browser, sleep } from '../leaves/cdp.mjs';
import { parse, serialize, set, u32, PROP_ASSET, assetBytes } from './pset-edit.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const SRC = resolve(here, '../..');
const { CHROME, SEQUENTIAD, SEQOBD } = process.env;
const out = resolve(process.argv[2] || 'signpset-browser-evidence');
const work = resolve(process.argv[3] || '/tmp/signpset-browser');
if (!CHROME || !SEQUENTIAD || !SEQOBD) { console.log('SKIP: set CHROME, SEQUENTIAD and SEQOBD'); process.exit(0); }
mkdirSync(out, { recursive: true }); mkdirSync(work, { recursive: true });
const logFile = join(out, 'drive.log');
writeFileSync(logFile, '');
const note = (s) => { console.log(s); appendFileSync(logFile, s + '\n'); };
let failures = 0;
const check = (name, ok, detail) => { note(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail !== undefined ? ': ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : ''}`); if (!ok) failures++; return ok; };
const PW = 'drive-password';
const SITE = 'https://sequentiatestnet.com/dex/';
const FEE = (a) => a + ' for the whole transaction; what your coins pay of it is in You send';

let chain = null, box = null, b = null;
try {
  chain = await startChain({ sequentiad: SEQUENTIAD, seqobd: SEQOBD, work: join(work, 'chain'), log: note });
  const { X } = chain;
  const EXT = join(work, 'extension');
  rmSync(EXT, { recursive: true, force: true });
  cpSync(SRC, EXT, { recursive: true, filter: (p) => !/\/(\.git|test|node_modules)(\/|$)/.test(p.slice(SRC.length)) });
  const engineFile = join(EXT, 'src/engine.js');
  const from = 'network = Network.sequentiaTestnet();';
  const src = readFileSync(engineFile, 'utf8');
  if (src.split(from).length !== 2) throw new Error('engine.js: the network line changed; update the drive');
  writeFileSync(engineFile, src.replace(from, `network = Network.regtestWithGenesis(new AssetId(${JSON.stringify(chain.policy)}), ${JSON.stringify(chain.genesis)});`));
  const site = join(work, 'site');
  mkdirSync(site, { recursive: true });
  writeFileSync(join(site, 'index.html'), '<!doctype html><html><head><meta charset="utf-8"><title>A site</title></head><body><h1>A site that builds its own transactions</h1></body></html>');

  const key = join(work, 'box.key'), crt = join(work, 'box.crt');
  if (!existsSync(crt)) execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', crt, '-days', '2', '-subj', '/CN=sequentiatestnet.com', '-addext', 'subjectAltName=DNS:sequentiatestnet.com'], { stdio: 'ignore' });
  box = await startBox({ tls: { key: readFileSync(key), cert: readFileSync(crt) }, esplora: chain.shim.url, relay: chain.relay, rpc: chain.rpc, site,
    assets: { [X]: ['GOLD', 'Gold (test)', 8], [chain.Y]: ['USDX', 'Dollar (test)', 8] }, prices: { GOLD: 1000, USDX: 1, SEQ: 0.37, tBTC: 84200 } });

  b = new Browser({ chrome: CHROME, profile: join(work, 'profile'), ext: EXT, consoleLog: join(out, 'console.log'), headless: true,
    extraArgs: ['--ignore-certificate-errors', '--window-size=900,1300', ...(process.env.DEVTOOLS_PORT ? [`--remote-debugging-port=${process.env.DEVTOOLS_PORT}`] : []), `--host-resolver-rules=MAP sequentiatestnet.com 127.0.0.1:${box.port}, MAP * ~NOTFOUND, EXCLUDE 127.0.0.1`] });
  await b.launch('wallet');
  await b.serviceWorker();
  const pop = await b.page(`chrome-extension://${b.extId}/popup/popup.html`);
  await pop.waitFor("document.querySelector('#btnStartCreate') && document.querySelector('#btnStartCreate').offsetParent !== null && !!document.querySelector('#btnStartCreate').onclick", 60000);
  await pop.click('#btnStartCreate');
  await pop.waitFor("document.querySelector('#newPhrase').dataset.phrase");
  await pop.set('createPw', PW); await pop.set('createPw2', PW);
  await pop.click('#btnCreateGo');
  await pop.waitFor("document.querySelector('#vApp') && !document.querySelector('#vApp').classList.contains('hide')", 120000);
  note('a wallet created in the extension\'s popup');

  const p = await b.page(SITE + 'index.html');
  await p.waitFor('!!window.sequentia', 30000);
  // A request whose answer comes later: kept on the page, read when it arrives.
  const ask = (method, params = {}) => p.eval(`(window.__a = null, window.sequentia.request({method:${JSON.stringify(method)}, params:${JSON.stringify(params)}}).then((v)=>window.__a={ok:true,v},(e)=>window.__a={ok:false,e:e.message}), true)`);
  const answer = (ms = 120000) => p.waitFor('window.__a', ms);
  async function approval(name, decide) {
    const t = await b.waitTarget((x) => x.type === 'page' && x.url.includes('/approval/approval.html'), 60000);
    const a = await b.pageOf(t.targetId);
    await a.waitFor("document.querySelector('#reqCard') && !document.querySelector('#reqCard').classList.contains('hide')", 30000);
    const rows = await a.eval("[...document.querySelectorAll('#reqDetail .kv')].map((kv)=>[kv.querySelector('.k').innerText, kv.querySelector('.v').innerText])");
    const blob = await a.eval("!!document.querySelector('#reqDetail .payload')");
    await a.shot(join(out, name + '.png'));
    note(`approval "${name}":\n    ` + rows.map(([k, v]) => `${k}: ${v}`).join('\n    '));
    await a.click(decide ? '#btnApprove' : '#btnReject');
    return { rows, blob };
  }

  await ask('connect');
  await approval('connect', true);
  check('the site is connected', (await answer()).ok);
  await ask('getAddress');
  const me = (await answer()).v.address;
  const other = await chain.wcall('getnewaddress', ['', 'bech32']);
  for (let k = 0; k < 3; k++) await chain.fund(me, X, 10);
  await chain.mine(1);
  let utxos = [];
  for (let i = 0; i < 60 && utxos.length < 3; i++) { await ask('getUtxos', { asset: X }); utxos = (await answer()).v.utxos || []; if (utxos.length < 3) await sleep(2000); }
  check('the wallet holds three coins of 10 GOLD', utxos.length >= 3, utxos.length);

  async function sitePset(ins, outs) {
    const pp = await chain.call('createpsbt', [ins, outs.map((o) => (o.address === 'fee' ? { fee: o.amount } : { [o.address]: o.amount, asset: o.asset || X }))]);
    const d = parse(await chain.call('utxoupdatepsbt', [pp]));
    for (const [n, o] of outs.entries()) set(d.outputs[n], PROP_ASSET, assetBytes(o.asset || X));
    return d;
  }
  const le64 = (n) => { const x = Buffer.alloc(8); x.writeBigInt64LE(BigInt(n)); return x; };

  // ---- two fee outputs ----
  {
    const c = { txid: utxos[0].txid, vout: utxos[0].vout };
    const d = await sitePset([c], [{ address: other, amount: 3 }, { address: me, amount: 6.997 }, { address: 'fee', amount: 0.001 }]);
    const f = d.outputs.at(-1).map(([k, v]) => [Buffer.from(k), Buffer.from(v)]);
    set(f, Buffer.from([0x03]), le64(200000)); d.outputs.push(f); set(d.global, Buffer.from([0x05]), Buffer.from([d.outputs.length]));
    await ask('signPset', { pset: serialize(d) });
    const { rows, blob } = await approval('two-fees', true);
    check('two fees: You send 3.003 GOLD, Payment 3 GOLD to other, and the whole 0.003 GOLD fee', JSON.stringify(rows) === JSON.stringify([['You send', '3.003 GOLD'], ['Payment', `3 GOLD to ${other}`], ['Network fee', FEE('0.003 GOLD')]]), rows);
    check('no PSET blob outside developer mode', !blob);
    const a = await answer();
    check('the page receives the signed PSET', a.ok && !!a.v.pset, a.ok ? undefined : a.e);
    const fin = await chain.call('finalizepsbt', [a.v.pset]);
    const blk = await chain.call('generateblock', [other, [fin.hex]]);
    const tx = await chain.call('getrawtransaction', [(await chain.call('decoderawtransaction', [fin.hex])).txid, true, blk.hash]);
    check('mined, with fee outputs of 0.001 and 0.002 GOLD', JSON.stringify(tx.vout.filter((o) => o.scriptPubKey.type === 'fee').map((o) => o.value)) === '[0.001,0.002]', blk.hash);
  }
  // ---- a resting order, rejected ----
  {
    const c = { txid: utxos[1].txid, vout: utxos[1].vout };
    const d = await sitePset([c], [{ address: me, amount: 5, asset: chain.Y }]);
    set(d.inputs[0], Buffer.from([0x03]), u32(0x83));
    await ask('signPset', { pset: serialize(d), allowSighash: 'single|anyonecanpay' });
    const { rows } = await approval('resting-order', false);
    check('the resting order names its coin, its payment and how to cancel it',
      rows.some(([k, v]) => k === 'The one payment it covers' && v === '5 USDX to this wallet')
      && rows.some(([k, v]) => k === 'Note' && v === 'It stays valid until this coin is spent: to cancel the order, send all your GOLD to yourself, which spends this coin too.'), rows);
    const a = await answer();
    check('the page hears the rejection', !a.ok && /rejected/.test(a.e), a.e);
  }
  // ---- refused before any approval ----
  {
    const c = { txid: utxos[2].txid, vout: utxos[2].vout };
    const d = await sitePset([c], [{ address: other, amount: 9.999 }, { address: 'fee', amount: 0.001 }]);
    set(d.inputs[0], Buffer.from([0x03]), u32(0x83));
    const before = (await b.targets()).filter((x) => x.url.includes('/approval/approval.html')).length;
    await ask('signPset', { pset: serialize(d) });
    const a = await answer(30000);
    const after = (await b.targets()).filter((x) => x.url.includes('/approval/approval.html')).length;
    check('an undeclared hash type is refused before any approval, in the site\'s words', !a.ok && after === before && /which the site did not declare \(allowSighash: "single\|anyonecanpay"\)/.test(a.e), a.e);
  }
  await sleep(2000);
  const problems = b.problems.splice(0);
  check('the service worker\'s console shows no exception or error', problems.length === 0, problems.length ? problems : undefined);
} catch (e) {
  check('drive', false, e.stack || e.message);
} finally {
  try { await b?.close(); } catch {}
  try { await box?.close(); } catch {}
  try { await chain?.stop(); } catch {}
  note(failures ? `${failures} FAILED` : 'every check passed');
  setTimeout(() => process.exit(failures ? 1 : 0), 200);
}
