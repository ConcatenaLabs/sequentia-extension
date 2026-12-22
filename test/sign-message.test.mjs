// The vectors here were produced by the node itself:
//
//   sequentia-cli signmessagewithprivkey <wif> <message>
//   sequentia-cli verifymessage <address> <signature> <message>   -> true
//
// so a mismatch means the wallet has stopped producing signatures sequentiad (or
// Bitcoin Core, which shares the format) accepts. The keys come from the standard
// BIP39 test phrase — the same one seqln.test.mjs uses — so nothing secret is in
// this file.
import { test } from 'node:test';
import assert from 'node:assert';
import { HDKey, mnemonicToSeedSync, btc } from '../vendor/btc.js';
import { signMessage, messageHash, recoverPubkey, verifyAddress, verifyMessage } from '../src/message-signing.js';

const PHRASE = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const key = i => HDKey.fromMasterSeed(mnemonicToSeedSync(PHRASE)).derive(`m/84'/1'/0'/0/${i}`);
const NET = btc.TEST_NETWORK;

const SHORT = {
  node: key(0),
  message: 'sequentia web wallet classic signing',
  address: 'mzYpQmSAGYWWyTLiLGbGaG8T3rHdjNcV11',
  signature: 'IPqYE4yB1g2PC2I9Yflw3yWl7Y8uJ83t/9TmuLwsRe1DV1zOey2HU8AVAeSMI8IT5VCP2gCMn8z8eMFk3WyWNVo=',
};
// 363 bytes: past the 252-byte boundary where the length prefix stops being one byte,
// and non-ASCII, so the message is measured in BYTES rather than characters.
const LONG = {
  node: key(1),
  message: 'ü '.repeat(120) + 'end',
  address: 'mqhB5Q36hdgWv2hLhyDk79zzi7MxjRYfHn',
  signature: 'ILot/sycI3Gn3LUfG8xeqiNA9xTgsmESgBUb/pAvHK7tX6aairgmDfOet5dYyA/FhtWnEfLNthmENUuyS7i5wJY=',
};

for (const [name, v] of Object.entries({ short: SHORT, long: LONG })) {
  test(`${name} message: the signature the node produces`, () => {
    assert.strictEqual(signMessage(v.node.privateKey, v.message), v.signature);
  });
  test(`${name} message: the address the node verifies against`, () => {
    assert.strictEqual(verifyAddress(v.node.publicKey, NET), v.address);
    assert.ok(verifyMessage(v.message, v.signature, v.address, NET));
  });
}

test('the message hash is 32 bytes and covers the message', () => {
  const a = messageHash('one'), b = messageHash('two');
  assert.strictEqual(a.length, 32);
  assert.notDeepStrictEqual(a, b);
});

test('the signing key is recovered from the signature alone', () => {
  const pub = recoverPubkey(SHORT.message, SHORT.signature);
  assert.deepStrictEqual(pub, SHORT.node.publicKey);
});

test('a signature does not carry over to another message, key or address', () => {
  assert.ok(!verifyMessage(SHORT.message + '!', SHORT.signature, SHORT.address, NET), 'edited message');
  assert.ok(!verifyMessage(SHORT.message, LONG.signature, SHORT.address, NET), 'other key');
  assert.ok(!verifyMessage(SHORT.message, SHORT.signature, LONG.address, NET), 'other address');
});

test('malformed input is rejected rather than thrown at the caller', () => {
  for (const bad of ['', 'not base64 at all!!', btoa('too short'), btoa('x'.repeat(65))]) {
    assert.strictEqual(verifyMessage(SHORT.message, bad, SHORT.address, NET), false, bad.slice(0, 12));
  }
});

import { validateMessage } from '../src/message-signing.js';
test('strict readable message limits use UTF-16 code units', () => {
  const bad = ['', ' ', null, undefined, 1, {}, 'x'.repeat(1001), '😀'.repeat(501)];
  for (const [lo, hi] of [[0,31],[127,159],[0x200b,0x200f],[0x2028,0x202e],[0x2060,0x2069],[0xfeff,0xfeff]])
    for(let i=lo;i<=hi;i++) bad.push('a'+String.fromCharCode(i)+'b');
  for(const message of bad) assert.throws(() => validateMessage(message), { message: 'message must be one line of text of at most 1000 characters' });
  for(const message of ['hello', 'x'.repeat(1000), '😀'.repeat(500)]) assert.equal(validateMessage(message), message);
});
test('recovered key names the shared tb1 address', () => {
  const sig = signMessage(SHORT.node.privateKey, SHORT.message);
  assert.equal(btc.p2wpkh(recoverPubkey(SHORT.message, sig), NET).address, btc.p2wpkh(SHORT.node.publicKey, NET).address);
});

import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { requestApproval, anyPendingApproval, decideApproval } from '../src/approvals.js';
import './regtest/sw-stubs.mjs';
const routerSource = readFileSync(new URL('../src/provider-router.js', import.meta.url), 'utf8');
test('unconnected approval returns address only on approval and names all display rows', async () => {
  const block = routerSource.split("case 'signMessage': {")[1].split("\n    }\n")[0];
  const shown = { address: btc.p2wpkh(SHORT.node.publicKey, NET).address, index: 0 };
  let signs = 0;
  const run = vm.runInNewContext('(async () => {' + block + '})', {
    params: { message: SHORT.message }, origin: 'https://example.com', validateMessage,
    requireConnected: async () => {},
    ensureOpenOrThrow: async () => {}, requestApproval,
    engine: { currentAddress: () => shown, signMessage: (message, address) => {
      assert.equal(address, shown); signs++;
      return { address: shown.address, signature: signMessage(SHORT.node.privateKey, message) };
    } },
  });
  const rejected = run();
  await new Promise(resolve => setTimeout(resolve, 0));
  const pending = anyPendingApproval();
  assert.equal(pending.display.text, 'This proves the wallet is yours. It moves no coins.');
  assert.deepEqual(Array.from(pending.display.rows, r => Array.from(r)), [['Site', 'https://example.com'], ['Message', SHORT.message], ['Signed by', shown.address]]);
  const refusal = assert.rejects(rejected, { message: 'the user rejected the request' });
  await decideApproval(pending.id, false);
  await refusal;
  assert.equal(signs, 0);
  const accepted = run();
  await new Promise(resolve => setTimeout(resolve, 0));
  await decideApproval(anyPendingApproval().id, true);
  assert.deepEqual(await accepted, { address: shown.address, signature: SHORT.signature });
  assert.match(routerSource, /features: \['sign-message'/);
  const ui = readFileSync(new URL('../approval/approval.js', import.meta.url), 'utf8');
  assert.ok(ui.includes("'Sign a message for ' + a.origin + '?'"));
});
