// A send is held by the wallet at once: read before any scan, the coins it spent are gone from the
// wallet's coins and its change is there. Walks the Send screen (prepareSend, confirmSend), a
// plain send (sendToAddress) and Speed up (a child paying for its parent), each on a private chain
// with the extension's own service worker code; each send is then mined.
//
//   SEQUENTIAD=/path/to/sequentiad PORT_BASE=<first of 6 free ports> node test/regtest/send-held.mjs
//
// PORT_BASE is required (no port is picked at random: ports from 32768 up are the system's).
// Node data goes under TMPDIR (or the system's temporary directory) and is removed at the end.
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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const P = (k) => PORT_BASE + k;

async function warm(ask) {
  for (let i = 0; ; i++) {
    try { return await ask(); } catch (e) { if (e.code !== -28 || i >= 300) throw e; await sleep(200); }
  }
}

const procs = [];
let shim = null, box = null, failed = false;
const rpc = { url: `http://127.0.0.1:${P(2)}/`, auth: 'u:p' };
const call = (m, p = []) => warm(() => rpcCall(rpc, m, p));
const wcall = (m, p = []) => warm(() => rpcCall({ ...rpc, url: rpc.url + 'wallet/bank' }, m, p));
const pcall = (m, p = []) => warm(() => rpcCall({ url: `http://127.0.0.1:${P(0)}/`, auth: 'u:p' }, m, p));
try {
  // ---- the chain: a regtest parent and the anchored chain, X issued, fees in X ----
  for (const d of ['parent', 'node']) fs.mkdirSync(path.join(WORK, d));
  procs.push(spawn(EXE, [`-datadir=${path.join(WORK, 'parent')}`, '-chain=regtest', `-rpcport=${P(0)}`, `-port=${P(1)}`, '-listen=0', '-server',
    '-printtoconsole=0', '-rpcuser=u', '-rpcpassword=p', '-disablewallet'], { stdio: 'ignore' }));
  for (let i = 0; ; i++) { try { await pcall('getblockcount'); break; } catch (e) { if (i > 300) throw e; await sleep(200); } }
  const burn = (await pcall('getdescriptorinfo', ['raw(51)'])).descriptor;
  await pcall('generatetodescriptor', [5, burn]);
  procs.push(spawn(EXE, [`-datadir=${path.join(WORK, 'node')}`, '-chain=elementsregtest', '-con_bitcoin_anchor=1', '-validateanchor=1', '-mainchainrpchost=127.0.0.1',
    `-mainchainrpcport=${P(0)}`, '-mainchainrpcuser=u', '-mainchainrpcpassword=p', '-parentgenesisblockhash=0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206',
    '-anchorpollinterval=1', '-anchorminconf=1', `-rpcport=${P(2)}`, `-port=${P(3)}`, '-listen=0', '-server',
    '-printtoconsole=0', '-rpcuser=u', '-rpcpassword=p', '-txindex=1', '-initialfreecoins=2100000000000000',
    '-anyonecanspendaremine=1', '-blindedaddresses=0', '-con_default_blinded_addresses=0', '-validatepegin=0', '-con_parent_chain_signblockscript=51',
    '-con_any_asset_fees=1', '-fallbackfee=0.0001', '-maxtxfee=100'], { stdio: 'ignore' }));
  for (let i = 0; ; i++) { try { await call('getblockcount'); break; } catch (e) { if (i > 300) throw e; await sleep(200); } }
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
  // Read at once, before any scan: none of the coins it spent, and its change.
  function checkHeld(label, coins, txid, ins) {
    for (const c of ins) assert.ok(!coins.has(c), `${label}: the coin it spent (${c}) is gone from the wallet's coins before any scan`);
    assert.ok([...coins].some((c) => c.startsWith(txid + ':')), `${label}: its change is among the wallet's coins before any scan`);
    say(`${label}: ${txid}; before any scan its ${ins.length} spent coin(s) are gone and its change is there`);
  }

  // The Send screen.
  {
    await engine.sync();
    const p = await ui('prepareSend', { rows: [{ addr: other, amtS: '1', asset: X }], feeAsset: X });
    const { txid } = await ui('confirmSend', { id: p.id, kind: p.kind });
    const coins = held();
    checkHeld('the Send screen', coins, txid, await spends(txid));
    await mine(1);
  }
  // A plain send.
  {
    await engine.sync();
    const { txid } = await engine.sendToAddress({ chain: 'seq', asset: X, amount: String(COIN), address: other });
    const coins = held();
    checkHeld('a plain send', coins, txid, await spends(txid));
    // Speed up: a child paying for this parent, spending its change.
    await engine.sync();
    const r = await engine.speedUp({ chain: 'seq', txid });
    const after = held();
    checkHeld('Speed up', after, r.child, await spends(r.child));
    await mine(1);
    const tx = await call('getrawtransaction', [r.child, true]);
    assert.ok(tx.confirmations > 0, 'the child is in a block');
  }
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
  for (const p of procs) if (p.exitCode == null) await new Promise((r) => p.once('exit', r));
  fs.rmSync(WORK, { recursive: true, force: true });
  setTimeout(() => process.exit(failed ? 1 : 0), 200);
}
