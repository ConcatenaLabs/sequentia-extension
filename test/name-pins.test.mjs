// Payment-name pins (vendor/lnaddr.js): a lookup reads the store and writes nothing,
// and the key is stored only when that payment is confirmed. A store that cannot be
// read or written, or a key another confirmation already stored, stops the payment
// before it is signed or sent.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { NAME_WORDS, nameKey, signCode } from '../vendor/lnaddr.js';
import { buildPayCode } from '../vendor/pay-code.js';
import { LNADDR_DOMAIN } from '../src/config.js';
import { resetChromeStub } from './helpers/chrome-stub.mjs';
import {
  namePinStore, openNamePinStore, openNamedPayment, confirmReviewedSend, cancelReviewedSend, cancelSend, userRefusal,
} from '../src/default-mode.js';

resetChromeStub();

const read = (p) => readFileSync(new URL('../' + p, import.meta.url), 'utf8');
const PHRASE = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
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

function signedCode() {
  const k = nameKey(PHRASE);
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

  for (const raw of ['[]', 'null', '"alice"', '0']) {
    const junk = memory([[keyOf(SCRIPT), raw]]);
    const pins = namePinStore(SCRIPT, junk.storage);
    assert.throws(() => pins.get(ADDRESS), raw);
    await assert.rejects(lookup(pins, fetchFn), (e) => e.message === NAME_WORDS.pinsUnreadable, raw);
    assert.equal(junk.sets(), 0, raw);
  }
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
  assert.match(store, /JSON\.parse\(raw\)/);
  assert.doesNotMatch(store, /catch\s*\{[^}]*return\s*\{\s*\}/);
  assert.match(store, /return await openNamePinStore\(engine\.firstScriptPubKey\(\), area\)/);
  assert.match(store, /await area\.set\(\{ \[k\]: JSON\.stringify\(fresh\) \}\)/);
  const looked = dm.slice(dm.indexOf('export async function openNamedPayment'), dm.indexOf('export async function nameIndices'));
  assert.match(looked, /resolveLnAddress\(\{ text, asset, msat, domain: LNADDR_DOMAIN, base: LSP\.url, decode: \(x\) => decodeBolt11\(x\), pins,/);
  assert.doesNotMatch(looked, /commitPaymentPins|commitNamePin|\.set\(/);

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
