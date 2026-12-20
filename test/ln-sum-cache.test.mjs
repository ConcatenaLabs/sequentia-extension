import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { refresh, readCache, clearCache, cacheKey } from '../src/ln-sum-cache.js';
const source = (p) => readFileSync(new URL('../' + p, import.meta.url), 'utf8');
test('persisted LN BTC and assets survive lock and cold reads; wallets remain separate and live zero wins', async () => {
  const data = new Map();
  const io = { get: async k => data.get(k), set: async (k,v) => data.set(k,v), del: async k => data.delete(k) };
  const v = { deployed: true, perKind: { BTC: { units: '51', channels: 1 }, asset: { units: '32', channels: 1 } } };
  await refresh({ io, tagNow: async () => 'A', summarize: async () => v });
  await clearCache(async () => {});
  assert.deepEqual((await readCache(io.get, 'A')).v, { ...v, perKind: { BTC: {...v.perKind.BTC,nodes:{}}, asset: {...v.perKind.asset,nodes:{}} } });
  assert.equal(await readCache(io.get, 'B'), null);
  assert.equal(await readCache(io.get, null), null);
  await refresh({ io, tagNow: async () => 'A', summarize: async () => ({ deployed: true, perKind: {} }) });
  assert.deepEqual((await readCache(io.get, 'A')).v.perKind, {});
  await io.del(cacheKey('A'));
  assert.equal(await readCache(io.get, 'A'), null);
});
test('Ark persists totals including live zero, rejects other wallets and locked events', async () => {
  const src = source('src/default-mode.js');
  const block = src.slice(src.indexOf('let arkEpoch ='), src.indexOf('// The Bitcoin ark server'))
    .replaceAll('export ', '');
  let tag = 'A', open = true;
  const data = new Map();
  const api = new Function('walletTag','sessionMnemonic','stGet','stSet','ARK_SUM_KEY',
    'let arkClaimableNow; ' + block + '; return { rememberArkSum, arkSum };')(
    async () => tag, async () => open, async (_, k) => structuredClone(data.get(k)), async (_,k,v) => data.set(k,structuredClone(v)), 'ark');
  await api.rememberArkSum({tag:'A',total:'55',spendable:'40',arriving:'15'});
  assert.equal((await api.arkSum()).total,'55');
  tag = 'B'; assert.equal(await api.arkSum(),null);
  await api.rememberArkSum({tag:'A',total:'99'});
  assert.equal(await api.arkSum(),null);
  tag = 'A'; open = false;
  await api.rememberArkSum({tag:'A',total:'0'});
  assert.equal((await api.arkSum()).total,'55');
  open = true; await api.rememberArkSum({tag:'A',total:'0'});
  assert.equal((await api.arkSum()).total,'0');
});

test('lock preserves an active write; wipe deletes an active write', async () => {
  const { invalidate, wipe } = await import('../src/ln-sum-cache.js');
  for (const removing of [false, true]) {
    const data = new Map();
    let release, entered;
    const gate = new Promise(r => { release = r; });
    const writing = new Promise(r => { entered = r; });
    const io = { get: async k => data.get(k), del: async k => data.delete(k),
      set: async (k,v) => { entered(); await gate; data.set(k,v); } };
    const pending = refresh({ io, tagNow: async () => 'A', summarize: async () => ({ deployed: true, perKind: {} }) });
    await writing;
    if (removing) await wipe(io.del, 'A'); else invalidate();
    release(); await pending;
    assert.equal(data.has(cacheKey('A')), !removing);
  }
});

test('live zero removes the legacy snapshot permanently', async () => {
  const { KEY } = await import('../src/ln-sum-cache.js');
  const data = new Map([[KEY, {tag:'A',v:{deployed:true,perKind:{BTC:{units:'99'}}}}]]);
  const io = { get: async k => data.get(k), set: async (k,v) => data.set(k,v), del: async k => data.delete(k) };
  await refresh({io,tagNow:async () => 'A',summarize:async () => ({deployed:true,perKind:{BTC:{units:'0'}}})});
  assert.equal(data.has(KEY), false);
  assert.equal((await readCache(io.get,'A')).v.perKind.BTC.units,'0');
  data.delete(cacheKey('A'));
  assert.equal(await readCache(io.get,'A'),null);
});

test('site figures use wallet-scoped Lightning totals', async () => {
  const src = source('src/site-trade.js');
  const block = src.slice(src.indexOf('export async function figures('), src.indexOf('\n}', src.indexOf('export async function figures(')) + 2).replace('export ', '');
  let tag = 'A';
  const data = new Map([[cacheKey('A'), {tag:'A',v:{perKind:{BTC:{units:'42'}}}}]]);
  const figures = new Function('leaves','dm','lnCache','stGet','walletTag',block + '; return figures;')(
    {leafSum:async()=>({})},{arkSum:async()=>null},{readCache},async(_,k)=>data.get(k),async()=>tag);
  assert.equal((await figures({seq:{},btc:0},false)).total.BTC,'42');
  tag = 'B';
  assert.equal((await figures({seq:{},btc:0},false)).total.BTC,'0');
  assert.match(src, /await figures\(await engineBalances\(\), false\)/);
  assert.doesNotMatch(src, /['"]ext\.lnSum['"]/);
});

test('create validates before cleanup and Ark events use the current tag', async () => {
  const b = source('background.js');
  const create = b.slice(b.indexOf("'create': async"),b.indexOf("'unlock': async"));
  assert.doesNotMatch(create,/doLock|event: 'locked'/);
  assert.ok(create.indexOf('await vaultCreate') < create.indexOf('lnCache.invalidate'));
  const events = [];
  const run = new Function('engine','vaultCreate','lnCache', 'return async ' + create.slice(create.indexOf('('),create.lastIndexOf('},')+1));
  await assert.rejects(run({validateMnemonic:async()=>{}},async()=>{throw Error('short password');},{invalidate:()=>events.push('invalidated')})({mnemonic:'valid',password:'short'}),/short password/);
  assert.deepEqual(events,[]);
  assert.match(source('offscreen-ark.js'), /onChange:.*tag: A\.tag/);
});
