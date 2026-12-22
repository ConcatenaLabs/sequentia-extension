// Payment-name pins (vendor/lnaddr.js): a lookup reads the store and writes nothing,
// and the key is stored only when that payment is confirmed. A store that cannot be
// read, a saved value that is not a key, or a key another confirmation already stored,
// stops the payment before it is signed or sent. The saved value is left as it is.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { NAME_WORDS, nameKey, signCode, readStoredPin, readNamePinStore, namePinOf, namePinMark } from '../vendor/lnaddr.js';
import { buildPayCode } from '../vendor/pay-code.js';
import { forbiddenIn } from '../vendor/user-trade.js';
import { LNADDR_DOMAIN } from '../src/config.js';
import { resetChromeStub } from './helpers/chrome-stub.mjs';
import {
  namePinStore, openNamePinStore, openNamedPayment, namePinReviewLines, confirmReviewedSend, cancelReviewedSend, cancelSend, userRefusal,
} from '../src/default-mode.js';

resetChromeStub();

const read = (p) => readFileSync(new URL('../' + p, import.meta.url), 'utf8');
const PHRASE = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const OTHER = 'zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo wrong';
const ADDRESS = 'alice@' + LNADDR_DOMAIN;
const PAY_TO = 'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx';
const SCRIPT = Uint8Array.from([1, 2, 3]);
const keyOf = (script) => 'ext.namePins.' + Array.from(script, (b) => b.toString(16).padStart(2, '0')).join('');

function memory(initial) {
  const box = new Map(initial || []);
  let sets = 0;
  return {
    box,
    sets: () => sets,
    storage: {
      getItem: (k) => (box.has(k) ? box.get(k) : null),
      setItem: (k, v) => { sets += 1; box.set(k, String(v)); },
    },
  };
}

function signedCode(phrase = PHRASE) {
  const k = nameKey(phrase);
  const code = buildPayCode({ address: PAY_TO });
  const body = { ok: true, pubkey: k.pub, ...signCode(k.priv, LNADDR_DOMAIN, 'alice', code), fresh: true };
  const fetchFn = async (url) => {
    assert.equal(url, 'https://sequentiatestnet.com/lsp/lnaddr/alice');
    return { ok: true, status: 200, json: async () => body };
  };
  return { k, code, fetchFn };
}

async function lookup(pins, fetchFn) {
  return await openNamedPayment({
    text: ADDRESS, asset: 'ab'.repeat(32), amtS: '1', pins, fetch: fetchFn,
  });
}

test('a lookup writes no pin, and a store that cannot be read is not a first payment', async () => {
  const { k, code, fetchFn } = signedCode();
  const mem = memory();
  const store = namePinStore(SCRIPT, mem.storage);
  assert.equal(store.get(ADDRESS), null, 'nothing stored yet');

  const opened = await lookup(store, fetchFn);
  assert.equal(opened.to, code);
  assert.deepEqual(opened.hold, { pins: [{ address: ADDRESS, key: k.pub }], store });
  assert.equal(mem.sets(), 0);
  assert.equal(store.get(ADDRESS), null);

  let sets = 0;
  const broken = namePinStore(SCRIPT, {
    getItem() { throw new Error('disk'); },
    setItem() { sets += 1; },
  });
  await assert.rejects(lookup(broken, fetchFn), (e) => e.message === NAME_WORDS.pinsUnreadable);
  assert.equal(sets, 0);
  assert.throws(() => broken.get(ADDRESS), (e) => e.message === 'disk');

  const corrupt = memory([[keyOf(SCRIPT), '{']]);
  const bad = namePinStore(SCRIPT, corrupt.storage);
  assert.throws(() => bad.get(ADDRESS));
  await assert.rejects(lookup(bad, fetchFn), (e) => e.message === NAME_WORDS.pinsUnreadable);
  assert.equal(corrupt.sets(), 0);
  assert.equal(corrupt.box.get(keyOf(SCRIPT)), '{', 'an unreadable record is left as it is');

  for (const raw of ['', '{', '[]', 'null', '"alice"', '0', '   ', '{"not":"json"', { nope: true }]) {
    const junk = memory([[keyOf(SCRIPT), raw]]);
    const pins = namePinStore(SCRIPT, junk.storage);
    assert.throws(() => pins.get(ADDRESS), (e) => e.message === NAME_WORDS.pinsUnreadable, String(raw));
    await assert.rejects(lookup(pins, fetchFn), (e) => e.message === NAME_WORDS.pinsUnreadable, String(raw));
    let signed = false;
    await assert.rejects(
      () => confirmReviewedSend({ nameHold: { pins: [{ address: ADDRESS, key: k.pub }], store: pins } }, () => { signed = true; }),
      (e) => e.message === NAME_WORDS.pinsUnreadable,
      String(raw),
    );
    assert.equal(signed, false, String(raw));
    assert.equal(junk.sets(), 0, String(raw));
    assert.equal(junk.box.get(keyOf(SCRIPT)), raw, String(raw));
  }
});

test('a saved value that is not a key is not a first payment and is not replaced', async () => {
  const { k, fetchFn } = signedCode();
  const pending = { address: ADDRESS, key: k.pub };
  for (const value of ['', 'zz', '0', null, 0, false, { key: k.pub }]) {
    const raw = JSON.stringify({ [ADDRESS]: value });
    const junk = memory([[keyOf(SCRIPT), raw]]);
    const pins = namePinStore(SCRIPT, junk.storage);
    assert.throws(() => pins.get(ADDRESS), (e) => e.message === NAME_WORDS.pinsUnreadable, JSON.stringify(value));
    await assert.rejects(lookup(pins, fetchFn), (e) => e.message === NAME_WORDS.pinsUnreadable, JSON.stringify(value));
    let signed = false;
    await assert.rejects(
      () => confirmReviewedSend({ nameHold: { pins: [pending], store: pins } }, () => { signed = true; }),
      (e) => e.message === NAME_WORDS.pinsUnreadable,
      JSON.stringify(value),
    );
    assert.equal(signed, false, JSON.stringify(value));
    assert.equal(junk.sets(), 0, JSON.stringify(value));
    assert.equal(junk.box.get(keyOf(SCRIPT)), raw, JSON.stringify(value));
  }
  // A store that answers with the same bad values, rather than throwing, is the same failure.
  for (const value of ['', 'not-a-key', 0, false, 123]) {
    let writes = 0;
    const pins = { get() { return value; }, set() { writes += 1; } };
    await assert.rejects(lookup(pins, fetchFn), (e) => e.message === NAME_WORDS.pinsUnreadable, String(value));
    let signed = false;
    await assert.rejects(
      () => confirmReviewedSend({ nameHold: { pins: [pending], store: pins } }, () => { signed = true; }),
      (e) => e.message === NAME_WORDS.pinsUnreadable,
      String(value),
    );
    assert.equal(signed, false, String(value));
    assert.equal(writes, 0, String(value));
  }
  assert.equal(readStoredPin(null), null);
  assert.equal(readStoredPin(undefined), null);
  assert.throws(() => readStoredPin(''), (e) => e.message === NAME_WORDS.pinsUnreadable);
  assert.equal(namePinOf(readNamePinStore('{}'), 'toString'), null);
  assert.equal(namePinOf(readNamePinStore(JSON.stringify({ [ADDRESS]: k.pub.toUpperCase() })), ADDRESS), k.pub);
  assert.equal(namePinMark(k.pub), k.pub.slice(0, 8));
});

test('a later lookup keeps the committed key and refuses a different one', async () => {
  const { k, fetchFn } = signedCode();
  const thief = signedCode(OTHER);
  const stored = '  ' + k.pub.toUpperCase() + '\n';
  const raw = JSON.stringify({ [ADDRESS]: stored });
  const mem = memory([[keyOf(SCRIPT), raw]]);
  const store = namePinStore(SCRIPT, mem.storage);

  const again = await lookup(store, fetchFn);
  assert.equal(again.to.length > 0, true);
  assert.equal(again.hold, null, 'a name already paid is not pinned again');
  assert.equal(store.get(ADDRESS), k.pub);
  assert.equal(mem.sets(), 0);
  assert.equal(mem.box.get(keyOf(SCRIPT)), raw, 'a matching key is not rewritten');
  const lines = namePinReviewLines(again.hold);
  assert.deepEqual(lines, []);

  await assert.rejects(lookup(store, thief.fetchFn), (e) => e.message === NAME_WORDS.changed);
  assert.equal(mem.sets(), 0);
  assert.equal(mem.box.get(keyOf(SCRIPT)), raw);
  let signed = false;
  await assert.rejects(
    () => confirmReviewedSend({ nameHold: { pins: [{ address: ADDRESS, key: thief.k.pub }], store } }, () => { signed = true; }),
    (e) => e.message === NAME_WORDS.changed,
  );
  assert.equal(signed, false);
  assert.equal(mem.sets(), 0);
  assert.equal(store.get(ADDRESS), k.pub);
  assert.equal(mem.box.get(keyOf(SCRIPT)), raw, 'a different key is not written over the stored one');

  const kept = await lookup(store, fetchFn);
  assert.equal(kept.hold, null);
  assert.equal(mem.sets(), 0);
  assert.equal(mem.box.get(keyOf(SCRIPT)), raw);
});

test('a first payment shows the key\'s mark and writes it only when confirmed', async () => {
  const { k, fetchFn } = signedCode();
  const mem = memory();
  const store = namePinStore(SCRIPT, mem.storage);
  const opened = await lookup(store, fetchFn);
  const lines = namePinReviewLines(opened.hold);
  assert.deepEqual(lines, [NAME_WORDS.firstPay(ADDRESS, k.pub.slice(0, 8))]);
  assert.equal(lines[0], `First payment to ${ADDRESS}. Its mark is ${k.pub.slice(0, 8)}. Check it with the recipient.`);
  assert.deepEqual(forbiddenIn(lines[0]), []);
  assert.deepEqual(forbiddenIn(NAME_WORDS.yourMark(k.pub.slice(0, 8))), []);
  assert.deepEqual(namePinReviewLines({ pins: [{ address: ADDRESS, key: k.pub }, { address: ADDRESS, key: 'nope' }] }), lines);
  assert.equal(mem.sets(), 0);
  assert.equal(store.get(ADDRESS), null);

  let signed = false;
  await confirmReviewedSend(opened.hold ? { nameHold: opened.hold } : {}, () => { signed = true; return { text: 'sent' }; });
  assert.equal(signed, true);
  assert.equal(store.get(ADDRESS), k.pub);
  assert.equal(mem.sets(), 1);
  await confirmReviewedSend({ nameHold: { pins: [{ address: ADDRESS, key: k.pub.toUpperCase() }], store } }, () => { signed = true; });
  assert.equal(mem.sets(), 1, 'confirming the same key again writes nothing more');
});

test('confirming a payment stores the pin; cancelling it does not', async () => {
  const { k, fetchFn } = signedCode();
  const mem = memory();
  const store = namePinStore(SCRIPT, mem.storage);
  const opened = await lookup(store, fetchFn);
  const plan = { id: 'review-1', nameHold: opened.hold };

  const angry = {
    get() { throw new Error('read'); },
    set() { throw new Error('write'); },
  };
  assert.deepEqual(
    cancelReviewedSend({ id: 'review-1', nameHold: { pins: opened.hold.pins, store: angry } }),
    { cancelled: true, id: 'review-1' },
  );
  assert.equal(mem.sets(), 0);
  assert.equal(store.get(ADDRESS), null);
  assert.deepEqual(cancelSend({ id: 'not-a-review' }), { cancelled: true, id: null });

  let signed = false;
  let seen = null;
  const sent = await confirmReviewedSend(plan, () => { signed = true; seen = store.get(ADDRESS); return { text: 'sent' }; });
  assert.equal(signed, true);
  assert.equal(seen, k.pub, 'the pin is stored before the payment is signed');
  assert.equal(sent.text, 'sent');
  assert.equal(store.get(ADDRESS), k.pub);
  assert.equal(mem.sets(), 1);

  const again = await lookup(store, fetchFn);
  assert.equal(again.hold, null, 'a name already paid is not pinned again');
  assert.equal(mem.sets(), 1);

  const other = namePinStore(Uint8Array.from([9, 9]), mem.storage);
  assert.equal(other.get(ADDRESS), null, 'another wallet does not read this one\'s pins');
});

test('a pin that cannot be stored, or that disagrees with one already stored, is not signed', async () => {
  const { k, fetchFn } = signedCode();
  const other = 'ff'.repeat(32);

  let sets = 0;
  const unwritable = namePinStore(SCRIPT, {
    getItem: () => null,
    setItem() { sets += 1; throw new Error('quota exceeded'); },
  });
  const opened = await lookup(unwritable, fetchFn);
  let signed = false;
  await assert.rejects(
    () => confirmReviewedSend({ nameHold: opened.hold }, () => { signed = true; }),
    (e) => e.message === 'quota exceeded',
  );
  assert.equal(signed, false);
  assert.equal(sets, 1, 'the write was attempted');
  assert.equal(userRefusal(new Error('quota exceeded')).message, 'quota exceeded');

  // The review was opened for this key; another confirmation stored a different one since.
  const mem = memory([[keyOf(SCRIPT), JSON.stringify({ [ADDRESS]: other })]]);
  const store = namePinStore(SCRIPT, mem.storage);
  const held = { nameHold: { pins: [{ address: ADDRESS, key: k.pub }], store } };
  signed = false;
  await assert.rejects(
    () => confirmReviewedSend(held, () => { signed = true; }),
    (e) => e.message === NAME_WORDS.changed,
  );
  assert.equal(signed, false);
  assert.equal(mem.sets(), 0);
  assert.equal(store.get(ADDRESS), other);

  const before = sets;
  const disk = namePinStore(SCRIPT, {
    getItem() { throw new Error('disk'); },
    setItem() { sets += 1; },
  });
  signed = false;
  await assert.rejects(
    () => confirmReviewedSend({ nameHold: { pins: [{ address: ADDRESS, key: k.pub }], store: disk } }, () => { signed = true; }),
    (e) => e.message === NAME_WORDS.pinsUnreadable,
  );
  assert.equal(signed, false);
  assert.equal(sets, before);
  assert.equal(userRefusal(new Error(NAME_WORDS.pinsUnreadable)).message, NAME_WORDS.pinsUnreadable);
  assert.equal(userRefusal(new Error(NAME_WORDS.changed)).message, NAME_WORDS.changed);
});

test('durable chrome.storage.local pin store fails closed on read/write errors and awaits persistence before send', async () => {
  const { k, fetchFn } = signedCode();
  const other = 'ff'.repeat(32);

  // Storage read failure on open rejects with pinsUnreadable (never silently empty).
  await assert.rejects(
    () => openNamePinStore(SCRIPT, {
      async get() { throw new Error('storage read failed'); },
      async set() {},
    }),
    (e) => e.message === NAME_WORDS.pinsUnreadable,
  );

  // Corrupt JSON in chrome.storage.local fails closed.
  await assert.rejects(
    () => openNamePinStore(SCRIPT, {
      async get() { return { [keyOf(SCRIPT)]: '{bad' }; },
      async set() {},
    }),
    (e) => e.message === NAME_WORDS.pinsUnreadable,
  );

  // Write failure on confirm rejects before send() runs and leaves storage untouched.
  const bag = new Map();
  let setCalls = 0;
  let failSet = true;
  const area = {
    async get(keys) {
      const out = {};
      for (const kk of keys) if (bag.has(kk)) out[kk] = bag.get(kk);
      return out;
    },
    async set(obj) {
      setCalls += 1;
      if (failSet) throw new Error('storage quota exceeded');
      for (const [kk, vv] of Object.entries(obj)) bag.set(kk, vv);
    },
  };
  const store = await openNamePinStore(SCRIPT, area);
  const opened = await lookup(store, fetchFn);
  assert.equal(setCalls, 0, 'lookup does not write to chrome.storage.local');
  let signed = false;
  await assert.rejects(
    () => confirmReviewedSend({ nameHold: opened.hold }, () => { signed = true; }),
    (e) => e.message === 'storage quota exceeded',
  );
  assert.equal(signed, false);
  assert.equal(setCalls, 1);
  assert.equal(bag.has(keyOf(SCRIPT)), false);

  // Successful durable persist completes BEFORE send() runs.
  failSet = false;
  let persistedBeforeSend = false;
  await confirmReviewedSend({ nameHold: opened.hold }, () => {
    persistedBeforeSend = bag.has(keyOf(SCRIPT)) && JSON.parse(bag.get(keyOf(SCRIPT)))[ADDRESS] === k.pub;
    signed = true;
    return { text: 'sent' };
  });
  assert.equal(signed, true);
  assert.equal(persistedBeforeSend, true);

  // Concurrent conflicting pin written in durable storage is detected on confirm.
  const store2 = await openNamePinStore(SCRIPT, area);
  bag.set(keyOf(SCRIPT), JSON.stringify({ [ADDRESS]: other }));
  signed = false;
  await assert.rejects(
    () => confirmReviewedSend({ nameHold: { pins: [{ address: ADDRESS, key: k.pub }], store: store2 } }, () => { signed = true; }),
    (e) => e.message === NAME_WORDS.changed,
  );
  assert.equal(signed, false);

  // A blank record, a value that is not a key, and a shim that is not an object are not a first payment.
  await assert.rejects(
    () => openNamePinStore(SCRIPT, {
      async get() { return { [keyOf(SCRIPT)]: '' }; },
      async set() { throw new Error('wrote'); },
    }),
    (e) => e.message === NAME_WORDS.pinsUnreadable,
  );
  const badValue = new Map([[keyOf(SCRIPT), JSON.stringify({ [ADDRESS]: '' })]]);
  const badArea = {
    async get(keys) {
      const out = {};
      for (const kk of keys) if (badValue.has(kk)) out[kk] = badValue.get(kk);
      return out;
    },
    async set() { throw new Error('wrote'); },
  };
  const badStore = await openNamePinStore(SCRIPT, badArea);
  await assert.rejects(lookup(badStore, fetchFn), (e) => e.message === NAME_WORDS.pinsUnreadable);
  signed = false;
  await assert.rejects(
    () => confirmReviewedSend({ nameHold: { pins: [{ address: ADDRESS, key: k.pub }], store: badStore } }, () => { signed = true; }),
    (e) => e.message === NAME_WORDS.pinsUnreadable,
  );
  assert.equal(signed, false);
  assert.equal(badValue.get(keyOf(SCRIPT)), JSON.stringify({ [ADDRESS]: '' }));

  const spaced = '  ' + k.pub.toUpperCase() + '\n';
  const keptBag = new Map([[keyOf(SCRIPT), JSON.stringify({ [ADDRESS]: spaced })]]);
  let keptWrites = 0;
  const keptArea = {
    async get(keys) {
      const out = {};
      for (const kk of keys) if (keptBag.has(kk)) out[kk] = keptBag.get(kk);
      return out;
    },
    async set(obj) { keptWrites += 1; for (const [kk, vv] of Object.entries(obj)) keptBag.set(kk, vv); },
  };
  const keptStore = await openNamePinStore(SCRIPT, keptArea);
  const kept = await lookup(keptStore, fetchFn);
  assert.equal(kept.hold, null);
  assert.equal(keptStore.get(ADDRESS), k.pub);
  assert.equal(keptWrites, 0);
  await confirmReviewedSend({ nameHold: { pins: [{ address: ADDRESS, key: k.pub }], store: keptStore } }, () => ({ text: 'sent' }));
  assert.equal(keptWrites, 0, 'a matching key is not written again');
  assert.equal(keptBag.get(keyOf(SCRIPT)), JSON.stringify({ [ADDRESS]: spaced }));
  signed = false;
  await assert.rejects(
    () => confirmReviewedSend({ nameHold: { pins: [{ address: ADDRESS, key: other }], store: keptStore } }, () => { signed = true; }),
    (e) => e.message === NAME_WORDS.changed,
  );
  assert.equal(signed, false);
  assert.equal(keptWrites, 0);
  assert.equal(keptBag.get(keyOf(SCRIPT)), JSON.stringify({ [ADDRESS]: spaced }));

  await assert.rejects(
    () => openNamePinStore(SCRIPT, {
      async get() { return { 'ext.lsShim': '{' }; },
      async set() { throw new Error('wrote'); },
    }),
    (e) => e.message === NAME_WORDS.pinsUnreadable,
  );
  await assert.rejects(
    () => openNamePinStore(SCRIPT, {
      async get() { return { 'ext.lsShim': { [keyOf(SCRIPT)]: '{' } }; },
      async set() { throw new Error('wrote'); },
    }),
    (e) => e.message === NAME_WORDS.pinsUnreadable,
  );

  // Explicitly stored null records (direct, shim, or legacy entry) fail closed rather than acting as first use.
  for (const badRecord of [
    { [keyOf(SCRIPT)]: null },
    { 'ext.lsShim': null },
    { 'ext.lsShim': { [keyOf(SCRIPT)]: null } },
  ]) {
    await assert.rejects(
      () => openNamePinStore(SCRIPT, {
        async get() { return badRecord; },
        async set() { throw new Error('wrote'); },
      }),
      (e) => e.message === NAME_WORDS.pinsUnreadable,
      JSON.stringify(badRecord),
    );
  }

  // Legacy ext.lsShim pins are honored if direct key is not yet written.
  const legacyBag = new Map([['ext.lsShim', { [keyOf(SCRIPT)]: JSON.stringify({ [ADDRESS]: other }) }]]);
  const legacyArea = {
    async get(keys) {
      const out = {};
      for (const kk of keys) if (legacyBag.has(kk)) out[kk] = legacyBag.get(kk);
      return out;
    },
    async set(obj) { for (const [kk, vv] of Object.entries(obj)) legacyBag.set(kk, vv); },
  };
  const legacyStore = await openNamePinStore(SCRIPT, legacyArea);
  assert.equal(legacyStore.get(ADDRESS), other);
});

test('the review stores a name pin only when it is confirmed, and before it signs', () => {
  const dm = read('src/default-mode.js');
  const store = dm.slice(dm.indexOf('function namePinKey'), dm.indexOf('export async function nameIndices'));
  assert.match(store, /readNamePinStore\(/);
  assert.match(store, /namePinOf\(/);
  assert.match(store, /storedNamePin\(/);
  assert.doesNotMatch(store, /\|\| null/);
  assert.doesNotMatch(store, /raw === ''/);
  assert.doesNotMatch(store, /catch\s*\{[^}]*return\s*\{\s*\}/);
  assert.match(store, /return await openNamePinStore\(engine\.firstScriptPubKey\(\), area\)/);
  assert.match(store, /await area\.set\(\{ \[k\]: JSON\.stringify\(fresh\) \}\)/);
  const looked = dm.slice(dm.indexOf('export async function openNamedPayment'), dm.indexOf('export function namePinReviewLines'));
  assert.match(looked, /resolveLnAddress\(\{ text, asset, msat, domain: LNADDR_DOMAIN, base: LSP\.url, decode: \(x\) => decodeBolt11\(x\), pins,/);
  assert.doesNotMatch(looked, /commitPaymentPins|commitNamePin|\.set\(/);
  const pay = dm.slice(dm.indexOf('if (parseLnAddress(text))'), dm.indexOf('// An invoice names what it is paid in'));
  assert.match(pay, /const extra = namePinReviewLines\(named\.hold\)/);
  assert.match(pay, /plan\.lines = \[\.\.\.\(plan\.lines \|\| \[\]\), \.\.\.extra\]/);
  assert.doesNotMatch(pay, /commitPaymentPins|commitNamePin|\.set\(/);

  const confirm = dm.slice(dm.indexOf('export async function confirmReviewedSend'), dm.indexOf('export function cancelReviewedSend'));
  assert.ok(confirm.indexOf('commitPaymentPins(plan.nameHold)') < confirm.indexOf('return await send()'));
  assert.ok(confirm.indexOf('plan.nameHold.store?.commit') < confirm.indexOf('return await send()'));
  const plan = dm.slice(dm.indexOf('async function confirmSendPlan'), dm.indexOf('export async function closeWallets'));
  const pinAt = plan.indexOf('confirmReviewedSend(p,');
  assert.ok(pinAt > 0);
  for (const marker of ["runUser('send'", 'engine.confirmSend', "arkHost('send'", 'ln.payInvoice']) {
    assert.ok(plan.indexOf(marker) > pinAt, marker);
  }
  const cancel = dm.slice(dm.indexOf('export function cancelReviewedSend'), dm.indexOf('export async function confirmSend'));
  assert.doesNotMatch(cancel, /commitPaymentPins|commitNamePin/);
  assert.match(cancel, /plans\.delete\(id\)/);

  assert.match(read('popup/popup.js'), /no\.onclick = \(\) => \{ release\(\); rpc\('default\.cancelSend', \{ id: plan\.id \}\)/);
  assert.match(read('popup/popup.js'), /rpc\('default\.confirmSend', \{ id: plan\.id \}\)/);
  assert.match(read('background.js'), /'default\.cancelSend': async \(p\) => dm\.cancelSend\(p \|\| \{\}\)/);
});
