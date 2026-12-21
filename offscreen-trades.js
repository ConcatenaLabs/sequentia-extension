// The trades started in the popup's Trade tab, followed here while the popup is closed
// (sequentia-extension#94; src/trade-follow.js says how, src/bg-trades.js when and for whom).
//
// This document shares the popup's localStorage, where the composer keeps each trade's record, so
// the background runs the popup's own engine (vendor/user-trade.js) over the popup's own records.
// The service worker asks for a pass (`utrade` `pass`) with the wallet to follow, { tag, token }, and
// says when to let it go (`stop`). Every command a pass needs goes back to the service worker
// (`utrade-ask`), which answers it only while that wallet is still the one open and unlocked.

import { createEngine } from './vendor/user-trade.js';
import { makeFollower, backgroundDeps, askThrough } from './src/trade-follow.js';

const log = (...a) => console.log(...a);
const locks = (typeof navigator !== 'undefined' && navigator.locks) || null;

// One command of a pass, through the service worker's gate.
const ask = askThrough((msg) => chrome.runtime.sendMessage(msg));

const follower = makeFollower({
  createEngine, ask, locks, log,
  depsOf: (wallet, askFor) => backgroundDeps(wallet, { ask: askFor, store: localStorage, locks, log }),
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (sender.id === chrome.runtime.id && msg?.scope === 'wallet-lifecycle') { follower.stop(); return false; }
  if (!msg || msg.scope !== 'utrade' || sender.id !== chrome.runtime.id) return;
  if (msg.op === 'stop') { follower.stop(); sendResponse({ ok: true }); return false; }
  if (msg.op === 'pass') {
    follower.pass(msg.wallet || null)
      .then((value) => sendResponse({ ok: true, value }))
      .catch((e) => sendResponse({ ok: false, error: String((e && e.message) || e) }));
    return true;
  }
  return false;
});
