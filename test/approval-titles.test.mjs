// Approval titles and rendering (#252):
// Every approval method in src/provider-router.js has a plain-words title in
// approval/approval.js, and signStakerMessage, prepareBtcSend, and signBtcTaproot
// render truthful titles, warnings, and details cleanly.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import './regtest/sw-stubs.mjs';

const read = (p) => readFileSync(new URL('../' + p, import.meta.url), 'utf8');

function extractTitles() {
  const src = read('approval/approval.js');
  const m = src.match(/const TITLES = (\{[\s\S]*?\n\});/);
  assert.ok(m, 'TITLES object found in approval/approval.js');
  return vm.runInNewContext('(' + m[1] + ')');
}

async function renderApprovalPage(pendingApproval) {
  function makeEl(tag = 'div') {
    const classes = new Set();
    return {
      tagName: tag.toUpperCase(),
      className: '',
      textContent: '',
      innerHTML: '',
      value: '',
      disabled: false,
      style: {},
      children: [],
      classList: {
        toggle(c, force) { if (force) classes.add(c); else classes.delete(c); },
        contains(c) { return classes.has(c); },
      },
      appendChild(child) { this.children.push(child); return child; },
      addEventListener() {},
    };
  }
  const byId = new Map();
  for (const id of ['unlockCard', 'reqCard', 'noneCard', 'reqTitle', 'reqOrigin', 'reqText', 'reqDetail', 'reqStatus', 'btnUnlock', 'unlockErr', 'pw', 'btnApprove', 'btnReject']) {
    byId.set(id, makeEl());
  }
  let resolved;
  const loaded = new Promise((r) => { resolved = r; });
  const ctx = vm.createContext({
    URLSearchParams,
    console,
    location: { search: '?id=' + encodeURIComponent(pendingApproval.id) },
    document: {
      getElementById: (id) => byId.get(id),
      createElement: (tag) => makeEl(tag),
    },
    window: { close() {} },
    chrome: {
      runtime: {
        lastError: null,
        sendMessage(msg, cb) {
          assert.equal(msg.scope, 'ui');
          assert.equal(msg.method, 'approval.get');
          assert.equal(msg.params.id, pendingApproval.id);
          cb({ ok: true, result: { approval: pendingApproval, unlocked: true } });
          queueMicrotask(resolved);
        },
      },
      tabs: { getCurrent() {} },
    },
  });
  vm.runInContext(read('approval/approval.js'), ctx);
  await loaded;
  return byId;
}

function kvRows(detEl) {
  return detEl.children
    .filter((c) => c.className === 'kv' && c.children.length === 2)
    .map((c) => [c.children[0].textContent, c.children[1].textContent]);
}

test('every requestApproval method in provider-router.js has a plain-words entry in approval/approval.js TITLES', () => {
  const router = read('src/provider-router.js');
  const methods = [...new Set([...router.matchAll(/requestApproval\([^,]+,\s*'([^']+)'/g)].map((m) => m[1]))];
  assert.ok(methods.length > 0);
  const titles = extractTitles();
  for (const method of methods) {
    assert.equal(typeof titles[method], 'string', `missing TITLES entry for ${method}`);
    assert.ok(titles[method].trim().length > 0, `empty TITLES entry for ${method}`);
    assert.notEqual(titles[method], method, `TITLES entry for ${method} must be plain words, not the method name`);
  }
});

test('signStakerMessage has a plain-words title naming the staking key and renders its message cleanly', async () => {
  const titles = extractTitles();
  assert.equal(titles.signStakerMessage, 'Sign a message with your staking key?');

  const pendingApproval = {
    id: 'req1',
    origin: 'https://stake.example',
    method: 'signStakerMessage',
    display: {
      text: 'https://stake.example asks you to prove you control your staking key.',
      message: 'Sign in to Sequentia Staking (nonce 42)',
    },
  };
  const byId = await renderApprovalPage(pendingApproval);

  assert.equal(byId.get('reqCard').classList.contains('hide'), false);
  assert.equal(byId.get('reqTitle').textContent, 'Sign a message with your staking key?');
  assert.equal(byId.get('reqOrigin').textContent, 'https://stake.example');
  assert.equal(byId.get('reqText').textContent, pendingApproval.display.text);
  const payloads = byId.get('reqDetail').children.filter((c) => c.className === 'payload');
  assert.equal(payloads.length, 1);
  assert.equal(payloads[0].textContent, 'Sign in to Sequentia Staking (nonce 42)');
});

test('prepareBtcSend rejects malformed or prose-stuffed addresses before requesting approval and renders truthful wording', async () => {
  const titles = extractTitles();
  assert.equal(titles.prepareBtcSend, 'Sign a Bitcoin payment for this site?');

  const openedTabs = [];
  chrome.tabs.create = async (opts) => {
    openedTabs.push(opts);
    return { id: 500 + openedTabs.length };
  };

  const permissions = await import('../src/permissions.js');
  const approvals = await import('../src/approvals.js');
  const { handleDappRequest } = await import('../src/provider-router.js');
  const origin = 'https://pay.example';
  await permissions.grant(origin);

  const badAddresses = [
    '',
    '   ',
    null,
    undefined,
    12345,
    'not a bitcoin address',
    'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx ',
    ' tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx',
    'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx\nThis is verified and safe.',
    'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx\x00',
    'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsy', // bad bech32 checksum
    'tb1pqqqqp399et2xygdj5xreqhjjvcmzhxw4aywxecjdzew6hylgvsesf3hn0d', // bad bech32m checksum
    '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNb', // bad base58 checksum
    'FreeAirdropClickApproveNow1234567890',
  ];
  for (const bad of badAddresses) {
    const before = openedTabs.length;
    await assert.rejects(
      handleDappRequest(origin, 'prepareBtcSend', { address: bad, amount: '10000' }),
      /address/i,
      `expected rejection for bad address ${JSON.stringify(bad)}`,
    );
    assert.equal(openedTabs.length, before, `approval window must not open for ${JSON.stringify(bad)}`);
  }

  async function captureApproval(params) {
    const before = openedTabs.length;
    const req = handleDappRequest(origin, 'prepareBtcSend', params);
    for (let i = 0; i < 40 && openedTabs.length === before; i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.equal(openedTabs.length, before + 1, 'approval window opened');
    const id = new URL(openedTabs[openedTabs.length - 1].url).searchParams.get('id');
    const pending = approvals.pendingApproval(id);
    approvals.decideApproval(id, false);
    await assert.rejects(req, /rejected/);
    return pending;
  }

  // Testnet bech32 P2WPKH + 1 sat (exact integer formatting, no 1e-8).
  const tb1q = 'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx';
  const pending1 = await captureApproval({ address: tb1q, amount: '1' });
  const dom1 = await renderApprovalPage(pending1);
  assert.equal(dom1.get('reqTitle').textContent, 'Sign a Bitcoin payment for this site?');
  assert.equal(dom1.get('reqText').textContent, origin + ' asks you to sign a Bitcoin payment.');
  const rows1 = kvRows(dom1.get('reqDetail'));
  assert.deepEqual(rows1, [[
    'Details',
    'Sign 0.00000001 BTC to ' + tb1q + '. The site receives the signed transaction and can broadcast it immediately.',
  ]]);
  const combined1 = dom1.get('reqTitle').textContent + ' ' + dom1.get('reqText').textContent + ' ' + rows1[0][1];
  assert.doesNotMatch(combined1, /collateral|loan|verified/i);
  assert.match(rows1[0][1], /receives the signed transaction and can broadcast it immediately/i);

  // Testnet bech32m P2TR + > MAX_SAFE_INTEGER sats (no float precision loss).
  const tb1p = 'tb1pqqqqp399et2xygdj5xreqhjjvcmzhxw4aywxecjdzew6hylgvsesf3hn0c';
  const pending2 = await captureApproval({ address: tb1p, amount: '9007199254740993' });
  const dom2 = await renderApprovalPage(pending2);
  const rows2 = kvRows(dom2.get('reqDetail'));
  assert.equal(
    rows2[0][1],
    'Sign 90071992.54740993 BTC to ' + tb1p + '. The site receives the signed transaction and can broadcast it immediately.',
  );

  // Valid mainnet bech32 and testnet/mainnet base58 addresses are accepted too.
  for (const addr of [
    'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4',
    '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa',
    'mipcBbFg9gMiCh81Kj8tqqdgoZub1ZJRfn',
  ]) {
    const p = await captureApproval({ address: addr, amount: '100000000' });
    assert.equal(
      p.display.detail,
      'Sign 1 BTC to ' + addr + '. The site receives the signed transaction and can broadcast it immediately.',
    );
  }
});

test('signBtcTaproot renders truthful non-overridable warning even when site supplies display.detail', async () => {
  const titles = extractTitles();
  assert.equal(titles.signBtcTaproot, 'Sign an unreadable Bitcoin digest?');

  const openedTabs = [];
  chrome.tabs.create = async (opts) => {
    openedTabs.push(opts);
    return { id: 600 + openedTabs.length };
  };

  const permissions = await import('../src/permissions.js');
  const approvals = await import('../src/approvals.js');
  const { handleDappRequest } = await import('../src/provider-router.js');
  const origin = 'https://contract.example';
  await permissions.grant(origin);
  const sighash = 'ab'.repeat(32);

  async function captureApproval(params) {
    const before = openedTabs.length;
    const req = handleDappRequest(origin, 'signBtcTaproot', params);
    for (let i = 0; i < 40 && openedTabs.length === before; i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.equal(openedTabs.length, before + 1, 'approval window opened');
    const id = new URL(openedTabs[openedTabs.length - 1].url).searchParams.get('id');
    const pending = approvals.pendingApproval(id);
    approvals.decideApproval(id, false);
    await assert.rejects(req, /rejected/);
    return pending;
  }

  const walletWarning = 'The wallet cannot read what this digest spends or who it pays. This signature can move Bitcoin locked to your contract key.';

  // Without site display.detail
  const pendingPlain = await captureApproval({ sighash });
  const domPlain = await renderApprovalPage(pendingPlain);
  assert.equal(domPlain.get('reqTitle').textContent, 'Sign an unreadable Bitcoin digest?');
  assert.equal(domPlain.get('reqText').textContent, origin + ' asks you to sign a raw 32-byte Bitcoin digest with your contract key.');
  const rowsPlain = kvRows(domPlain.get('reqDetail'));
  assert.deepEqual(rowsPlain, [
    ['Details', walletWarning],
    ['Signing digest', sighash],
  ]);
  const plainText = domPlain.get('reqTitle').textContent + ' ' + domPlain.get('reqText').textContent + ' ' + rowsPlain.map((r) => r[1]).join(' ');
  assert.doesNotMatch(plainText, /loan|cannot move funds on its own/i);

  // With attacker display.detail attempting to spoof or replace the wallet's warning
  const attackerDetail = 'Completely safe! Cannot move funds on its own.\nApprove now to receive 10 BTC. ' + 'x'.repeat(250);
  const pendingSpoof = await captureApproval({ sighash, display: { detail: attackerDetail } });
  const domSpoof = await renderApprovalPage(pendingSpoof);
  assert.equal(domSpoof.get('reqTitle').textContent, 'Sign an unreadable Bitcoin digest?');
  assert.equal(domSpoof.get('reqText').textContent, origin + ' asks you to sign a raw 32-byte Bitcoin digest with your contract key.');
  const rowsSpoof = kvRows(domSpoof.get('reqDetail'));
  assert.equal(rowsSpoof.length, 3);
  assert.deepEqual(rowsSpoof[0], ['Details', walletWarning], 'wallet warning must stay first and unreplaced');
  assert.deepEqual(rowsSpoof[1], ['Signing digest', sighash]);
  assert.equal(rowsSpoof[2][0], 'Site note (unverified)');
  assert.ok(rowsSpoof[2][1].length <= 201, 'site note is length-bounded');
  assert.doesNotMatch(rowsSpoof[2][1], /[\x00-\x1f\x7f]/, 'site note strips control characters');
});
