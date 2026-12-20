// Whether the wallet has a name for an asset is its own record's answer (src/assets.js assetMeta):
// every ticker assetMeta makes up rather than reads from a record (the start of the id for an
// asset it has no record of, "?" for a restricted asset with no record or no ticker in it, "—" for
// no asset) is marked `unnamed`, and assetName, the callback the site approval passes to the shared
// words (src/provider-router.js), gives no name for it, so the words count it in its smallest units
// and say so. A name the person or the registry gave is a name, whatever it looks like.
//   node --test test/asset-no-name.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { approvalLines } from '../src/psetscope.js';

const store = {};
globalThis.chrome = { storage: { local: {
  get: async (k) => ({ [k]: store[k] }),
  set: async (o) => { Object.assign(store, o); },
} } };
const A = await import('../src/assets.js');
A.registerOampAssets(() => ({ known: { name: 'Has no ticker', precision: 2 } }));

// You send, as the site approval words it for `asset`, with the production callbacks.
const youSend = (asset) => approvalLines(
  { signed: [], outputs: [], covered: [], balance: { [asset]: '-100000000' }, fees: [], issuances: [], coversAllOutputs: false, lockTime: 0 },
  { amount: A.assetAmount, address: () => null, ticker: A.assetName },
).find(([k]) => k === 'You send')[1];
const NONAME = (asset) => '100 000 000 of the smallest units of an asset this wallet has no name for (' + asset.slice(0, 8) + '…)';

test('every ticker assetMeta makes up reads as no name through the approval\'s callback', () => {
  for (const asset of ['841a695e'.padEnd(64, '0'), 'oamp:unknown', 'oamp:known', '']) {
    assert.equal(A.assetMeta(asset).unnamed, true, JSON.stringify(asset));
    assert.equal(A.assetName(asset), null, JSON.stringify(asset));
    assert.equal(youSend(asset), NONAME(asset), JSON.stringify(asset));
  }
});

test('a name the person gave is a name, whatever it looks like', async () => {
  for (const [asset, ticker] of [['abcdef12'.padEnd(64, '0'), 'abcdef12…'], ['3f'.padEnd(64, '1'), '?'], ['4e'.padEnd(64, '2'), '—']]) {
    await A.saveLabel(asset, { ticker, name: 'Mine', precision: 8 });
    assert.ok(!A.assetMeta(asset).unnamed);
    assert.equal(A.assetName(asset), ticker);
    assert.equal(youSend(asset), '1 ' + ticker);
  }
});
