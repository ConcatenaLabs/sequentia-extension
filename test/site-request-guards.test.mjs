// Connection and message limits for the site methods that used to be looser than
// the rest of the provider: signMessage, signStakerMessage and debugState.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import './regtest/sw-stubs.mjs';
import { validateMessage } from '../src/message-signing.js';
import { requestApproval, anyPendingApproval, decideApproval } from '../src/approvals.js';
import { stSet } from '../src/util.js';
import * as perms from '../src/permissions.js';
import { handleDappRequest } from '../src/provider-router.js';

const NOT_CONNECTED = { message: 'this site is not connected; call connect first' };
const BAD_MESSAGE = { message: 'message must be one line of text of at most 1000 characters' };

test('unconnected pages cannot sign or read diagnostics', async (t) => {
  await t.test('signMessage is refused before lock state or an approval', async () => {
    const origin = 'https://unsigned.example';
    for (const message of ['hello', 'bad\nline', '']) {
      await assert.rejects(() => handleDappRequest(origin, 'signMessage', { message }), NOT_CONNECTED);
    }
    assert.equal(anyPendingApproval(), null);
  });

  await t.test('debugState is refused until the origin is connected', async () => {
    const origin = 'https://diag.example';
    const lastError = { at: 10, msg: 'boom', src: 'background.js', line: 4 };
    const heartbeat = { at: 20, bootAt: 1, aliveSecs: 3, stage: 'idle' };
    await stSet('local', 'ext.lastError', lastError);
    await stSet('local', 'ext.heartbeat', heartbeat);
    await assert.rejects(() => handleDappRequest(origin, 'debugState'), NOT_CONNECTED);
    await perms.grant(origin);
    assert.deepEqual(await handleDappRequest(origin, 'debugState'), { lastError, heartbeat });
    const bg = readFileSync(new URL('../background.js', import.meta.url), 'utf8');
    const ui = bg.slice(bg.indexOf('const uiMethods = {'), bg.indexOf('const PASSIVE_UI'));
    assert.ok(ui.includes('const uiMethods'));
    assert.equal(ui.includes('debugState'), false);
  });

  await t.test('signStakerMessage uses the signMessage limits and names the site', async () => {
    const origin = 'https://stake.example';
    await perms.grant(origin);
    for (const message of ['', '  ', 'a\nb', 'x'.repeat(1001), 1, null]) {
      await assert.rejects(() => handleDappRequest(origin, 'signStakerMessage', { message }), BAD_MESSAGE);
    }
    assert.equal(anyPendingApproval(), null);
    const message = 'Sign in to Sequentia Staking (nonce 42)';
    const pending = handleDappRequest(origin, 'signStakerMessage', { message });
    await new Promise((r) => setTimeout(r, 0));
    const approval = anyPendingApproval();
    assert.equal(approval.origin, origin);
    assert.equal(approval.method, 'signStakerMessage');
    assert.equal(approval.display.text, 'This proves you control your staking key. It moves no coins.');
    assert.equal(approval.display.message, message);
    assert.deepEqual(approval.display.rows, [['Site', origin], ['Message', message]]);
    assert.equal(approval.display.text.includes(origin), false);
    await decideApproval(approval.id, false);
    await assert.rejects(pending, { message: 'the user rejected the request' });
  });

  await t.test('signStakerMessage signs the message alone', async () => {
    const origin = 'https://stake-sign.example';
    const routerSource = readFileSync(new URL('../src/provider-router.js', import.meta.url), 'utf8');
    const block = routerSource.split("case 'signStakerMessage': {")[1].split("\n    }\n")[0];
    const message = 'stake-hello';
    let signed = null;
    const run = vm.runInNewContext('(async () => {' + block + '})()', {
      params: { message }, origin, validateMessage,
      requireConnected: async () => {},
      ensureOpenOrThrow: async () => {},
      requestApproval,
      engine: {
        signStakerMessage: (m) => { signed = m; return 'SIGBYTES'; },
        stakerPublicKey: () => 'STAKERPUB',
      },
    });
    try {
      await new Promise((r) => setTimeout(r, 0));
      const approval = anyPendingApproval();
      const rows = Array.from(approval.display.rows, (r) => Array.from(r));
      assert.deepEqual(rows, [['Site', origin], ['Message', message]]);
      await decideApproval(approval.id, true);
      const got = await run;
      assert.equal(got.signature, 'SIGBYTES');
      assert.equal(got.staker_pubkey, 'STAKERPUB');
      assert.equal(signed, message);
    } finally {
      const left = anyPendingApproval();
      if (left) await decideApproval(left.id, false);
    }
  });
});
