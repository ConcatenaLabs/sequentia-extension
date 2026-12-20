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
