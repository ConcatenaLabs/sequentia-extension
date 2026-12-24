// Built-in testnet fallback asset metadata (sequentia-extension#97): when the
// asset registry is unreachable and caches are empty, current-genesis testnet
// assets still resolve their exact tickers, names, and precisions, while stale
// IDs from earlier geneses do not.
//   node --test test/default-assets.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_ASSETS } from '../src/config.js';

const store = {};
globalThis.chrome = {
  storage: {
    local: {
      get: async (k) => ({ [k]: store[k] }),
      set: async (o) => { Object.assign(store, o); },
    },
  },
};
const origFetch = globalThis.fetch;
globalThis.fetch = async () => { throw new Error('registry unreachable'); };

const A = await import('../src/assets.js');

const EXPECTED = [
  ['c8eccacf0953e1931cd31e434d8319101cc36e6c38b0e2104d8687552fae3e40', 'tSEQ', 'Sequence', 8],
  ['2a515539da5e6a60caa7766ecd65bac0c10d15717ddd2088844ba58f4d04b9de', 'USDX', 'USD Stablecoin', 8],
  ['e39685e718516156679088d9400d11a1eb82bf7cc27c5b9f5a614b8c91246d13', 'EURX', 'Euro Stablecoin', 8],
  ['3a0f9192219db59f8d7f87d93ac6311095dfe1255d149727b87baaa7d2cc71a1', 'GOLD', 'Gold (troy ounce)', 8],
  ['57dfa6b0eff594cc3ef1de5555e0526d1eb5590289e014e7663b292edcd63f48', 'SILVR', 'Silver (troy ounce)', 8],
  ['4dfe69c334a9cdf4005ddf3889bba1bc397703fa8da669254877f3209caf7c8f', 'OILX', 'Crude Oil (barrel)', 8],
  ['9121a8204fda7aab6108b8e09b3a07aa5b7858df7b536393a5a8d636801aebfa', 'USDC.e', 'Bridged USDC (Compages)', 6],
  ['d1bb6f4d0d12dde93405c23da8da38c6d00270930d75b7cdcb91ad8f0646efef', 'EURC.e', 'Bridged EURC (Compages)', 6],
];

const STALE_IDS = [
  '048c7943385563c3f74982760f88654a4acb1ecc0bd49803c2f52b304ee7ce11', // old USDX
  '701aae7392509f7d0dc9c281ac821c9e5fb523e07673957c093b7a6f724ac92b', // old EURX
  'f30edec8211e1f395ddd44d380f70b5bea74989df952604fac636d9bb926bc30', // old SILVR
  'df66fc977b42c2c049184422a27e38aea2c3ce60e91a56d0b2c5d63256fc835d', // old OILX
];

test('fallback resolves current-genesis testnet assets when the registry is unreachable', async () => {
  await A.restoreCaches();
  await A.loadRegistry();
  for (const [id, ticker, name, precision] of EXPECTED) {
    const meta = A.assetMeta(id);
    assert.equal(meta.ticker, ticker, id);
    assert.equal(meta.name, name, id);
    assert.equal(meta.precision, precision, id);
    assert.ok(!meta.unnamed, `${ticker} must be named`);
    assert.equal(A.assetName(id), ticker, id);
    assert.equal(A.precisionKnown(id), true, id);
    assert.equal(A.sendPrecision(id), precision, id);
  }
});

test('DEFAULT_ASSETS contains only the current-genesis testnet assets and no stale IDs', () => {
  assert.deepEqual(
    Object.keys(DEFAULT_ASSETS).sort(),
    EXPECTED.map(([id]) => id).sort(),
  );
  for (const oldId of STALE_IDS) {
    assert.equal(DEFAULT_ASSETS[oldId], undefined, `stale id ${oldId} must not be in DEFAULT_ASSETS`);
    assert.equal(A.assetMeta(oldId).unnamed, true, oldId);
    assert.equal(A.precisionKnown(oldId), false, oldId);
    assert.throws(() => A.sendPrecision(oldId), /unknown precision/);
  }
});

test('knownAssetIds deduplicates tSEQ when POLICY_HEX matches the built-in tSEQ id', () => {
  const tseq = 'c8eccacf0953e1931cd31e434d8319101cc36e6c38b0e2104d8687552fae3e40';
  A.setPolicyHex(tseq);
  const ids = A.knownAssetIds();
  assert.equal(ids.filter((x) => x === tseq).length, 1);
  assert.equal(A.assetMeta(tseq).name, 'Sequence');
  globalThis.fetch = origFetch;
});
