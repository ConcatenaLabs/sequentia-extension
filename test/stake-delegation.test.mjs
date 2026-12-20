// Delegation lookup redesign tests for the extension's vendored stake-records.js:
// primary /delegation/<controller> resolution without eager walletTxs / old tx fetches,
// 404/405 fallback through knownRecord / hints / walletTxs / P2WPKH history, strict HTTP 404
// propagation on /scripthash/.../txs, explorerOrigin consistency, no-wallet vs TypeError
// propagation, and waitingRecords 50-unconfirmed saturation.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as SR from '../vendor/stake-records.js';
import { explorerScriptHash } from '../vendor/explorer-script-hash.js';

const ME = '02' + '11'.repeat(32);
const P = '03' + '22'.repeat(32);
const Q = '02' + '33'.repeat(32);
const KEY_SPK = '0014' + 'ab'.repeat(20);
const OTHER_SPK = '0014' + 'cd'.repeat(20);
const GENESIS = '00'.repeat(32);

function seqdelScript(controller, signer) {
  return `0653455144454c7521${signer}7521${controller}ac`;
}

function fakeLwk() {
  return {
    sequentiaDelegationScript: (controller, signer) => seqdelScript(controller, signer),
    parseDelegationScript: (spk) => {
      const m = /^0653455144454c7521(0[23][0-9a-f]{64})7521(0[23][0-9a-f]{64})ac$/i.exec(String(spk || ''));
      return m ? { signer: m[1].toLowerCase(), controller: m[2].toLowerCase() } : null;
    },
    findDelegationRecords: (hex, mine) => {
      const parsed = SR.parseTx(hex);
      const out = [];
      parsed.outputs.forEach((o, vout) => {
        const m = /^0653455144454c7521(0[23][0-9a-f]{64})7521(0[23][0-9a-f]{64})ac$/i.exec(o.script || '');
        if (m && m[2].toLowerCase() === mine.toLowerCase()) {
          out.push({ vout, signer: m[1].toLowerCase(), value: String(o.value) });
        }
      });
      return out;
    },
  };
}

// Minimal valid Elements transaction with 1 input and 1 explicit output (parseable by SR.parseTx).
function buildMinimalTx({ inTxid = '10'.repeat(32), inVout = 0, outScript, value = 100000n }) {
  const rev = inTxid.match(/../g).reverse().join('');
  const voutLe = Buffer.alloc(4); voutLe.writeUInt32LE(inVout);
  const valBe = Buffer.alloc(8); valBe.writeBigUInt64BE(BigInt(value));
  const spkLen = (outScript.length / 2).toString(16).padStart(2, '0');
  return '02000000' + '00' + '01' + rev + voutLe.toString('hex') + '00' + 'ffffffff'
    + '01' + '01' + '22'.repeat(32) + '01' + valBe.toString('hex') + '00' + spkLen + outScript + '00000000';
}

function jsonResp(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  };
}

function textResp(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => String(body),
    json: async () => JSON.parse(String(body)),
  };
}

function memStore() {
  const m = new Map();
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k),
  };
}

test('primary /delegation/<controller> resolves confirmed record on-chain without calling walletTxs or /tx/<old_wallet_tx> or P2WPKH /txs', async () => {
  const spkP = seqdelScript(ME, P);
  const shP = await explorerScriptHash(spkP);
  const keySh = await explorerScriptHash(KEY_SPK);
  const delegTxid = 'aa'.repeat(32);
  const oldHex = buildMinimalTx({ inTxid: 'bb'.repeat(32), outScript: seqdelScript(ME, Q), value: 100000n });
  const oldTxid = SR.txidOf(oldHex);
  const tipHash = 'cc'.repeat(32);

  let walletTxsCalls = 0;
  const esploraPaths = [];
  const delegCalls = [];

  const ctx = {
    lwk: fakeLwk(),
    stakerPublicKey: () => ME,
    stakerScript: () => KEY_SPK,
    tipHeight: async () => 50,
    store: memStore(),
    walletTxs: () => { walletTxsCalls++; return [{ txid: oldTxid, hex: oldHex, height: null }]; },
    hints: () => [[], []],
    delegation: async (controller) => {
      delegCalls.push(controller);
      return jsonResp(200, { controller, signer: P, tip: { height: 50, hash: tipHash }, age_s: 1 });
    },
    esplora: async (path) => {
      esploraPaths.push(path);
      if (path === `/tx/${oldTxid}`) return textResp(500, 'old wallet tx must not be fetched');
      if (path === `/scripthash/${keySh}/txs`) return textResp(500, 'P2WPKH history unavailable');
      if (path === `/scripthash/${shP}/utxo`) {
        return jsonResp(200, [{ txid: delegTxid, vout: 0, value: 100000, status: { confirmed: true, block_height: 45 } }]);
      }
      if (path === `/tx/${delegTxid}`) {
        return jsonResp(200, {
          txid: delegTxid,
          vin: [{ txid: '01'.repeat(32), vout: 0, prevout: { scriptpubkey: KEY_SPK, value: 101000 } }],
          vout: [{ scriptpubkey: spkP, value: 100000 }],
          status: { confirmed: true, block_height: 45, block_hash: 'dd'.repeat(32) },
        });
      }
      if (path === `/tx/${delegTxid}/outspend/0`) return jsonResp(200, { spent: false });
      if (path === '/blocks/tip/height') return textResp(200, '50');
      if (path === '/blocks/tip/hash') return textResp(200, tipHash);
      if (path === `/block/${tipHash}`) return jsonResp(200, { id: tipHash, height: 50, mediantime: 1700000000 });
      return textResp(404, 'not found');
    },
  };

  const d = await SR.findDelegation(ctx, { strict: true });
  assert.deepEqual(d, { txid: delegTxid, vout: 0, signer: P, atoms: 100000n, confirmed: true });
  assert.deepEqual(delegCalls, [ME]);
  assert.equal(walletTxsCalls, 0, 'walletTxs is never called on healthy primary lookup');
  assert.ok(!esploraPaths.includes(`/tx/${oldTxid}`), '/tx/<old_wallet_tx> is never fetched');
  assert.ok(!esploraPaths.includes(`/scripthash/${keySh}/txs`), 'P2WPKH /txs is not fetched for findDelegation');

  // stakingState also resolves row 4 without calling walletTxs or failing on broken P2WPKH /txs.
  esploraPaths.length = 0;
  const st = await SR.stakingState(ctx);
  assert.equal(st.row, 4);
  assert.equal(st.record.txid, delegTxid);
  assert.equal(walletTxsCalls, 0, 'stakingState does not call walletTxs on healthy primary lookup');
  assert.ok(!esploraPaths.includes(`/tx/${oldTxid}`));
});

test('404 and 405 on /delegation/<controller> fall back in order: knownRecord, hints, walletTxs, P2WPKH history', async () => {
  const spkP = seqdelScript(ME, P);
  const shP = await explorerScriptHash(spkP);
  const keySh = await explorerScriptHash(KEY_SPK);
  const tipHash = 'ee'.repeat(32);

  for (const fallbackStatus of [404, 405]) {
    const delegHex = buildMinimalTx({ inTxid: '02'.repeat(32), outScript: spkP, value: 100000n });
    const delegTxid = SR.txidOf(delegHex);
    const delegTxJson = {
      txid: delegTxid,
      vin: [{ txid: '02'.repeat(32), vout: 0, prevout: { scriptpubkey: KEY_SPK, value: 101000 } }],
      vout: [{ scriptpubkey: spkP, value: 100000 }],
      status: { confirmed: true, block_height: 12, block_hash: 'ff'.repeat(32) },
    };

    // 1. knownRecord resolves before hints, walletTxs, or P2WPKH history.
    {
      let walletTxsCalls = 0;
      const paths = [];
      const d = await SR.findDelegation({
        lwk: fakeLwk(),
        stakerPublicKey: () => ME,
        stakerScript: () => KEY_SPK,
        knownRecord: () => ({ txid: delegTxid, vout: 0 }),
        hints: () => { throw new Error('hints should not be probed when knownRecord hits'); },
        walletTxs: () => { walletTxsCalls++; return []; },
        delegation: async () => textResp(fallbackStatus, 'not implemented'),
        esplora: async (path) => {
          paths.push(path);
          if (path === `/tx/${delegTxid}`) return jsonResp(200, delegTxJson);
          if (path === `/tx/${delegTxid}/outspend/0`) return jsonResp(200, { spent: false });
          return textResp(404, 'not found');
        },
      });
      assert.equal(d.txid, delegTxid, `HTTP ${fallbackStatus}: knownRecord hits`);
      assert.equal(d.signer, P);
      assert.equal(walletTxsCalls, 0);
      assert.ok(!paths.includes(`/scripthash/${keySh}/txs`));
    }

    // 2. hints probe resolves when knownRecord is absent.
    {
      let walletTxsCalls = 0;
      const d = await SR.findDelegation({
        lwk: fakeLwk(),
        stakerPublicKey: () => ME,
        stakerScript: () => KEY_SPK,
        knownRecord: () => null,
        hints: () => [[P], []],
        walletTxs: () => { walletTxsCalls++; return []; },
        delegation: async () => textResp(fallbackStatus, 'not implemented'),
        esplora: async (path) => {
          if (path === `/scripthash/${shP}/utxo`) {
            return jsonResp(200, [{ txid: delegTxid, vout: 0, value: 100000, status: { confirmed: true, block_height: 12 } }]);
          }
          if (path === `/tx/${delegTxid}`) return jsonResp(200, delegTxJson);
          if (path === `/tx/${delegTxid}/outspend/0`) return jsonResp(200, { spent: false });
          return textResp(404, 'not found');
        },
      });
      assert.equal(d.txid, delegTxid, `HTTP ${fallbackStatus}: hints probe hits`);
      assert.equal(walletTxsCalls, 0);
    }

    // 3. walletTxs resolves when knownRecord and hints are empty.
    {
      let walletTxsCalls = 0;
      const d = await SR.findDelegation({
        lwk: fakeLwk(),
        stakerPublicKey: () => ME,
        stakerScript: () => KEY_SPK,
        knownRecord: () => null,
        hints: () => [[], []],
        walletTxs: () => { walletTxsCalls++; return [{ txid: delegTxid, hex: delegHex, height: 12 }]; },
        delegation: async () => textResp(fallbackStatus, 'not implemented'),
        esplora: async (path) => {
          if (path === `/tx/${delegTxid}`) return jsonResp(200, delegTxJson);
          if (path === `/tx/${delegTxid}/outspend/0`) return jsonResp(200, { spent: false });
          return textResp(404, 'not found');
        },
      });
      assert.equal(d.txid, delegTxid, `HTTP ${fallbackStatus}: walletTxs hits`);
      assert.equal(walletTxsCalls, 1);
    }

    // 4. P2WPKH history resolves when knownRecord, hints, and walletTxs are empty.
    {
      const d = await SR.findDelegation({
        lwk: fakeLwk(),
        stakerPublicKey: () => ME,
        stakerScript: () => KEY_SPK,
        knownRecord: () => null,
        hints: () => [[], []],
        walletTxs: () => [],
        delegation: async () => textResp(fallbackStatus, 'not implemented'),
        esplora: async (path) => {
          if (path === '/blocks/tip/height') return textResp(200, '15');
          if (path === '/blocks/tip/hash') return textResp(200, tipHash);
          if (path === `/scripthash/${keySh}/txs`) return jsonResp(200, [delegTxJson]);
          if (path === `/tx/${delegTxid}`) return jsonResp(200, delegTxJson);
          if (path === `/tx/${delegTxid}/outspend/0`) return jsonResp(200, { spent: false });
          return textResp(404, 'not found');
        },
      });
      assert.equal(d.txid, delegTxid, `HTTP ${fallbackStatus}: P2WPKH history hits`);
    }
  }
});

test('non-404/405 responses on /delegation/<controller> fail closed rather than falling back or returning null', async () => {
  for (const [resp, want] of [
    [textResp(500, 'boom'), /HTTP 500/],
    [textResp(502, 'bad gateway'), /HTTP 502/],
    [jsonResp(200, { controller: Q, signer: P, tip: { height: 1, hash: GENESIS } }), /not for/i],
    [jsonResp(200, { controller: ME, signer: 'not-a-pubkey', tip: { height: 1, hash: GENESIS } }), /invalid signer/i],
  ]) {
    let esploraCalled = false;
    await assert.rejects(() => SR.findDelegation({
      lwk: fakeLwk(),
      stakerPublicKey: () => ME,
      stakerScript: () => KEY_SPK,
      delegation: async () => resp,
      esplora: async () => { esploraCalled = true; throw new Error('must not fall back'); },
    }), want);
    assert.equal(esploraCalled, false, 'esplora must not be called on non-404/405 /delegation failure');
  }
});

test('strict HTTP 404 propagation on /scripthash/.../txs across fallback, stale-null, and waitingRecords', async () => {
  const keySh = await explorerScriptHash(KEY_SPK);
  const tipHash = '12'.repeat(32);

  // Fallback path: /delegation returns 404, /scripthash/<keySh>/txs returns 404 -> must reject.
  await assert.rejects(() => SR.findDelegation({
    lwk: fakeLwk(),
    stakerPublicKey: () => ME,
    stakerScript: () => KEY_SPK,
    hints: () => [[], []],
    walletTxs: () => [],
    delegation: async () => textResp(404, 'no delegation route'),
    esplora: async (path) => {
      if (path === '/blocks/tip/height') return textResp(200, '10');
      if (path === '/blocks/tip/hash') return textResp(200, tipHash);
      if (path === `/scripthash/${keySh}/txs`) return textResp(404, 'not found');
      return textResp(404, 'not found');
    },
  }), /HTTP 404/);

  // Stale-null path: /delegation returns signer: null, /scripthash/<keySh>/txs returns 404 -> must reject.
  await assert.rejects(() => SR.findDelegation({
    lwk: fakeLwk(),
    stakerPublicKey: () => ME,
    stakerScript: () => KEY_SPK,
    walletTxs: () => [],
    delegation: async () => jsonResp(200, { controller: ME, signer: null, tip: { height: 10, hash: tipHash }, age_s: 0 }),
    esplora: async (path) => {
      if (path === '/block-height/10') return textResp(200, tipHash);
      if (path === '/blocks/tip/height') return textResp(200, '10');
      if (path === '/blocks/tip/hash') return textResp(200, tipHash);
      if (path === `/scripthash/${keySh}/txs`) return textResp(404, 'not found');
      return textResp(404, 'not found');
    },
  }), /HTTP 404/);

  // waitingRecords path: /scripthash/<keySh>/txs returns 404 -> must reject.
  await assert.rejects(() => SR.waitingRecords({
    lwk: fakeLwk(),
    stakerPublicKey: () => ME,
    stakerScript: () => KEY_SPK,
    esplora: async () => textResp(404, 'not found'),
  }), /HTTP 404/);
});

test('explorerOrigin strips trailing slashes and /api consistently', () => {
  assert.equal(SR.explorerOrigin('https://sequentiatestnet.com/api'), 'https://sequentiatestnet.com');
  assert.equal(SR.explorerOrigin('https://sequentiatestnet.com/api/'), 'https://sequentiatestnet.com');
  assert.equal(SR.explorerOrigin('http://127.0.0.1:18100/api'), 'http://127.0.0.1:18100');
  assert.equal(SR.explorerOrigin('https://explorer.example/'), 'https://explorer.example');
  assert.equal(SR.explorerOrigin(''), '');
});

test('findDelegation returns null without wallet and propagates unexpected TypeError from stakerPublicKey', async () => {
  assert.equal(await SR.findDelegation({ stakerPublicKey: () => null }), null);
  assert.equal(await SR.findDelegation({ stakerPublicKey: () => '' }), null);
  const noWallet = new Error('no wallet');
  noWallet.code = 'NO_WALLET';
  assert.equal(await SR.findDelegation({ stakerPublicKey: () => { throw noWallet; } }), null);
  await assert.rejects(
    () => SR.findDelegation({ stakerPublicKey: () => { throw new TypeError('unexpected boom'); } }),
    (e) => e instanceof TypeError && /unexpected boom/.test(e.message),
  );
});

test('waitingRecords rejects at 50 unconfirmed txs and succeeds at 49', async () => {
  const keySh = await explorerScriptHash(KEY_SPK);
  const makePage = (n) => Array.from({ length: n }, (_, i) => ({
    txid: 'e' + i.toString(16).padStart(63, '0'),
    vin: [{ prevout: { scriptpubkey: OTHER_SPK } }],
    vout: [{ scriptpubkey: KEY_SPK, value: 1000 }],
    status: { confirmed: false },
  }));
  const makeCtx = (n) => ({
    lwk: fakeLwk(),
    stakerPublicKey: () => ME,
    stakerScript: () => KEY_SPK,
    esplora: async (path) => (path === `/scripthash/${keySh}/txs`
      ? jsonResp(200, makePage(n))
      : textResp(404, 'not found')),
  });
  await assert.rejects(() => SR.waitingRecords(makeCtx(50)), /saturated/);
  assert.deepEqual(await SR.waitingRecords(makeCtx(49)), []);
});

test('esplora-shim /delegation derives tip height from getblockheader(before), immune to post-snapshot tip advance', async () => {
  const http = await import('node:http');
  const { startEsploraShim } = await import('./regtest/esplora-shim.mjs');

  const H0 = '00'.repeat(32);
  const H1 = '11'.repeat(32);
  let tipCount = 1;
  let bestHashCalls = 0;
  const headerQueries = [];

  const rpcServer = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const { id, method, params = [] } = JSON.parse(raw);
    let result = null;
    if (method === 'getblockcount') result = tipCount;
    else if (method === 'getblockhash') result = params[0] === 0 ? H0 : H1;
    else if (method === 'getblock') result = { hash: params[0], height: params[0] === H0 ? 0 : 1, tx: [] };
    else if (method === 'getrawmempool') result = [];
    else if (method === 'getbestblockhash') {
      bestHashCalls++;
      result = H1;
      // Simulate a new block arriving right after the post-snapshot hash check completes.
      if (bestHashCalls >= 2) tipCount = 2;
    } else if (method === 'getdelegationinfo') {
      result = { [ME]: P };
    } else if (method === 'getblockheader') {
      headerQueries.push(params[0]);
      result = { hash: params[0], height: params[0] === H0 ? 0 : 1 };
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id, result, error: null }));
  });

  await new Promise((resolve) => rpcServer.listen(0, '127.0.0.1', resolve));
  const rpcPort = rpcServer.address().port;
  const probe = http.createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const shimPort = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  const shim = await startEsploraShim({ rpc: { url: `http://127.0.0.1:${rpcPort}`, auth: 'u:p' }, port: shimPort });
  try {
    const r = await fetch(`${shim.url}/delegation/${ME}`);
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.equal(body.controller, ME);
    assert.equal(body.signer, P);
    assert.equal(body.tip.hash, H1);
    assert.equal(body.tip.height, 1, 'tip.height must come from getblockheader(before), not post-snapshot getblockcount');
    assert.deepEqual(headerQueries, [H1], 'getblockheader was queried for the confirmed snapshot hash');
  } finally {
    await shim.close();
    await new Promise((resolve) => rpcServer.close(resolve));
  }
});
