// Approval titles and rendering (#252):
// Every approval method in src/provider-router.js has a plain-words title in
// approval/approval.js, and signStakerMessage renders its title and message cleanly.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const read = (p) => readFileSync(new URL('../' + p, import.meta.url), 'utf8');

function extractTitles() {
  const src = read('approval/approval.js');
  const m = src.match(/const TITLES = (\{[\s\S]*?\n\});/);
  assert.ok(m, 'TITLES object found in approval/approval.js');
  return vm.runInNewContext('(' + m[1] + ')');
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

  // Minimal DOM + chrome stub to run approval/approval.js end to end for signStakerMessage.
  function makeEl(tag = 'div') {
    const classes = new Set();
    const el = {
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
    return el;
  }
  const byId = new Map();
  for (const id of ['unlockCard', 'reqCard', 'noneCard', 'reqTitle', 'reqOrigin', 'reqText', 'reqDetail', 'reqStatus', 'btnUnlock', 'unlockErr', 'pw', 'btnApprove', 'btnReject']) {
    byId.set(id, makeEl());
  }
  const pendingApproval = {
    id: 'req1',
    origin: 'https://stake.example',
    method: 'signStakerMessage',
    display: {
      text: 'https://stake.example asks you to prove you control your staking key.',
      message: 'Sign in to Sequentia Staking (nonce 42)',
    },
  };
  let resolved;
  const loaded = new Promise((r) => { resolved = r; });
  const ctx = vm.createContext({
    URLSearchParams,
    console,
    location: { search: '?id=req1' },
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
          assert.equal(msg.params.id, 'req1');
          cb({ ok: true, result: { approval: pendingApproval, unlocked: true } });
          queueMicrotask(resolved);
        },
      },
      tabs: { getCurrent() {} },
    },
  });
  vm.runInContext(read('approval/approval.js'), ctx);
  await loaded;

  assert.equal(byId.get('reqCard').classList.contains('hide'), false);
  assert.equal(byId.get('reqTitle').textContent, 'Sign a message with your staking key?');
  assert.equal(byId.get('reqOrigin').textContent, 'https://stake.example');
  assert.equal(byId.get('reqText').textContent, pendingApproval.display.text);
  const payloads = byId.get('reqDetail').children.filter((c) => c.className === 'payload');
  assert.equal(payloads.length, 1);
  assert.equal(payloads[0].textContent, 'Sign in to Sequentia Staking (nonce 42)');
});
