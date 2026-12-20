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

test('prepareBtcSend rejects malformed, non-testnet4, or prose-stuffed addresses before requesting approval and renders truthful wording', async () => {
  const titles = extractTitles();
  assert.equal(titles.prepareBtcSend, 'Sign a Bitcoin payment for this site?');

  let autoRejectUnexpected = false;
  const openedTabs = [];
  chrome.tabs.create = async (opts) => {
    openedTabs.push(opts);
    if (autoRejectUnexpected) {
      const id = new URL(opts.url).searchParams.get('id');
      queueMicrotask(() => approvals.decideApproval(id, false));
    }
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
    // Mainnet and regtest addresses must be rejected (wallet is Bitcoin testnet4 only).
    'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4',
    'bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxqkedrcr',
    '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa',
    '3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy',
    'bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080',
  ];
  autoRejectUnexpected = true;
  try {
    for (const bad of badAddresses) {
      const before = openedTabs.length;
      await assert.rejects(
        handleDappRequest(origin, 'prepareBtcSend', { address: bad, amount: '10000' }),
        /address/i,
        `expected rejection for bad address ${JSON.stringify(bad)}`,
      );
      assert.equal(openedTabs.length, before, `approval window must not open for ${JSON.stringify(bad)}`);
    }
  } finally {
    autoRejectUnexpected = false;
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

  const expectedDetail = (btcStr, addr) =>
    'Sign ' + btcStr + ' BTC (plus network fee) to ' + addr + ' on Bitcoin testnet4. The site receives the signed transaction and can broadcast it immediately; the wallet performs no off-chain or loan check.';

  // Testnet bech32 P2WPKH + 1 sat (exact integer formatting, no 1e-8).
  const tb1q = 'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx';
  const pending1 = await captureApproval({ address: tb1q, amount: '1' });
  const dom1 = await renderApprovalPage(pending1);
  assert.equal(dom1.get('reqTitle').textContent, 'Sign a Bitcoin payment for this site?');
  assert.equal(dom1.get('reqText').textContent, origin + ' asks you to sign a Bitcoin payment.');
  const rows1 = kvRows(dom1.get('reqDetail'));
  assert.deepEqual(rows1, [['Details', expectedDetail('0.00000001', tb1q)]]);
  const combined1 = dom1.get('reqTitle').textContent + ' ' + dom1.get('reqText').textContent + ' ' + rows1[0][1];
  assert.doesNotMatch(combined1, /collateral|verified/i);
  assert.match(rows1[0][1], /plus network fee/i);
  assert.match(rows1[0][1], /Bitcoin testnet4/);
  assert.match(rows1[0][1], /receives the signed transaction and can broadcast it immediately/i);
  assert.match(rows1[0][1], /performs no off-chain or loan check/i);

  // Testnet bech32m P2TR + > MAX_SAFE_INTEGER sats (no float precision loss).
  const tb1p = 'tb1pqqqqp399et2xygdj5xreqhjjvcmzhxw4aywxecjdzew6hylgvsesf3hn0c';
  const pending2 = await captureApproval({ address: tb1p, amount: '9007199254740993' });
  const dom2 = await renderApprovalPage(pending2);
  const rows2 = kvRows(dom2.get('reqDetail'));
  assert.equal(rows2[0][1], expectedDetail('90071992.54740993', tb1p));

  // Valid testnet4 base58 P2PKH and P2SH addresses (accepted by BtcWallet.prepare).
  for (const addr of [
    'mipcBbFg9gMiCh81Kj8tqqdgoZub1ZJRfn',
    '2MzQwSSnBHWHqSAqtTVQ6v47XtaisrJa1Vc',
  ]) {
    const p = await captureApproval({ address: addr, amount: '100000000' });
    assert.equal(p.display.detail, expectedDetail('1', addr));
  }
});

test('signBtcTaproot renders truthful non-overridable warning naming shared Bitcoin contract key and sanitizes site notes', async () => {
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

  const expectedText = origin + ' asks you to sign a raw 32-byte Bitcoin digest with your shared Bitcoin contract key.';
  const walletWarning = 'The wallet cannot read what this digest spends or who it pays. This signature uses your Bitcoin contract key (shared across connected sites) and can move Bitcoin locked to that key in any site\u2019s contract.';

  // Without site display.detail
  const pendingPlain = await captureApproval({ sighash });
  const domPlain = await renderApprovalPage(pendingPlain);
  assert.equal(domPlain.get('reqTitle').textContent, 'Sign an unreadable Bitcoin digest?');
  assert.equal(domPlain.get('reqText').textContent, expectedText);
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
  assert.equal(domSpoof.get('reqText').textContent, expectedText);
  const rowsSpoof = kvRows(domSpoof.get('reqDetail'));
  assert.equal(rowsSpoof.length, 3);
  assert.deepEqual(rowsSpoof[0], ['Details', walletWarning], 'wallet warning must stay first and unreplaced');
  assert.deepEqual(rowsSpoof[1], ['Signing digest', sighash]);
  assert.equal(rowsSpoof[2][0], 'Site note (unverified)');
  assert.ok(Array.from(rowsSpoof[2][1]).length <= 201, 'site note is code-point length-bounded');
  assert.doesNotMatch(rowsSpoof[2][1], /[\x00-\x1f\x7f-\x9f]/, 'site note strips C0/C1 control characters');
  assert.doesNotMatch(rowsSpoof[2][1], /\p{Cf}/u, 'site note strips Unicode format characters');

  // Unicode format characters (zero-width, soft hyphen, bidi overrides/isolates, BOM, tag chars) are stripped.
  const cfPayload = 'pay\u200B\u200C\u200D\u2060\u00AD\uFEFF\u061C\u200E\u200F\u202A\u202E\u2066\u2069\u{E0001}\u{E0041}\u{E007F}ment\x07\x90ok';
  const pendingCf = await captureApproval({ sighash, display: { detail: cfPayload } });
  const domCf = await renderApprovalPage(pendingCf);
  const rowsCf = kvRows(domCf.get('reqDetail'));
  assert.equal(rowsCf.length, 3);
  assert.equal(rowsCf[2][1], 'payment ok');
  assert.doesNotMatch(rowsCf[2][1], /\p{Cf}/u);

  // Invisible format characters alone produce no site note row.
  const onlyInvisible = '\u200B\u200D\u2060\u00AD\u202E\u{E0041}\r\n\t ';
  const pendingInvisible = await captureApproval({ sighash, display: { detail: onlyInvisible } });
  const domInvisible = await renderApprovalPage(pendingInvisible);
  assert.equal(kvRows(domInvisible.get('reqDetail')).length, 2);

  // Truncation at 200 code points preserves surrogate pairs (never splits into a lone surrogate).
  const boundaryEmoji = 'a'.repeat(199) + '\u{1F525}' + 'z';
  const pendingBoundary = await captureApproval({ sighash, display: { detail: boundaryEmoji } });
  assert.equal(pendingBoundary.display.siteNote, 'a'.repeat(199) + '\u{1F525}\u2026');
  assert.equal(Array.from(pendingBoundary.display.siteNote).length, 201);
  assert.equal(pendingBoundary.display.siteNote.isWellFormed(), true, 'no lone surrogate at boundary');

  const exact200 = 'a'.repeat(199) + '\u{1F525}';
  const pendingExact = await captureApproval({ sighash, display: { detail: exact200 } });
  assert.equal(pendingExact.display.siteNote, exact200, '200 code points with astral char must not be truncated');
  assert.equal(pendingExact.display.siteNote.isWellFormed(), true);

  const manyEmoji = '\u{1F680}'.repeat(205);
  const pendingMany = await captureApproval({ sighash, display: { detail: manyEmoji } });
  assert.equal(pendingMany.display.siteNote, '\u{1F680}'.repeat(200) + '\u2026');
  assert.equal(Array.from(pendingMany.display.siteNote).length, 201);
  assert.equal(pendingMany.display.siteNote.isWellFormed(), true);
});
