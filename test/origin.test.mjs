// Provider origin validation and content-script injection restrictions (#241):
// - manifest.json injects only into HTTPS and local loopback HTTP origins, never http://*/*
// - src/origin.js validates sender.origin strictly (never rebuilt from sender.url)
// - background.js uses dappOriginFromSender on every dapp entry point
// - content/inpage.js and content/content.js refuse non-secure or opaque ("null") contexts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const read = (p) => readFileSync(new URL('../' + p, import.meta.url), 'utf8');

function matchesManifestPattern(pattern, urlStr) {
  const m = pattern.match(/^(https?):\/\/([^/]+)(\/.*)$/);
  if (!m) return false;
  const [, scheme, hostPat, pathPat] = m;
  let u;
  try { u = new URL(urlStr); } catch { return false; }
  if (u.protocol !== scheme + ':') return false;
  if (hostPat !== '*' && u.hostname !== hostPat) return false;
  if (pathPat === '/*') return true;
  return u.pathname === pathPat;
}

test('manifest.json restricts both content scripts to HTTPS and loopback HTTP only', () => {
  const manifest = JSON.parse(read('manifest.json'));
  assert.ok(Array.isArray(manifest.content_scripts) && manifest.content_scripts.length === 2);
  const expected = ['https://*/*', 'http://localhost/*', 'http://127.0.0.1/*', 'http://[::1]/*'];
  for (const cs of manifest.content_scripts) {
    assert.deepEqual(cs.matches, expected, `matches for ${cs.js.join(',')}`);
    assert.ok(!cs.matches.includes('http://*/*'), 'must never include http://*/*');
    assert.ok(!cs.matches.includes('<all_urls>'), 'must never include <all_urls>');
    assert.notEqual(cs.all_frames, true, 'all_frames must stay false/unset');
    for (const allowedUrl of [
      'https://example.com/app',
      'https://sequentiatestnet.com/dex/',
      'http://localhost:8080/index.html',
      'http://127.0.0.1:3000/',
      'http://[::1]:5173/app',
    ]) {
      assert.ok(cs.matches.some((p) => matchesManifestPattern(p, allowedUrl)), `manifest must match ${allowedUrl}`);
    }
    for (const blockedUrl of [
      'http://example.com/app',
      'http://localhost.evil.com/',
      'http://127.0.0.1.evil.com/',
      'file:///etc/passwd',
    ]) {
      assert.ok(!cs.matches.some((p) => matchesManifestPattern(p, blockedUrl)), `manifest must NOT match ${blockedUrl}`);
    }
  }
});

test('src/origin.js allows HTTPS and loopback HTTP origins and rejects HTTP remote, sandboxed, and trick origins', async () => {
  const { isAllowedDappOrigin, dappOriginFromSender } = await import('../src/origin.js');

  const allowed = [
    'https://example.com',
    'https://dex.sequentiatestnet.com',
    'https://example.com:8443',
    'https://localhost',
    'https://localhost:8443',
    'https://127.0.0.1:8443',
    'https://[::1]:8443',
    'http://localhost',
    'http://localhost:8080',
    'http://127.0.0.1',
    'http://127.0.0.1:3000',
    'http://[::1]',
    'http://[::1]:5173',
  ];
  for (const o of allowed) {
    assert.equal(isAllowedDappOrigin(o), true, `expected allowed: ${o}`);
    assert.equal(dappOriginFromSender({ origin: o, url: o + '/app' }), o, `sender allowed: ${o}`);
  }

  const rejected = [
    'http://example.com',
    'http://example.com:8080',
    'http://192.168.1.10',
    'http://localhost.evil.com',
    'http://localhost.evil.com:8080',
    'http://127.0.0.1.evil.com',
    'http://evil.localhost',
    'http://localhost.',
    'http://[::ffff:127.0.0.1]',
    'http://0177.0.0.1',
    'http://[0:0:0:0:0:0:0:1]',
    'http://localhost:80',
    'https://example.com:443',
    'https://evil.com/path',
    'https://evil.com/',
    'https://user:pass@evil.com',
    'HTTPS://EXAMPLE.COM',
    ' https://example.com',
    'https://example.com ',
    'javascript:alert(1)',
    'file:///etc/passwd',
    'data:text/html,hi',
    'blob:https://example.com/1234',
    'chrome-extension://abcdefghijklmnopabcdefghijklmnop',
    'about:blank',
    'ftp://example.com',
    'null',
    '',
    null,
    undefined,
    123,
    {},
  ];
  for (const o of rejected) {
    assert.equal(isAllowedDappOrigin(o), false, `expected rejected: ${JSON.stringify(o)}`);
    assert.equal(dappOriginFromSender({ origin: o, url: 'https://trusted.example/app' }), null, `sender rejected: ${JSON.stringify(o)}`);
  }

  // Sandboxed page: sender.origin is "null" even when sender.url is a trusted HTTPS URL.
  assert.equal(
    dappOriginFromSender({ origin: 'null', url: 'https://trusted.example/app' }),
    null,
    'sandboxed origin "null" must never fall back to sender.url',
  );
  // Missing sender.origin even with valid HTTPS sender.url.
  assert.equal(
    dappOriginFromSender({ url: 'https://trusted.example/app' }),
    null,
    'missing sender.origin must be rejected even with HTTPS sender.url',
  );
  assert.equal(dappOriginFromSender(null), null);
  assert.equal(dappOriginFromSender(undefined), null);
});

test('background.js and provider-router.js validate dapp origins via src/origin.js and never parse sender.url', () => {
  const bg = read('background.js');
  assert.doesNotMatch(bg, /new URL\([^)]*sender\.url\)/, 'background.js must never rebuild origin from sender.url');
  assert.match(bg, /from '\.\/src\/origin\.js'/);
  assert.match(bg, /dappOriginFromSender\(port\.sender\)/);
  assert.match(bg, /dappOriginFromSender\(sender\)/);
  // Internal extension pages still allowed on ui scope.
  assert.match(bg, /sender\.id !== chrome\.runtime\.id \|\| \(sender\.url && !sender\.url\.startsWith\('chrome-extension:\/\/'\)\)/);

  const pr = read('src/provider-router.js');
  assert.match(pr, /from '\.\/origin\.js'/);
  assert.match(pr, /if \(!isAllowedDappOrigin\(origin\)\) throw new Error\('bad origin'\)/);
});

function runInpage({ isSecureContext, origin, locationOrigin = origin }) {
  const dispatched = [];
  const listeners = [];
  const posted = [];
  const win = {
    isSecureContext,
    origin,
    location: { origin: locationOrigin },
    addEventListener: (type, fn) => listeners.push({ type, fn }),
    dispatchEvent: (ev) => dispatched.push(ev),
    postMessage: (msg, target) => posted.push({ msg, target }),
  };
  const ctx = vm.createContext({
    window: win,
    Event: class Event { constructor(type) { this.type = type; } },
  });
  vm.runInContext(read('content/inpage.js'), ctx);
  return { win, dispatched, listeners, posted };
}

function runContent({ isSecureContext, origin, locationOrigin = origin }) {
  const windowListeners = new Map();
  const runtimeListeners = [];
  const postedToWindow = [];
  let connectCalls = 0;
  let sendMessageCalls = 0;
  const portPosted = [];
  const win = {
    isSecureContext,
    origin,
    location: { origin: locationOrigin },
    addEventListener: (type, fn) => {
      if (!windowListeners.has(type)) windowListeners.set(type, []);
      windowListeners.get(type).push(fn);
    },
    postMessage: (msg, target) => postedToWindow.push({ msg, target }),
  };
  const chrome = {
    runtime: {
      lastError: null,
      connect: () => {
        connectCalls++;
        return {
          onMessage: { addListener() {} },
          onDisconnect: { addListener() {} },
          postMessage: (m) => portPosted.push(m),
        };
      },
      sendMessage: () => { sendMessageCalls++; },
      onMessage: { addListener: (fn) => runtimeListeners.push(fn) },
    },
  };
  const ctx = vm.createContext({
    window: win,
    chrome,
    setInterval: () => 1,
    clearInterval: () => {},
  });
  vm.runInContext(read('content/content.js'), ctx);
  const fireMessage = (data) => {
    for (const fn of windowListeners.get('message') || []) {
      fn({ source: win, origin, data });
    }
  };
  return {
    win,
    fireMessage,
    stats: () => ({ connectCalls, sendMessageCalls, portPosted, runtimeListeners, postedToWindow }),
  };
}

test('content/inpage.js and content/content.js do not expose or bridge on insecure or sandboxed ("null") contexts', () => {
  // Plain HTTP non-secure context.
  const insecureInpage = runInpage({ isSecureContext: false, origin: 'http://example.com' });
  assert.equal(insecureInpage.win.sequentia, undefined);
  assert.equal(insecureInpage.dispatched.length, 0);

  const insecureContent = runContent({ isSecureContext: false, origin: 'http://example.com' });
  insecureContent.fireMessage({ __sequentiaWallet: 'req', id: 'q1', method: 'connect', params: {} });
  assert.equal(insecureContent.stats().connectCalls, 0);
  assert.equal(insecureContent.stats().sendMessageCalls, 0);
  assert.equal(insecureContent.stats().runtimeListeners.length, 0);

  // Sandboxed opaque origin ("null"), even if isSecureContext were true.
  const sandboxInpage = runInpage({ isSecureContext: true, origin: 'null', locationOrigin: 'null' });
  assert.equal(sandboxInpage.win.sequentia, undefined);
  assert.equal(sandboxInpage.dispatched.length, 0);

  const sandboxContent = runContent({ isSecureContext: true, origin: 'null', locationOrigin: 'null' });
  sandboxContent.fireMessage({ __sequentiaWallet: 'req', id: 'q1', method: 'connect', params: {} });
  assert.equal(sandboxContent.stats().connectCalls, 0);
  assert.equal(sandboxContent.stats().sendMessageCalls, 0);
  assert.equal(sandboxContent.stats().runtimeListeners.length, 0);

  // Valid HTTPS secure context works normally.
  const okInpage = runInpage({ isSecureContext: true, origin: 'https://dex.example' });
  assert.equal(okInpage.win.sequentia.isSequentia, true);
  assert.equal(okInpage.dispatched.length, 1);

  const okContent = runContent({ isSecureContext: true, origin: 'https://dex.example' });
  okContent.fireMessage({ __sequentiaWallet: 'req', id: 'q1', method: 'getCapabilities', params: {} });
  assert.equal(okContent.stats().connectCalls, 1);
  assert.equal(okContent.stats().portPosted.length, 1);
  assert.equal(okContent.stats().portPosted[0].method, 'getCapabilities');
});
