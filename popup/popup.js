import { tradeLife, boundedFetch, overviewMatches } from '../src/trade-lifecycle.js';
import { renderChannels, resetChannels } from './channels.js';
import { uiRequest, keepPopupConnected } from '../src/ui-message.js';
import { reviewWait } from '../src/send-review-wait.js';
let activeSendReview = null;
// Popup UI. All wallet logic lives in the background engine; this file only
// renders state and relays user intents over the ui RPC scope.
import { lnInvoiceKind, prettyErr } from '../src/util.js';
import { userSplit, developerSplit } from '../src/balance-view.js';
import { partitionHidden } from '../src/hidden.js';
import { displayPair } from '../src/pair.js';
import { plannedCoins, releasingWords, developerReleasingLine } from '../src/leaf-schedule.js';
import { frozenSentence, plainRefusal, batchLine, servedPairs, supervisedAssets } from '../src/leaf-profiles.js';
import { chainGenesis } from '../src/chain-genesis.js';
import { DEFAULT_WORDS, heldAssetList, anchorDepth, homeSummary, homeOnWay, homeHours } from '../vendor/default-arca.js';
import { BTC_WORDS } from '../vendor/btc-ark.js';
import { IDLE_WORDS } from '../vendor/idle-stake.js';
import { STAKE_WORDS, poolName, poolPayout, formatDate } from '../vendor/stake-words.js';
import { STEP_CHANGED, RATES_NOT_READ, STEP_WAITS, LEAVE_UNAFFORDABLE, MOVE_UNAFFORDABLE, REFUSED_FEE, REFUSED_OTHER,
  BAD_POOL_KEY, answerClass } from '../vendor/stake-records.js';
import { poolVerdict, rankPools, shareWith } from '../vendor/idle-stake.js';
import { REVIEW_ENDED, explorerWords } from '../src/stake-texts.js';
// The shared words for a step that ends: shown as they are, never as "Failed".
const STEP_TEXTS = [STEP_CHANGED, RATES_NOT_READ, STEP_WAITS, LEAVE_UNAFFORDABLE, MOVE_UNAFFORDABLE, REFUSED_FEE, REFUSED_OTHER,
  BAD_POOL_KEY, STAKE_WORDS.couldNotRead, STAKE_WORDS.coinsNotRead, STAKE_WORDS.joinCoinsArriving, STAKE_WORDS.joinCoinsConfidential,
  STAKE_WORDS.joinFamiliesApart, STAKE_WORDS.earlierHeld, STAKE_WORDS.noteFailed, STAKE_WORDS.signedDiffers, STAKE_WORDS.joinNotFamily, STAKE_WORDS.noAnswer];
import { NAME_WORDS, nameProblem } from '../vendor/lnaddr.js';
import { receiveView, nameShown } from '../src/receive-view.js';
import { makeReceiveWatch } from '../vendor/receive-watch.js';
import { LNADDR_DOMAIN } from '../src/config.js';
import { SPEED_WORDS } from '../vendor/speed-up.js';
import { DROPPED_WORDS } from '../src/own-sends.js';
import { FAUCET_WORDS, faucetLabel } from '../vendor/faucet-wallet.js';
import { createEngine as createUserTrade } from '../vendor/user-trade.js';
import { sendReviewFee } from '../src/send-review-fee.js';
import { mountUserComposer } from '../vendor/user-composer.js';
import { holdFollow, popupEngine, tradesKey } from '../src/trade-follow.js';
import { makeComposerHooks } from '../src/composer-hooks.js';
import { makeRestrictedDeps } from '../src/restricted-hook.js';
import { makeOnchainDeps } from '../src/onchain-hook.js';
import { walletStopped, isWalletStopped } from '../src/wallet-stopped.js';
import { attachChooser, PICKER_WORDS } from '../vendor/asset-picker.js';
import { admittedReceives } from '../vendor/tooling/lsp/single-step-book.mjs';
import * as seqob from '../vendor/seqob.js';
import { toWire, fromWire } from '../src/wire.js';
import { BASE, ESPLORA, USER_PAIRS_URL, LEAF_MAKERS } from '../src/config.js';
import { REPORT_WORDS, createErrorLog, buildReport, sendReport, sentWords } from '../vendor/problem-report.js';

// The popup's recent errors: what it threw and every error it showed (.status.err).
const popupErrors = createErrorLog();
popupErrors.install(window, console);
new MutationObserver((ms) => {
  for (const m of ms) {
    const t = m.target.nodeType === 1 ? m.target : m.target.parentElement;
    const e = t && t.closest && t.closest('.status.err');
    if (e && e.id !== 'reportStatus' && e.textContent.trim()) popupErrors.note(e.textContent.trim());
  }
}).observe(document.documentElement, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['class'] });

const $ = (id) => document.getElementById(id);
// Default mode's Confidential switch on Receive (renderDefaultReceive): off whenever Receive opens.
let recvConf0 = false, recvFull = false, recvMore = false, recvOampOpen = false;
const el = (t, c, txt) => { const e = document.createElement(t); if (c) e.className = c; if (txt != null) e.textContent = txt; return e; };

const rpc = (method, params = {}) => uiRequest(chrome.runtime, method, params).catch((e) => {
  if (isWalletStopped(e)) recoverWallet().catch(() => {});
  throw e;
});

// Keep the service worker (and its wasm engine) warm while the popup is open.
keepPopupConnected(chrome.runtime);

function fmtAtoms(atoms, d) {
  let a = BigInt(atoms); const neg = a < 0n; if (neg) a = -a;
  const base = 10n ** BigInt(d);
  let s = (a / base).toString();
  if (d > 0) { const f = (a % base).toString().padStart(d, '0').replace(/0+$/, ''); if (f) s += '.' + f; }
  return (neg ? '-' : '') + s;
}
// An amount a person reads, grouped as the web wallet's Balance groups it ("500,000"); fmtAtoms
// stays plain for amounts put in a field.
function fmtAmount(atoms, d) {
  const plain = fmtAtoms(atoms, d), neg = plain.startsWith('-'), [i, f] = (neg ? plain.slice(1) : plain).split('.');
  let grouped = i;
  try { grouped = BigInt(i).toLocaleString(); } catch {}
  return (neg ? '-' : '') + grouped + (f ? '.' + f : '');
}
const looksLikeBolt11 = (s) => /^ln(bc|tb|tbs|ert|sq|tsq)[0-9a-z]+$/i.test((s || '').trim());

const VIEWS = ['vBoot', 'vWelcome', 'vCreate', 'vImport', 'vUnlock', 'vApp'];
function view(id) { for (const v of VIEWS) $(v).classList.toggle('hide', v !== id); }

const TABS = ['balance', 'send', 'receive', 'trade', 'stake', 'history', 'settings'];
function tab(name) {
  // Receive's Confidential switch is a choice for one payment: off again once Receive is left.
  if (name !== 'receive') { recvConf0 = false; recvFull = false; recvMore = false; recvOampOpen = false; recvW.stop(); }
  if (name !== 'send' && activeSendReview) { activeSendReview.cancel(); activeSendReview.close(); $('btnDReview').disabled = false; activeSendReview = null; }
  for (const t of TABS) $('t' + t[0].toUpperCase() + t.slice(1)).classList.toggle('hide', t !== name);
  for (const b of document.querySelectorAll('.tabs [data-tab]')) b.classList.toggle('on', b.dataset.tab === name);
  if (name === 'receive') { if (isDefault()) renderDefaultReceive(); else renderReceive(); }
  if (name === 'history') renderHistory();
  if (name === 'settings') { renderSettings(); paintReport(); }
  if (name === 'send') { if (isDefault()) fillDefaultSend(); else fillSendSelectors(); }
  if (name === 'trade') renderTrade();
  if (name === 'stake') { renderStakes(); renderStake().then(() => askIfIdle()); renderRewards(); }
}
for (const b of document.querySelectorAll('.tabs [data-tab]')) b.onclick = () => tab(b.dataset.tab);

let overviewEpoch = 0;
let OV = null;   // last overview snapshot

// ---- boot / routing ----
async function boot() {
  const st = await rpc('state');
  if (!st.hasVault) { view('vWelcome'); return; }
  if (!st.unlocked) { view('vUnlock'); setTimeout(() => $('unlockPw').focus(), 50); return; }
  view('vApp');
  await refreshOverview();
  askIfIdle();
}

// ---- onboarding ----
$('btnStartCreate').onclick = async () => {
  const { mnemonic } = await rpc('generateMnemonic');
  const box = $('newPhrase'); box.innerHTML = '';
  mnemonic.split(' ').forEach((w, i) => {
    const s = el('span'); const n = el('i', null, String(i + 1)); s.appendChild(n); s.appendChild(document.createTextNode(w)); box.appendChild(s);
  });
  box.dataset.phrase = mnemonic;
  view('vCreate');
};
$('btnCreateBack').onclick = () => view('vWelcome');
$('btnCreateGo').onclick = async () => {
  $('createErr').textContent = '';
  const pw = $('createPw').value;
  if (pw !== $('createPw2').value) { $('createErr').textContent = 'Passwords do not match.'; return; }
  try {
    $('btnCreateGo').disabled = true;
    await rpc('create', { mnemonic: $('newPhrase').dataset.phrase, password: pw });
    resetChannels($('leafChannels'));
    dropComposer();
    view('vApp'); await refreshOverview(); reopenTrade();
  } catch (e) { $('createErr').textContent = e.message; }
  finally { $('btnCreateGo').disabled = false; }
};
$('btnStartImport').onclick = () => view('vImport');
$('btnImportBack').onclick = () => view('vWelcome');
$('btnImportGo').onclick = async () => {
  $('importErr').textContent = '';
  const pw = $('importPw').value;
  if (pw !== $('importPw2').value) { $('importErr').textContent = 'Passwords do not match.'; return; }
  try {
    $('btnImportGo').disabled = true;
    await rpc('create', { mnemonic: $('importPhrase').value, password: pw });
    resetChannels($('leafChannels'));
    dropComposer();
    view('vApp'); await refreshOverview(); reopenTrade(); askIfIdle();
  } catch (e) { $('importErr').textContent = e.message; }
  finally { $('btnImportGo').disabled = false; }
};

// ---- unlock / lock ----
$('btnUnlock').onclick = async () => {
  $('unlockErr').textContent = '';
  try {
    $('btnUnlock').disabled = true;
    await rpc('unlock', { password: $('unlockPw').value });
    resetChannels($('leafChannels'));
    view('vApp'); await refreshOverview(); reopenTrade(); askIfIdle();
  } catch (e) { $('unlockErr').textContent = e.message; }
  finally { $('btnUnlock').disabled = false; }
};
$('unlockPw').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('btnUnlock').click(); });
$('btnLock').onclick = async () => { resetChannels($('leafChannels')); dropComposer(); await rpc('lock'); view('vUnlock'); };

async function refreshDisplayedOverview() {
  const captured = OV, epoch = overviewEpoch;
  const value = await rpc('overview', { withLn: false });
  if (!overviewMatches(OV, captured, value, overviewEpoch, epoch)) return;
  OV = value; renderOverview();
}
async function recoverWallet() {
  const tag = OV?.tag;
  dropComposer();
  const epoch = overviewEpoch;
  if (!tag) return;
  const request = (method, params) => uiRequest(chrome.runtime, method, params);
  const state = await request('state');
  if (!state.unlocked || epoch !== overviewEpoch || OV?.tag !== tag) return;
  const value = await request('overview', { withLn: true });
  if (epoch !== overviewEpoch || OV?.tag !== tag || value?.tag !== tag) return;
  OV = value;
  renderOverview();
  reopenTrade();
}
// ---- balance ----
async function refreshOverview() {
  // Fast paint without Lightning, then a second pass folding LN in.
  const epoch = overviewEpoch;
  try { const value = await rpc('overview', { withLn: false }); if (epoch !== overviewEpoch) return; OV = value; renderOverview(); } catch (e) { $('syncNote').textContent = e.message; }
  rpc('sync').then(async () => {
    const captured = OV;
    const value = await rpc('overview', { withLn: true });
    if (!overviewMatches(OV, captured, value, overviewEpoch, epoch)) return;
    OV = value; renderOverview();
  }).catch((e) => { $('syncNote').className = 'status err'; $('syncNote').textContent = 'Sync failed: ' + e.message; });
}

// When the service that holds the wallet's coins for instant payments does not answer, the coins
// still go home, from what the wallet holds and the chain alone (the host's `home`): one card above
// the list, in both modes, with one button, and a line for each asset on its way home. The words
// are the web wallet's default mode (its docs/DEFAULT_MODE.md, "When the service does not answer").
const homeMeta = (h) => { const r = OV && OV.rows.find((x) => x.key === h); return r ? { ticker: r.ticker, precision: r.precision } : { ticker: String(h).slice(0, 8), precision: 0 }; };
const homeAmt = (h, atoms) => fmtAmount(atoms, homeMeta(h).precision);
let homeAsking = 0;
async function renderHome() {
  const asked = ++homeAsking;
  let home = null;
  try { home = (await rpc('leaves.home')).home; } catch { home = null; }
  if (asked !== homeAsking) return;
  const box = $('homeCard'); box.innerHTML = '';
  const offer = home && home.unreachable && (home.offer || []).length ? home.offer : null;
  const way = home ? homeOnWay(home.onWay || [], Date.now()) : [];
  box.classList.toggle('hide', !offer && !way.length);
  for (const w of way) box.appendChild(el('div', 'sub home-onway', DEFAULT_WORDS.homeOnWay(homeAmt(w.asset, w.atoms), homeMeta(w.asset).ticker, w.hours)));
  if (offer) {
    box.appendChild(el('p', 'home-line', DEFAULT_WORDS.homeLine));
    const b = el('button', 'primary', DEFAULT_WORDS.homeButton); b.id = 'btnTakeHome'; b.onclick = () => takeHomeDialog();
    const r = el('div', 'row'); r.appendChild(b); box.appendChild(r);
  }
}
setInterval(() => { if (OV && !$('tBalance').classList.contains('hide')) { renderHome().catch(() => {}); renderNews().catch(() => {}); } }, 15000);
// A payment to an address that did not reach it (not made, or taken back): said once, on one card
// above the list with OK, in both modes, the next time the popup is open if it was closed
// meanwhile (the web wallet's default mode, Send).
let newsAsking = 0;
async function renderNews() {
  const asked = ++newsAsking;
  let news = [];
  try { news = (await rpc('default.addressNews')).news || []; } catch { news = []; }
  if (asked !== newsAsking) return;
  const box = $('newsCard'); box.innerHTML = '';
  box.classList.toggle('hide', !news.length);
  for (const n of news) {
    const line = el('div', 'news-line'); line.dataset.offboard = n.id;
    line.appendChild(el('p', 'news-text', n.text));
    const b = el('button', 'ghost tiny', DEFAULT_WORDS.newsOk);
    b.onclick = async () => { await rpc('default.addressPaymentTold', { id: n.id }).catch(() => {}); renderNews().catch(() => {}); };
    line.appendChild(b); box.appendChild(line);
  }
}
async function takeHomeDialog() {
  const { m, c } = modal(DEFAULT_WORDS.homeTitle);
  const body = el('div', 'home-review'); c.appendChild(body);
  const st = el('div', 'status', DEFAULT_WORDS.homeQuoting); c.appendChild(st);
  const row = el('div', 'row');
  const ok = el('button', 'primary', DEFAULT_WORDS.homeConfirm); ok.id = 'btnTakeHomeConfirm'; ok.disabled = true;
  const no = el('button', 'ghost', 'Cancel'); no.onclick = () => m.remove();
  row.appendChild(ok); row.appendChild(no); c.appendChild(row);
  let q = null;
  try { q = (await rpc('leaves.homeQuote')).quote; } catch (e) { console.warn('[home] quote:', e.message); }
  const sum = q ? homeSummary(q) : { assets: [], refused: [], count: 0, delaySeconds: 0 };
  st.textContent = '';
  for (const a of sum.assets) {
    const fees = a.fees.filter((f) => f.atoms > 0n).map((f) => homeAmt(f.asset, f.atoms) + ' ' + homeMeta(f.asset).ticker).join(' + ');
    body.appendChild(el('div', 'home-asset', DEFAULT_WORDS.homeAsset(homeAmt(a.asset, a.atoms), homeMeta(a.asset).ticker, fees)));
  }
  if (sum.count) body.appendChild(el('p', 'sub', DEFAULT_WORDS.homeWhen(homeHours(sum.delaySeconds))));
  for (const r of sum.refused) body.appendChild(el('p', 'sub', DEFAULT_WORDS.homeNotNow(homeAmt(r.asset, r.atoms), homeMeta(r.asset).ticker)));
  if (!sum.count) { st.className = 'status err'; st.textContent = DEFAULT_WORDS.homeNothing; return; }
  ok.disabled = false;
  ok.onclick = async () => {
    ok.disabled = true; no.disabled = true; st.className = 'status'; st.textContent = DEFAULT_WORDS.homeWorking;
    let r = null;
    try { r = (await rpc('leaves.takeHome', { quote: q })).result; } catch (e) { console.warn('[home] take:', e.message); }
    no.disabled = false; no.textContent = 'Done'; ok.classList.add('hide');
    const gone = new Map(), back = new Map();
    for (const x of (r && r.started) || []) gone.set(x.coin.asset, (gone.get(x.coin.asset) || 0n) + BigInt(x.coin.value));
    for (const x of (r && r.refused) || []) { back.set(x.coin.asset, (back.get(x.coin.asset) || 0n) + BigInt(x.coin.value)); console.warn('[home] refused:', x.coin.leaf_id, x.error && x.error.message); }
    body.innerHTML = '';
    const hours = homeHours(sum.delaySeconds);
    for (const [h, a] of gone) body.appendChild(el('div', 'sub home-onway', DEFAULT_WORDS.homeOnWay(homeAmt(h, a), homeMeta(h).ticker, hours)));
    for (const [h, a] of back) body.appendChild(el('div', 'sub', DEFAULT_WORDS.homeNotNow(homeAmt(h, a), homeMeta(h).ticker)));
    st.className = gone.size ? 'status ok' : 'status err'; st.textContent = gone.size ? '' : DEFAULT_WORDS.homeNothing;
    renderHome().catch(() => {});
  };
}

function renderOverview() {
  if (!OV) return;
  applyMode();
  renderHome().catch(() => {});
  renderNews().catch(() => {});
  $('headline').textContent = OV.totalRefStr || '—';
  $('headlineSub').textContent = 'Portfolio total' + (OV.pricesStale ? ' · prices may be stale' : '');
  $('syncNote').className = 'status';
  $('syncNote').textContent = OV.scanned ? '' : 'Syncing…';
  const refSel = $('refSel'); refSel.innerHTML = '';
  const opts = OV.refOptions.includes(OV.ref) ? OV.refOptions : [...OV.refOptions, OV.ref];
  for (const o of opts) { const op = el('option', null, o); op.value = o; if (o === OV.ref) op.selected = true; refSel.appendChild(op); }
  refSel.onchange = async () => { await rpc('setSettings', { refCcy: refSel.value }); refreshOverview(); };

  const list = $('assetList'); list.innerHTML = '';
  const dev = OV.mode === 'developer';
  if (dev && OV.pendingMove && OV.pendingMove.ticker) {
    const n = el('div', 'status', 'Finishing a pending move of ' + OV.pendingMove.ticker + ' to Lightning…');
    list.appendChild(n);
  }
  // Each figure counts every part (on-chain, leaves, Lightning and, for the Sequence
  // token, staked) in both modes. User mode shows that one figure, its parts a tap away
  // in plain words; developer mode names every rail under it, with Move to and from
  // Lightning.
  // Hidden assets leave the list for a folded "Hidden assets (N)" at its foot; they still count in
  // the total, which the service worker made over every row.
  const { shown, folded } = partitionHidden(OV.rows, OV.hidden);
  for (const r of shown) {
    const row = el('div', 'asset-row'); row.dataset.key = r.key;
    const head = el('div', 'arow-head');
    const tk = el('span', 'tk', r.ticker); tk.title = r.ticker; head.appendChild(tk);
    if (r.verified) { const b = el('span', 'badge-v', '✓'); b.title = r.key === 'BTC' ? 'Bitcoin testnet4' : (r.domain ? 'Verified · ' + r.domain : 'Verified in the Sequentia asset registry'); head.appendChild(b); }
    else if (!r.registered) { const b = el('span', 'badge-u', '⚠'); b.title = 'Not in the asset registry. Anyone can issue an asset with any ticker; verify the issuer before trusting it.'; head.appendChild(b); }
    const mid = el('div', 'grow');
    const nm = el('div', 'sub', r.name); nm.title = r.name + (r.domain ? ' · registered by ' + r.domain : '');
    mid.appendChild(nm); head.appendChild(mid);
    const amt = el('span', 'amt');
    amt.appendChild(el('div', 'fig', fmtAtoms(r.total, r.precision)));
    if (r.refStr) amt.appendChild(el('div', 'sub', r.refStr));
    head.appendChild(amt);
    row.appendChild(head);
    // A holding its issuer has frozen for this wallet: one plain sentence, in both modes,
    // never hidden.
    if (BigInt(r.frozen || 0) > 0n) row.appendChild(el('div', 'sub frozen-line', frozenSentence(fmtAtoms(r.frozen, r.precision), r.ticker)));
    // Only developer mode says what is moving or arriving under the figure (#143, web #477).
    // Default mode shows the balance alone; freezes and vesting dates remain in both modes.
    // Of it, what a Bitcoin reorganisation took back out of the chain is said apart: never a loss.
    if (dev) {
      // What has vested and the wallet is taking up counts as arriving.
      const vestedArr = (Array.isArray(r.vesting) ? r.vesting : []).filter((l) => l.arriving).reduce((n, l) => n + BigInt(l.atoms), 0n);
      const arr = BigInt(r.arriving || 0) + vestedArr, rd0 = BigInt(r.redoing || 0), rd = rd0 > arr ? arr : rd0;
      // What is on its way from the wallet's own Lightning channel to where it is sent in seconds.
      const mv = BigInt(r.moving || 0);
      if (mv > 0n) row.appendChild(el('div', 'sub moving-line', DEFAULT_WORDS.moving(fmtAtoms(mv, r.precision), r.ticker)));
      if (arr - rd > 0n && !(mv > 0n && r.key === 'BTC')) row.appendChild(el('div', 'sub arriving-line', DEFAULT_WORDS.arriving(fmtAtoms(arr - rd, r.precision), r.ticker)));
      if (rd > 0n) row.appendChild(el('div', 'sub redoing-line', DEFAULT_WORDS.redoing(fmtAtoms(rd, r.precision), r.ticker)));
      const ks = BigInt(r.keptSafe || 0);
      if (ks > 0n) row.appendChild(el('div', 'sub kept-safe-line', DEFAULT_WORDS.keptSafe(fmtAtoms(ks, r.precision), r.ticker)));
    }
    // What vests later: one line for each date still to come, in both modes.
    for (const l of (Array.isArray(r.vesting) ? r.vesting : []).filter((x) => !x.arriving)) row.appendChild(el('div', 'sub vests-line', DEFAULT_WORDS.vests(fmtAtoms(l.atoms, r.precision), r.ticker, l.vests)));

    if (r.restricted && r.legend) {
      const meta = el('div', 'ln-meta'); meta.appendChild(el('div', null, r.legend)); row.appendChild(meta);
    }
    // BTC leaving the Bitcoin ark alone: what happened and what it cost, in both modes.
    if (r.exitNote) row.appendChild(el('div', 'sub exit-line', r.exitNote));
    const fmt = (v) => fmtAtoms(v, r.precision);
    if (!dev) {
      // A tap opens the row's details: what is staked of it, and hiding it (never BTC).
      const split = userSplit(r, fmt);
      const canHide = r.key !== 'BTC' && !r.restricted;
      if (split || canHide) {
        row.classList.add('tappable'); row.title = 'Show details';
        if (SPLIT_OPEN.has(r.key)) {
          if (split) row.appendChild(el('div', 'sub rail-split', split));
          if (canHide) row.appendChild(hideButton(r, true));
        }
        row.onclick = () => { if (SPLIT_OPEN.has(r.key)) SPLIT_OPEN.delete(r.key); else SPLIT_OPEN.add(r.key); renderOverview(); };
      }
      list.appendChild(row);
      continue;
    }
    // Developer mode: every rail of the asset on one line. BTC is never a leaf.
    if (r.key !== 'BTC' && !r.restricted) row.appendChild(el('div', 'sub rail-split', developerSplit(r, fmt)));
    if (r.key === 'BTC' && BigInt(r.ark || 0) > 0n) {
      row.appendChild(el('div', 'sub rail-split', fmt(r.onchain) + ' on-chain · ' + fmt(r.ark) + ' on the Bitcoin ark' + (BigInt(r.ln || 0) > 0n ? ' · ' + fmt(r.ln) + ' Lightning' : '')));
      row.appendChild(exitPanel());
    }
    const lnAtoms = BigInt(r.ln || 0);
    const canMove = (r.key === 'BTC' || r.feePriced) && !r.restricted;
    if (OV.lnDeployed && canMove && (lnAtoms > 0n || BigInt(r.onchain) > 0n)) {
      const meta = el('div', 'ln-meta');
      meta.appendChild(el('div', null, lnAtoms > 0n
        ? '⚡ ' + fmtAtoms(r.ln, r.precision) + ' ' + r.ticker + ' in Lightning · ' + fmtAtoms(r.onchain, r.precision) + ' on-chain'
        : '⚡ Not in Lightning yet · ' + fmtAtoms(r.onchain, r.precision) + ' ' + r.ticker + ' on-chain'));
      const acts = el('div', 'bal-acts');
      if (BigInt(r.onchain) > 0n) {
        const b = el('button', 'ghost tiny', lnAtoms > 0n ? 'Add to Lightning' : 'Move to Lightning');
        b.onclick = () => moveDialog(r);
        acts.appendChild(b);
      }
      if (lnAtoms > 0n) {
        const c = el('button', 'ghost tiny', 'Move to chain');
        c.onclick = () => closeDialog(r);
        acts.appendChild(c);
      }
      meta.appendChild(acts);
      row.appendChild(meta);
    }
    if (!r.restricted && r.key !== 'BTC') row.appendChild(hideButton(r, true));
    list.appendChild(row);
  }
  if (folded.length) {
    const hdr = el('div', 'sub hidden-fold tappable', (HIDDEN_OPEN ? '▾ ' : '▸ ') + 'Hidden assets (' + folded.length + ')');
    hdr.onclick = () => { HIDDEN_OPEN = !HIDDEN_OPEN; renderOverview(); };
    list.appendChild(hdr);
    if (HIDDEN_OPEN) for (const r of folded) {
      const row = el('div', 'asset-row hidden-row'); row.dataset.key = r.key;
      const head = el('div', 'arow-head');
      head.appendChild(el('span', 'tk', r.ticker));
      head.appendChild(el('div', 'grow'));
      const amt = el('span', 'amt'); amt.appendChild(el('div', 'fig', fmtAtoms(r.total, r.precision))); if (r.refStr) amt.appendChild(el('div', 'sub', r.refStr));
      head.appendChild(amt); row.appendChild(head);
      row.appendChild(hideButton(r, false));
      list.appendChild(row);
    }
  }
}
// "Hide asset from list", or "Unhide" for an asset hidden now.
function hideButton(r, hide) {
  const b = el('button', 'ghost tiny', hide ? 'Hide asset from list' : 'Unhide');
  b.title = hide ? 'Hide this asset from the balance list and the asset pickers. It still counts toward your total and can be found by search.'
    : 'Show this asset in the balance list and the asset pickers again.';
  b.onclick = async (ev) => {
    ev.stopPropagation();
    try { OV.hidden = (await rpc('setHidden', { hex: r.key, on: hide })).hidden; SPLIT_OPEN.delete(r.key); renderOverview(); } catch (e) { toast(e.message); }
  };
  return b;
}
let HIDDEN_OPEN = false;
// The rows whose split is open in user mode, kept across renders.
const SPLIT_OPEN = new Set();

// ---- modals ----
function modal(title) {
  const m = el('div', 'modal'); const c = el('div', 'card');
  c.appendChild(el('h2', null, title));
  m.appendChild(c); document.body.appendChild(m);
  return { m, c };
}
function toast(text) {
  const n = el('div', 'status ok', text);
  n.style.cssText = 'position:fixed;bottom:12px;left:14px;right:14px;background:var(--card);border:1px solid var(--line);border-radius:8px;padding:10px;z-index:20';
  document.body.appendChild(n);
  setTimeout(() => n.remove(), 5000);
}

function moveDialog(r) {
  const { m, c } = modal('Move ' + r.ticker + ' to Lightning');
  c.appendChild(el('p', 'sub', 'Your wallet sends the amount on-chain to your own hosted node, then your device co-signs opening a Lightning channel. Non-custodial: only your device can spend these funds.'));
  const inp = el('input', 'mono'); inp.placeholder = 'Amount (' + r.ticker + ')'; c.appendChild(inp);
  c.appendChild(el('div', 'sub', 'Available on-chain: ' + fmtAtoms(r.onchain, r.precision) + ' ' + r.ticker));
  const st = el('div', 'status'); const row = el('div', 'row');
  const ok = el('button', 'primary', 'Move'); const no = el('button', 'ghost', 'Cancel');
  row.appendChild(ok); row.appendChild(no); c.appendChild(row); c.appendChild(st);
  no.onclick = () => m.remove();
  lnProgressTarget = st;
  ok.onclick = async () => {
    ok.disabled = no.disabled = true;
    // Once the deposit is SENT the move is persisted and self-healing (the
    // background worker finishes or resumes the channel open), so the dialog
    // must stop holding the user hostage: Cancel becomes a real exit.
    const watch = setInterval(() => {
      if (/deposit sent|waiting for (the deposit|it) to confirm|opening the lightning channel|funding broadcast/i.test(st.textContent)) {
        no.disabled = false; no.textContent = 'Continue in background';
        no.onclick = () => { clearInterval(watch); m.remove(); toast('Your ' + r.ticker + ' channel keeps opening in the background; the balance row shows ⚡ when it is ready.'); };
      }
    }, 1000);
    try {
      const atoms = parseAmount(inp.value, r.precision);
      st.textContent = 'Starting…';
      await rpc('lnMove', { kind: r.key, amount: atoms.toString() });
      clearInterval(watch);
      st.className = 'status ok'; st.textContent = 'Done. Your ' + r.ticker + ' Lightning channel is active.';
      no.textContent = 'Close'; no.disabled = false; no.onclick = () => m.remove();
      refreshOverview();
    } catch (e) {
      clearInterval(watch);
      st.className = 'status err'; st.textContent = 'Failed: ' + e.message;
      ok.disabled = no.disabled = false;
    }
  };
}
function closeDialog(r) {
  const { m, c } = modal('Move ' + r.ticker + ' back on-chain');
  c.appendChild(el('p', 'sub', 'This closes your ' + r.ticker + ' Lightning channel and returns the funds to your wallet on-chain. Your device co-signs the close, so only you can move these funds.'));
  const st = el('div', 'status'); const row = el('div', 'row');
  const ok = el('button', 'primary', 'Move to chain'); const no = el('button', 'ghost', 'Cancel');
  row.appendChild(ok); row.appendChild(no); c.appendChild(row); c.appendChild(st);
  no.onclick = () => m.remove();
  lnProgressTarget = st;
  ok.onclick = async () => {
    ok.disabled = no.disabled = true;
    try {
      const res = await rpc('lnClose', { kind: r.key });
      st.className = 'status ok';
      st.textContent = 'Close broadcast' + (res.closing_txid ? ' (' + res.closing_txid.slice(0, 16) + '…)' : '') + '. Funds return once it confirms.';
      no.textContent = 'Close'; no.disabled = false;
      refreshOverview();
    } catch (e) { st.className = 'status err'; st.textContent = 'Failed: ' + e.message; ok.disabled = no.disabled = false; }
  };
}

function parseAmount(str, d) {
  str = (str || '').trim();
  if (!/^\d+(\.\d+)?$/.test(str)) throw new Error('enter a valid amount');
  let [i, f = ''] = str.split('.');
  if (f.length > d) throw new Error('max ' + d + ' decimals for this asset');
  f = (f + '0'.repeat(d)).slice(0, d);
  return BigInt(i) * (10n ** BigInt(d)) + BigInt(f || '0');
}

// ---- LN progress events ----
let lnProgressTarget = null;
chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.scope === 'wallet-lifecycle') recoverWallet().catch(() => {});
  if (msg && msg.scope === 'ui-event') {
    if (msg.event === 'ln-progress' && lnProgressTarget && lnProgressTarget.isConnected) {
      lnProgressTarget.className = 'status'; lnProgressTarget.textContent = msg.text;
    }
    if (msg.event === 'locked') { resetChannels($('leafChannels')); dropComposer(); for (const x of document.querySelectorAll('.modal')) x.remove(); view('vUnlock'); }
    // A trade of this wallet the background moved on (src/bg-trades.js): its figure and its row.
    if (msg.event === 'trades-changed' && OV && msg.tag && msg.tag === OV.tag) {
      const captured = OV, epoch = overviewEpoch;
      rpc('overview', { withLn: false }).then((v) => { if (overviewMatches(OV, captured, v, overviewEpoch, epoch)) { OV = v; renderOverview(); } }).catch(() => {});
      if (composer && composerTag === msg.tag) followSoon();
    }
    // The leaf wallet's balance changed: the figures and the headline count it.
    if (msg.event === 'leaves-changed' && OV) refreshDisplayedOverview().then(() => { if (isDefault() && !$('tSend').classList.contains('hide')) updateDefaultAvail(); }).catch(() => {});
  }
  if (msg && msg.scope === 'leaf-event' && msg.event === 'leafArrived' && faucetWaiting && msg.data
    && String(msg.data.asset || '').toLowerCase() === faucetWaiting.asset) {
    $('faucetStatus').className = 'status ok'; $('faucetStatus').textContent = faucetWaiting.received;
    faucetWaiting = null;
  }
  // A payment into a channel, or the channels a payer can pay changed: the receive code shown is
  // made again (it names them, and a paid one is done with).
  if (msg && msg.scope === 'leaf-event' && ((msg.event === 'leafArrived' && msg.data && msg.data.kind === 'channel') || msg.event === 'channelsChanged') && receiveOpen()) {
    renderDefaultReceive(true).catch(() => {});
  }
  // What a payment waits for while it goes through a round of the wallet's own (the host's
  // `releasing`): default mode's Send says how long (sendWaitWords).
  if (msg && msg.scope === 'leaf-event' && msg.event === 'leafReleasing') lastReleasing = msg.data || null;
  // A leaf sync finished (on the schedule, or asked): show what it changed.
  if (msg && msg.scope === 'leaf-event' && (msg.event === 'leafSynced' || msg.event === 'leafCared' || msg.event === 'leafReleasing') && !$('leafCard').classList.contains('hide')) {
    renderLeaves().catch(() => {});
  }
});

// ---- send ----
async function fillSendSelectors() {
  if (!OV) return;
  const sel = $('sendAsset'); const prev = sel.value; sel.innerHTML = '';
  const add = (key, ticker) => { const o = el('option', null, ticker); o.value = key; sel.appendChild(o); };
  add('BTC', 'BTC');
  for (const r of OV.rows) if (r.key !== 'BTC') add(r.key, r.ticker);
  if (prev && [...sel.options].some((o) => o.value === prev)) sel.value = prev;
  sel.onchange = updateSendUi;
  try {
    const fa = await rpc('feeAssets');
    const fsel = $('feeAsset'); fsel.innerHTML = '';
    for (const a of fa.assets) { const o = el('option', null, a.ticker); o.value = a.hex; fsel.appendChild(o); }
  } catch {}
  const lsel = $('lnPayAsset'); lsel.innerHTML = '';
  for (const k of (OV.lnCapable || [])) {
    const row = OV.rows.find((r) => r.key === k);
    const o = el('option', null, k === 'BTC' ? 'BTC' : (row ? row.ticker : k.slice(0, 8)));
    o.value = k; lsel.appendChild(o);
  }
  updateSendUi();
}
function updateSendUi() {
  const to = $('sendTo').value.trim();
  const isLn = looksLikeBolt11(to);
  $('sendOnchain').classList.toggle('hide', isLn);
  $('sendLn').classList.toggle('hide', !isLn);
  if (isLn) {
    // The invoice names what it is paid in: select that node, or say why it cannot be paid.
    const inv = lnInvoiceKind(to), lsel = $('lnPayAsset');
    if (inv.error) { $('sendErr').className = 'status err'; $('sendErr').textContent = 'This is ' + inv.error + '.'; }
    else if ([...lsel.options].some((o) => o.value === inv.kind)) {
      lsel.value = inv.kind;
      $('sendErr').className = 'status'; $('sendErr').textContent = 'This invoice is paid in ' + lsel.selectedOptions[0].textContent + '.';
    } else {
      $('sendErr').className = 'status err';
      $('sendErr').textContent = 'This invoice is paid in an asset this wallet holds no Lightning balance in (' + inv.kind.slice(0, 8) + '…).';
    }
  }
  if (!isLn && OV) {
    const key = $('sendAsset').value;
    const row = OV.rows.find((r) => r.key === key);
    const isOamp = key.startsWith('oamp:');
    $('sendAvail').textContent = row ? ('Available: ' + fmtAtoms(row.onchain, row.precision) + ' ' + row.ticker + (isOamp ? ' (restricted; recipient is an AID)' : '')) : '';
    if (row && key !== 'BTC' && !isOamp) paintSendFigures(key, row, 'sendAvail', (n) => 'Available: ' + fmtAtoms(n, row.precision) + ' ' + row.ticker);
    $('sendFeeRow').classList.toggle('hide', key === 'BTC' || isOamp);
    $('btnSendMax').classList.toggle('hide', key === 'BTC' || isOamp);
  }
}
$('sendTo').addEventListener('input', updateSendUi);
// A refusal as the mode shows it: in user mode a coin its issuer froze is said plainly.
// Developer mode: Bark's unilateral exit of BTC on the Bitcoin ark, by hand. Each coin is priced
// alone and a coin not worth its exit says why; the fees are paid from the wallet's Bitcoin
// address, and each coin is claimed to it when its exit is done.
function exitPanel() {
  const box = el('div', 'ln-meta');
  const go = el('button', 'ghost tiny', 'Exit…');
  go.title = 'Take coins out of the Bitcoin ark to your Bitcoin address without the ark server, paying the Bitcoin fees from that address';
  const out = el('div', 'sub');
  go.onclick = async (ev) => {
    ev.stopPropagation(); go.disabled = true; out.textContent = 'Pricing each coin…';
    try {
      const e = await rpc('default.exitEstimate');
      out.textContent = '';
      for (const k of e.coins || []) out.appendChild(el('div', null, fmtAtoms(k.amount, 8) + ' BTC, ' + k.blocks_left + ' blocks to expiry, exit costs ' + (k.cost != null ? fmtAtoms(k.cost, 8) + ' BTC' : 'unknown') + (k.worth ? '' : ' — ' + (k.why_not || 'not worth its exit'))));
      if (!(e.coins || []).length) out.textContent = 'No coin in the ark to exit.';
      const w = e.worth;
      if (w) {
        out.appendChild(el('div', null, 'Together: ' + fmtAtoms(w.cost, 8) + ' BTC in fees (' + w.transactions + ' transactions), paid from ' + e.address + ', which holds ' + fmtAtoms(e.funding_confirmed, 8) + ' BTC confirmed.' + (w.fundable ? '' : ' That is not enough for the whole walk: receive more BTC there first.')));
        if (w.fundable) {
          const start = el('button', 'ghost tiny', 'Exit the coins worth it');
          start.onclick = async (e2) => {
            e2.stopPropagation(); start.disabled = true;
            try { const r = await rpc('default.exitStart', { vtxos: w.vtxos }); out.appendChild(el('div', null, 'Exit started for ' + r.started.length + ' coin(s): ' + fmtAtoms(r.amount, 8) + ' BTC to ' + e.address + ', about ' + fmtAtoms(r.cost, 8) + ' BTC in fees. It moves on by itself while the wallet runs.')); }
            catch (err) { out.appendChild(el('div', null, String((err && err.message) || err))); start.disabled = false; }
          };
          out.appendChild(start);
        }
      }
    } catch (err) { out.textContent = 'The exit could not be priced: ' + String((err && err.message) || err); }
    go.disabled = false;
  };
  box.appendChild(go); box.appendChild(out);
  return box;
}
const refusalShown = (e) => (OV && OV.mode === 'developer' ? e.message : plainRefusal(e).message);

// Send's figure for a Sequentia asset is what Max counts (engine.sendFigures): the coins in a block
// and the change of the wallet's own sends. Someone else's payment not in a block yet is said under
// it as arriving, in no figure that can be spent. `figure(available)` is the line's text.
let sendFiguresSeq = 0;
async function paintSendFigures(key, row, id, figure, less = 0n) {
  const n = ++sendFiguresSeq;
  try {
    const f = await rpc('sendFigures', { asset: key });
    if (n !== sendFiguresSeq) return;
    const box = $(id); box.textContent = figure(BigInt(f.available) - less);
    if (BigInt(f.arriving) > 0n) box.appendChild(el('div', 'sub', DEFAULT_WORDS.arrivingIn(fmtAtoms(f.arriving, row.precision), row.ticker)));
  } catch (e) { console.warn('[send] figures:', e && e.message); }
}
// Max of a Sequentia asset (engine.seqSendMax): of tSEQ with its fee in tSEQ, to an address in the
// clear, the kit's drain of the coins in a block and the change of the wallet's own sends (all of
// them in, no change), the amount being what the drain pays; otherwise what those coins hold less
// the fee, or, for an asset that is not the fee's, its balance. A send of that same Max is built as
// the drain.
let sendDrainFor = null;
const sendFeeHex = () => $('feeAsset').value || OV.policyHex;
$('btnSendMax').onclick = async () => {
  $('sendErr').className = 'status'; $('sendErr').textContent = '';
  const asset = $('sendAsset').value, addr = $('sendTo').value.trim();
  $('btnSendMax').disabled = true;
  try {
    const r = await rpc('sendMax', { asset, addr, feeAssetHex: $('feeAsset').value || undefined, feeRateS: $('feeRate').value.trim() || undefined });
    const amtS = r.amtS;
    $('sendAmt').value = amtS;
    sendDrainFor = r.drain ? { asset, addr, amtS, feeHex: sendFeeHex() } : null;
  } catch (e) { sendDrainFor = null; $('sendErr').className = 'status err'; $('sendErr').textContent = refusalShown(e); }
  finally { $('btnSendMax').disabled = false; }
};
$('btnReview').onclick = async () => {
  $('sendErr').className = 'status'; $('sendErr').textContent = '';
  try {
    $('btnReview').disabled = true;
    const asset = $('sendAsset').value;
    const addr = $('sendTo').value.trim(), amtS = $('sendAmt').value.trim();
    // Still the Max it was (same asset, address, amount and fee asset): sent as the kit's drain.
    const d = sendDrainFor, drain = !!d && d.asset === asset && d.addr === addr && d.amtS === amtS && d.feeHex === sendFeeHex();
    const prep = await rpc('prepareSend', {
      rows: [drain ? { addr, amtS, asset, drain } : { addr, amtS, asset }],
      feeAsset: $('feeAsset').value || undefined,
      feeRate: $('feeRate').value.trim() || undefined,
    });
    reviewModal(prep);
  } catch (e) { $('sendErr').className = 'status err'; $('sendErr').textContent = refusalShown(e); }
  finally { $('btnReview').disabled = false; }
};

function reviewModal(prep) {
  const { m, c } = modal('Confirm');
  const kv = [];
  const rv = prep.review;
  kv.push(['Network', rv.network]);
  if (rv.rows) for (const r of rv.rows) {
    const meta = OV.rows.find((x) => x.key === r.hex) || { ticker: r.hex === 'BTC' ? 'BTC' : r.hex.slice(0, 8), precision: 8 };
    kv.push(['→ ' + r.addr, fmtAtoms(r.atoms, meta.precision) + ' ' + meta.ticker]);
  }
  if (rv.recipientAid) {
    const fmtReviewAmt = (asset, val) => {
      const m = (rv.assetId && asset.toLowerCase() === rv.assetId.toLowerCase())
        ? { ticker: rv.ticker, precision: rv.precision }
        : (OV.rows.find((x) => x.key === 'oamp:' + asset || x.key === asset)
          || { ticker: asset === OV.policyHex ? 'tSEQ' : asset.slice(0, 8) + '…', precision: asset === OV.policyHex ? 8 : 0 });
      return fmtAtoms(val, m.precision || 0) + ' ' + m.ticker;
    };
    kv.push(['Recipient AID', rv.recipientAid]);
    kv.push(['Amount', fmtAtoms(rv.atoms, rv.precision) + ' ' + rv.ticker]);
    if (rv.convertFee) kv.push(['Fee (in-asset)', fmtAtoms(rv.convertFee, rv.precision) + ' ' + rv.ticker]);
    if (Array.isArray(rv.fees) && rv.fees.length) {
      kv.push(['Network fee', rv.fees.map((f) => fmtReviewAmt(f.asset, f.value)).join(', ')]);
    }
    if (Array.isArray(rv.netDeltas) && rv.netDeltas.length) {
      kv.push(['Net balance change', rv.netDeltas.map((d) => fmtReviewAmt(d.asset, d.delta)).join(', ')]);
    }
    kv.push(['Spending', rv.spending + ' enclave output(s)']);
  }
  if (rv.feeAssetHex && rv.feeAssetHex !== 'BTC') {
    const meta = OV.rows.find((x) => x.key === rv.feeAssetHex);
    kv.push(['Fee paid in', rv.feeAssetHex === OV.policyHex ? 'tSEQ' : (meta ? meta.ticker : rv.feeAssetHex.slice(0, 8) + '…')]);
  }
  if (rv.feeEst != null && rv.feeEst !== '') kv.push(['Network fee (est.)', sendReviewFee(rv, OV, fmtAmount)]);
  for (const [k, v] of kv) {
    const d = el('div', 'kv'); d.appendChild(el('span', 'k', k)); d.appendChild(el('span', 'v', v)); c.appendChild(d);
  }
  const st = el('div', 'status'); const row = el('div', 'row');
  const ok = el('button', 'primary', 'Confirm & sign'); const no = el('button', 'ghost', 'Cancel');
  row.appendChild(ok); row.appendChild(no); c.appendChild(row); c.appendChild(st);
  no.onclick = () => { rpc('dropSend', { id: prep.id, kind: prep.kind }).catch(() => {}); m.remove(); };
  ok.onclick = async () => {
    ok.disabled = no.disabled = true;
    st.textContent = 'Signing & broadcasting…';
    try {
      const res = await rpc('confirmSend', { id: prep.id, kind: prep.kind });
      m.remove();
      toast('Broadcast: ' + (res.txid || '').slice(0, 20) + '…');
      $('sendAmt').value = ''; $('sendTo').value = ''; sendDrainFor = null;
      refreshOverview();
    } catch (e) { st.className = 'status err'; st.textContent = wayOutWords(e) || ('Failed: ' + refusalShown(e)); ok.disabled = no.disabled = false; }
  };
}

$('btnLnPay').onclick = async () => {
  $('sendErr').className = 'status'; $('sendErr').textContent = 'Paying over Lightning…';
  lnProgressTarget = $('sendErr');
  try {
    $('btnLnPay').disabled = true;
    const r = await rpc('lnPay', { kind: $('lnPayAsset').value, bolt11: $('sendTo').value.trim() });
    $('sendErr').className = 'status ok';
    $('sendErr').textContent = 'Paid ✓' + (r.preimage ? ' · preimage ' + r.preimage.slice(0, 16) + '…' : '');
    $('sendTo').value = ''; updateSendUi(); refreshOverview();
  } catch (e) { $('sendErr').className = 'status err'; $('sendErr').textContent = 'Payment failed: ' + prettyErr(e); }
  finally { $('btnLnPay').disabled = false; }
};

// ---- receive ----
let recvConf = false, recvMode = 'onchain';
async function renderReceive() {
  renderName().catch(() => {});
  $('recvOnchain').classList.toggle('hide', recvMode !== 'onchain');
  $('recvLn').classList.toggle('hide', recvMode !== 'ln');
  $('btnRecvMode').textContent = recvMode === 'onchain' ? 'Lightning' : 'On-chain';
  if (recvMode === 'onchain') {
    try {
      const a = await rpc('receive', { confidential: recvConf });
      $('recvAddr').textContent = a.address;
      $('recvQr').src = a.qr;
      $('btnConfToggle').textContent = recvConf ? 'Standard' : 'Confidential';
      $('recvTip').textContent = recvConf
        ? 'Confidential (tsqb1…): amounts and assets are hidden on-chain. Opt-in, Sequentia only.'
        : 'Standard (tb1…), Bitcoin-compatible: this same address also receives bitcoin.';
    } catch (e) { $('recvStatus').className = 'status err'; $('recvStatus').textContent = e.message; }
  } else {
    const sel = $('lnRecvAsset'); sel.innerHTML = '';
    for (const k of (OV && OV.lnCapable) || []) {
      const row = OV.rows.find((r) => r.key === k);
      const o = el('option', null, k === 'BTC' ? 'BTC' : (row ? row.ticker : k.slice(0, 8)));
      o.value = k; sel.appendChild(o);
    }
  }
  paintOamp(!!(OV && OV.oampAid && OV.oampAssets && OV.oampAssets.length));
}
// The restricted-asset card (the wallet's account id and the deposit address for one asset): developer
// mode shows it, default mode keeps it behind Receive's More options.
function paintOamp(show) {
  $('recvOamp').classList.toggle('hide', !show);
  if (!show) return;
  {
    $('oampAid').textContent = OV.oampAid;
    const sel = $('oampRecvAsset');
    if (!sel.dataset.filled) {
      sel.innerHTML = '';
      const none = el('option', null, 'Choose a restricted asset…'); none.value = ''; sel.appendChild(none);
      for (const a of OV.oampAssets) { const o = el('option', null, a.ticker || a.id.slice(0, 8)); o.value = a.id; sel.appendChild(o); }
      sel.dataset.filled = '1';
      sel.onchange = async () => {
        if (!sel.value) return;
        try {
          const r = await rpc('oampReceive', { assetId: sel.value });
          $('oampRecvAddr').textContent = r.address || '—';
          $('oampRecvAddr').classList.remove('hide');
          if (r.qr) { $('oampRecvQr').src = r.qr; $('oampRecvQr').classList.remove('hide'); }
        } catch (e) { $('recvDStatus').className = 'status err'; $('recvDStatus').textContent = e.message; $('recvStatus').className = 'status err'; $('recvStatus').textContent = e.message; }
      };
    }
  }
}
$('btnRecvMode').onclick = () => { recvMode = recvMode === 'onchain' ? 'ln' : 'onchain'; renderReceive(); };
$('btnConfToggle').onclick = () => { recvConf = !recvConf; renderReceive(); };
$('btnCopyAddr').onclick = () => { navigator.clipboard.writeText($('recvAddr').textContent).then(() => toast('Address copied.')); };
$('btnNewAddr').onclick = async () => {
  const a = await rpc('receive', { confidential: recvConf, fresh: true });
  $('recvAddr').textContent = a.address; $('recvQr').src = a.qr;
};
$('btnLnInvoice').onclick = async () => {
  $('recvStatus').className = 'status'; $('recvStatus').textContent = 'Creating invoice…';
  lnProgressTarget = $('recvStatus');
  try {
    $('btnLnInvoice').disabled = true;
    const kind = $('lnRecvAsset').value;
    const row = OV.rows.find((r) => r.key === kind);
    const prec = kind === 'BTC' ? 8 : (row ? row.precision : 8);
    const atoms = parseAmount($('lnRecvAmt').value, prec);
    const inv = await rpc('lnInvoice', { kind, amount: atoms.toString() });
    $('lnInvoiceOut').textContent = inv.bolt11;
    $('lnInvoiceOut').classList.remove('hide');
    $('btnCopyInvoice').classList.remove('hide');
    $('recvStatus').className = 'status ok'; $('recvStatus').textContent = 'Invoice ready. Share it to get paid.';
  } catch (e) { $('recvStatus').className = 'status err'; $('recvStatus').textContent = e.message; }
  finally { $('btnLnInvoice').disabled = false; }
};
$('btnCopyInvoice').onclick = () => { navigator.clipboard.writeText($('lnInvoiceOut').textContent).then(() => toast('Invoice copied.')); };

// ---- history ----
let histTab = 'seq', HIST = null;
for (const b of document.querySelectorAll('[data-htab]')) b.onclick = () => {
  histTab = b.dataset.htab;
  for (const x of document.querySelectorAll('[data-htab]')) x.classList.toggle('on', x === b);
  renderHistList();
};
async function renderHistory() {
  $('histList').innerHTML = '';
  $('histList').appendChild(el('p', 'sub', 'Loading…'));
  try { HIST = await rpc('history'); } catch (e) { $('histList').textContent = e.message; return; }
  renderHistList();
}
function renderHistList() {
  const list = $('histList'); list.innerHTML = '';
  if (!HIST) return;
  if (histTab === 'oamp') {
    const items = HIST.oamp || [];
    if (!items.length) { list.appendChild(el('p', 'sub', 'No restricted-asset transfers yet.')); return; }
    for (const t of items) {
      const item = el('div', 'item');
      item.appendChild(el('span', 'badge b-out', 'transfer'));
      const mid = el('div', 'grow');
      mid.appendChild(el('div', null, '→ ' + (t.recipient_aid || '').slice(0, 18) + '…'));
      mid.appendChild(el('div', 'sub', new Date(t.time).toLocaleString()));
      item.appendChild(mid);
      item.appendChild(el('span', 'amt neg', '-' + fmtAtoms(t.atoms, t.precision) + ' ' + t.ticker));
      list.appendChild(item);
    }
    return;
  }
  const items = (histTab === 'seq' ? HIST.seq : HIST.btc) || [];
  if (!items.length) { list.appendChild(el('p', 'sub', 'No transactions yet.')); return; }
  const base = histTab === 'seq' ? OV.explorerTx : OV.explorerT4Tx;
  const dev = OV.mode === 'developer', kids = HIST.children || {}, sped = new Set(Object.values(kids));
  for (const t of items) {
    // Default mode shows one row a payment: a speed-up is part of the payment it sped up.
    if (!dev && kids[t.txid]) continue;
    const item = el('div', 'item');
    if (t.instant) {
      // A payment made or received in seconds, or to an address: no transaction of its own to link.
      item.appendChild(el('span', 'badge ' + (t.type === 'incoming' ? 'b-in' : 'b-out'), t.type));
      const mid = el('div', 'grow');
      mid.appendChild(el('div', null, t.text));
      mid.appendChild(el('div', 'sub', t.sub || new Date(t.at).toLocaleString()));
      item.appendChild(mid);
      const x = (t.display || [])[0];
      if (x) item.appendChild(el('span', 'amt ' + (!t.moved ? '' : BigInt(x.atoms) < 0n ? 'neg' : 'pos'), fmtAtoms(x.atoms, x.precision) + ' ' + x.ticker));
      list.appendChild(item);
      continue;
    }
    const bcls = t.type === 'incoming' ? 'b-in' : (t.type === 'outgoing' || t.type === 'burn') ? 'b-out' : 'b-iss';
    item.appendChild(el('span', 'badge ' + bcls, t.type));
    const mid = el('div', 'grow');
    const a = el('a', null, t.txid.slice(0, 18) + '…'); a.href = base + t.txid; a.target = '_blank'; a.rel = 'noopener';
    const d1 = el('div'); d1.appendChild(a); mid.appendChild(d1);
    if (t.dropped) {
      // A send of the wallet's the network no longer has (src/own-sends.js): said, never offered a speed-up.
      mid.appendChild(el('div', 'sub', DROPPED_WORDS[t.dropped] || DROPPED_WORDS.gone));
      item.appendChild(mid);
      list.appendChild(item);
      continue;
    }
    mid.appendChild(el('div', 'sub', t.height ? (t.timestamp ? new Date(t.timestamp * 1000).toLocaleString() : 'block ' + t.height) : 'unconfirmed'));
    if (!t.height && !dev && sped.has(t.txid)) mid.appendChild(el('div', 'sub', SPEED_WORDS.spedUp));
    if (!t.height && dev && kids[t.txid]) mid.appendChild(el('div', 'sub', 'Speeds up ' + kids[t.txid].slice(0, 8) + '…'));
    // A pool step's transaction (or a payment one stands on): nothing here can change it.
    if (!t.height && t.stakeStep) mid.appendChild(el('div', 'sub', STAKE_WORDS.rowStakeStep));
    if (!t.height && dev && !kids[t.txid] && !t.stakeStep) {
      // Developer mode: a child that pays for this one and itself (child pays for parent).
      const b = el('button', 'ghost', 'Speed up'); b.style.cssText = 'padding:3px 8px;font-size:11px;margin-top:4px';
      const chain = histTab === 'seq' ? 'seq' : 'btc';
      b.onclick = async () => {
        b.disabled = true; b.textContent = 'Speeding up…';
        try { const r = await rpc('speedUp', { chain, txid: t.txid }); b.textContent = 'Sped up by ' + String(r.child).slice(0, 8) + '…'; }
        catch (e) { b.textContent = 'Speed up failed'; b.title = e.message; b.disabled = false; }
      };
      mid.appendChild(b);
    }
    item.appendChild(mid);
    const nz = (t.display || []).filter((x) => BigInt(x.atoms) !== 0n);
    const top = nz.reduce((best, x) => {
      const abs = (v) => (v < 0n ? -v : v);
      return best && abs(BigInt(best.atoms)) >= abs(BigInt(x.atoms)) ? best : x;
    }, null);
    if (top) {
      const v = BigInt(top.atoms);
      item.appendChild(el('span', 'amt ' + (v < 0n ? 'neg' : 'pos'), fmtAtoms(top.atoms, top.precision) + ' ' + top.ticker));
    }
    list.appendChild(item);
  }
}

// ---- settings ----
async function renderSettings() {
  try {
    const { sites } = await rpc('sites');
    const box = $('siteList'); box.innerHTML = '';
    const entries = Object.entries(sites);
    if (!entries.length) { box.appendChild(el('p', 'sub', 'No sites connected.')); }
    for (const [origin, info] of entries) {
      const row = el('div', 'row'); row.style.marginTop = '6px';
      const o = el('div', 'grow mono', origin); o.style.fontSize = '12px';
      row.appendChild(o);
      const b = el('button', 'ghost tiny', 'Disconnect');
      b.onclick = async () => { await rpc('revokeSite', { origin }); renderSettings(); };
      row.appendChild(b);
      box.appendChild(row);
    }
    const s = await rpc('getSettings');
    $('setAutolock').value = s.autoLockMin || 30;
    await renderLeaves();
  } catch (e) { $('settingsStatus').className = 'status err'; $('settingsStatus').textContent = e.message; }
}

// ---- the mode, and leaves (developer mode) ----
// Every figure and refusal here is the leaf wallet library's, shown in its words. Renders
// overlap (a tab opened, the mode changed, a leaf event): only the latest one draws, so a
// developer-mode answer that arrives after a change to user mode never shows the card again.
let leavesAsked = 0;
async function renderLeaves() {
  const asked = ++leavesAsked;
  const st = await rpc('leaves.state');
  if (asked !== leavesAsked) return;
  $('setMode').value = st.mode;
  $('leafCard').classList.toggle('hide', st.mode !== 'developer');
  renderChannels($('leafChannels'), st, { rpc, refresh: renderLeaves });
  if (st.mode !== 'developer') return;
  $('leafJoin').classList.toggle('hide', st.joined);
  $('leafJoined').classList.toggle('hide', !st.joined);
  $('leafStatus').className = st.error ? 'status err' : 'status';
  $('leafStatus').textContent = st.error || '';
  if (!st.joined) return;
  $('leafOperator').textContent = st.operator || '';
  $('leafServerShown').textContent = 'Server ' + (st.server || '') + ' · node ' + (st.nodeUrl || '');
  $('leafNodePasswordState').textContent = st.hasNodePassword ? 'saved' : 'not set';
  $('btnLeafNodePasswordClear').classList.toggle('hide', !st.hasNodePassword);
  const box = $('leafBalances'); box.innerHTML = '';
  const arca = (st.balance && st.balance.arca) || {};
  const ids = Object.keys(arca);
  if (!ids.length) box.appendChild(el('p', 'sub', 'No leaves held. BTC is never a leaf: a tree on the Sequentia network holds no BTC.'));
  for (const id of ids) {
    const row = el('div', 'kv leaf-row'); row.dataset.asset = id;
    let total = 0n; const parts = [];
    for (const [state, v] of Object.entries(arca[id])) { total += BigInt(v); parts.push(state + ' ' + v); }
    row.appendChild(el('span', 'k mono', id.slice(0, 12) + '…'));
    row.appendChild(el('span', 'v', total.toString() + ' atoms (' + parts.join(', ') + ')'));
    box.appendChild(row);
  }
  renderCare(st);
  renderBond(st);
  renderSupply(st);
  renderCoins(st);
  const rel = st.status && st.status.releasing;
  $('leafReleasing').classList.toggle('hide', !rel);
  $('leafReleasing').textContent = developerReleasingLine(rel, short);
  const sc = st.schedule || {};
  const last = st.status && st.status.lastSync;
  $('leafSchedule').textContent = (sc.next_sync_at ? 'Next sync the schedule asks for: ' + new Date(sc.next_sync_at * 1000).toISOString() : 'Nothing held off the chain, nothing awaited.')
    + (last ? ' · Last sync ' + new Date(last.at).toISOString() + ' (' + last.by + ')' : '');
}
// Developer mode's view of what the wallet does by itself: the last `care` and the plans.
const short = (x) => (x ? String(x).slice(0, 12) + '…' : '');
const isoOf = (secs) => (typeof secs === 'number' ? new Date(secs * 1000).toISOString().replace('T', ' ').replace(/\.\d+Z$/, ' UTC') : '?');
function renderCare(st) {
  const lc = st.status && st.status.lastCare;
  const box = $('leafCareLast'); box.innerHTML = '';
  if (!lc) box.textContent = 'Not run yet since the wallet opened.';
  else if (lc.error) { box.className = 'status err'; box.textContent = 'Last run ' + new Date(lc.at).toISOString() + ': ' + lc.error.message; }
  else {
    box.className = 'sub';
    const s = lc.summary || {};
    box.dataset.taken = String(s.taken || 0); box.dataset.planned = String(s.planned || 0); box.dataset.cancelled = String(s.cancelled || 0);
    box.appendChild(el('div', null, 'Last run ' + new Date(lc.at).toISOString() + ': ' + (s.taken || 0) + ' claim(s) taken up'
      + (s.held ? ', ' + s.held + ' held for a later run' : '') + ' · ' + (s.planned || 0) + ' plan(s) signed'
      + (s.unplanned ? ', ' + s.unplanned + ' refused by the operator' : '') + ' · ' + (s.cancelled || 0) + ' cancelled (their leaf moved) · '
      + (s.refreshing || 0) + ' leaf(s) sent to a round, to be planned · ' + (s.later || 0) + ' not yet near their refresh'));
    const v = lc.value || {};
    for (const p of v.planned || []) if (p && p.error) box.appendChild(el('div', 'status err', short(p.coin) + ': ' + p.error));
    for (const r of v.refreshing || []) if (r && r.error) box.appendChild(el('div', 'status err', short(r.coin) + ': ' + r.error));
    for (const c of (Array.isArray(v.claims) ? v.claims : [])) if (c && (c.refused || c.error)) box.appendChild(el('div', 'status err', 'claim ' + c.claim + ': ' + (c.refused || c.error)));
    if (v.claims && !Array.isArray(v.claims) && v.claims.error) box.appendChild(el('div', 'status err', 'claims: ' + v.claims.error));
  }
  const list = $('leafPlans'); list.innerHTML = '';
  const plans = st.plans || [];
  if (!plans.length) list.appendChild(el('div', 'sub', 'No refresh plans.'));
  for (const p of plans) {
    const row = el('div', 'kv leaf-plan'); row.dataset.plan = p.plan_id; row.dataset.state = p.state;
    const mid = el('div', 'grow');
    mid.appendChild(el('div', 'mono', 'Plan ' + short(p.plan_id) + ' · ' + p.state + ' · leaf ' + short(p.coin) + ' · ' + p.value + ' of ' + short(p.asset)));
    mid.appendChild(el('div', 'sub', 'covers it until ' + isoOf(p.covered_until) + ' at the earliest; sync by ' + isoOf(p.sync_by)
      + '; steps: ' + (p.steps || []).map((x) => x.state || 'waiting').join(', ')));
    row.appendChild(mid);
    if (p.state === 'open') {
      const acts = el('div', 'bal-acts');
      const c = el('button', 'ghost tiny', 'Cancel'); c.onclick = () => leafAct('Cancelling the plan…', () => rpc('leaves.planCancel', { plan: p.plan_id }));
      const current = ((p.steps || []).filter((x) => x.leaf_id).map((x) => x.leaf_id).pop()) || p.coin;
      const r = el('button', 'ghost tiny', 'Release'); r.onclick = () => leafAct('Releasing the leaf into the next round…', () => rpc('leaves.release', { leaf: current }));
      acts.appendChild(c); acts.appendChild(r); row.appendChild(acts);
    }
    list.appendChild(row);
  }
}
async function leafAct(what, fn) {
  $('leafStatus').className = 'status'; $('leafStatus').textContent = what;
  try { const v = await fn(); $('leafStatus').textContent = ''; await renderLeaves(); return v; }
  catch (e) { $('leafStatus').className = 'status err'; $('leafStatus').textContent = e.message; await renderLeaves().catch(() => {}); return null; }
}
// Developer mode's view of the operator's bond: its asset, value and state, and the watch.
const kvRow = (k, v) => { const d = el('div', 'kv'); d.appendChild(el('span', 'k', k)); d.appendChild(el('span', 'v', v == null ? '' : String(v))); return d; };
function renderBond(st) {
  const card = $('leafBond');
  const box = $('leafBondShown'); box.innerHTML = '';
  const b = st.status && st.status.bond;
  card.dataset.state = (b && b.state) || '';
  if (!b) box.appendChild(el('div', 'sub', 'Not read yet since the wallet opened.'));
  else if (b.error) box.appendChild(el('div', 'status err', b.error.message));
  else {
    box.appendChild(kvRow('State', b.state));
    if (b.asset) box.appendChild(kvRow('Bond', b.value + ' of ' + short(b.asset)));
    if (b.coin) box.appendChild(kvRow('Coin', b.coin));
    if (b.withdrawable_at != null) box.appendChild(kvRow('Withdrawable', isoOf(b.withdrawable_at)));
    box.appendChild(kvRow('Required by this wallet', b.required ? 'yes: seen bonded' : 'no: never seen bonded'));
    box.appendChild(kvRow('Covers what this wallet holds out of round', b.covers === true ? 'yes' : (b.covers || 'no')));
    if (b.why) box.appendChild(el('div', 'sub', b.why));
  }
  const w = st.status && st.status.lastWatch;
  const wl = $('leafWatchShown'); wl.innerHTML = ''; wl.className = 'sub';
  if (w && w.error) { wl.className = 'status err'; wl.textContent = 'Last watch ' + new Date(w.at).toISOString() + ': ' + w.error.message; }
  else if (w) {
    const v = w.value || {}; const ev = v.evidence || {};
    card.dataset.slashed = String((v.slashed || []).length);
    wl.textContent = 'Last watch ' + new Date(w.at).toISOString() + ': ' + (ev.lines ?? 0) + ' evidence line(s), ' + (ev.salts ?? 0) + ' salt(s), ' + (v.slashed || []).length + ' slash(es) sent';
  }
}
$('btnLeafWatchBond').onclick = () => leafAct('Watching the bond…', () => rpc('leaves.watchBond'));

// Developer mode: each asset the operator serves issuer-operated, with its supply report,
// every mint and burn the operator lists read again on the wallet's own node.
const SUPPLY = {};
function renderSupply(st) {
  const assets = st.issuerAssets || [];
  $('leafSupply').classList.toggle('hide', !assets.length);
  const box = $('leafSupplyRows'); box.innerHTML = '';
  for (const a of assets) {
    const row = el('div', 'leaf-supply'); row.dataset.asset = a;
    row.appendChild(el('div', 'mono', short(a)));
    const r = SUPPLY[a];
    if (r && r.error) row.appendChild(el('div', 'status err', r.error));
    else if (r) {
      row.dataset.checked = String(!!r.checked_on_the_node);
      for (const k of ['minted', 'burned', 'in_batches']) if (r[k] != null && typeof r[k] !== 'object') row.appendChild(kvRow(k.replace('_', ' '), r[k]));
      row.appendChild(kvRow('Checked on this node', r.checked_on_the_node ? 'yes: every listed mint and burn agrees' : 'no'));
      row.appendChild(el('div', 'sub', (r.mints || []).length + ' mint(s), ' + (r.burns || []).length + ' burn(s) listed'));
    }
    const b = el('button', 'ghost tiny', 'Supply'); b.dataset.action = 'supply';
    b.onclick = async () => {
      const v = await leafAct('Asking for the supply…', () => rpc('leaves.supply', { asset: a }));
      SUPPLY[a] = v ? v.supply : { error: $('leafStatus').textContent || 'refused' };
      renderSupply(st);
    };
    row.appendChild(b);
    box.appendChild(row);
  }
}

// Developer mode's leaves, each with its state and dates, a planned one marked: a planned
// leaf is paid out of round only once released into the next round.
const HELD = new Set(['live', 'pending', 'offered', 'sending', 'given', 'forfeited', 'exiting']);
function renderCoins(st) {
  const box = $('leafCoins'); box.innerHTML = '';
  const planned = plannedCoins(st.plans);
  const held = (st.coins || []).filter((c) => HELD.has(c.state));
  if (!held.length) box.appendChild(el('div', 'sub', 'No leaf held.'));
  for (const c of held) {
    const d = el('div', 'kv leaf-coin'); d.dataset.leaf = c.leaf_id; d.dataset.state = c.state; d.dataset.asset = c.asset;
    const mid = el('div', 'grow');
    mid.appendChild(el('div', 'mono', short(c.leaf_id) + ' · ' + (c.standing || c.state) + ' · ' + c.kind + ' · ' + c.value + ' of ' + short(c.asset)));
    if (c.exit_by != null) mid.appendChild(el('div', 'sub', 'refresh from ' + isoOf(c.refresh_from) + ' · exit by ' + isoOf(c.exit_by)));
    const plan = planned.get(c.leaf_id);
    if (plan) { d.dataset.planned = plan.plan_id; mid.appendChild(el('div', 'sub', 'Planned: plan ' + short(plan.plan_id) + ', ' + plan.state + '; paid out of round only once released into the next round')); }
    const batch = batchLine(c.batch_profile);
    if (batch) { d.dataset.batchProfile = c.batch_profile; mid.appendChild(el('div', 'sub', 'Batch: ' + batch)); }
    // A supervised asset's leaf: where it lands, and whether its issuer has frozen it.
    if (c.landing) { d.dataset.landing = c.landing; mid.appendChild(el('div', 'sub', 'Lands at ' + c.landing + " (this wallet's landing key: a supervised asset's leaf leaves the tree only there)")); }
    if (c.frozen) {
      const fz = !!(c.frozen.frozen || c.frozen.paused);
      d.dataset.frozen = String(fz);
      mid.appendChild(el('div', 'sub', 'Frozen: ' + (fz ? (c.frozen.paused ? 'yes: the issuer paused the asset' : 'yes: the issuer froze this landing') : 'no')));
      if (fz) mid.appendChild(el('div', 'sub frozen-line', frozenSentence(c.value, short(c.asset))));
      if (c.frozen.note) mid.appendChild(el('div', 'sub', c.frozen.note));
    }
    // The exit drill: the leaf taken home from its record and the chain alone, its run quoted
    // first (what it broadcasts, each fee, and the claim's), then broadcast on those fees only.
    if (c.state !== 'exiting') {
      const b = el('button', 'ghost tiny', 'Exit drill'); b.dataset.action = 'exit';
      b.onclick = () => exitQuote(c.leaf_id);
      d.appendChild(b);
    }
    const q = QUOTES.get(c.leaf_id);
    if (q) d.appendChild(exitQuoteBox(c.leaf_id, q));
    const run = DRILLS.get(c.leaf_id);
    if (run) d.appendChild(el('div', 'sub leaf-drill', run));
    box.appendChild(d);
  }
}
const DRILLS = new Map();
const QUOTES = new Map();
async function exitQuote(leaf) {
  const v = await leafAct('Quoting the exit…', async () => { const r = await rpc('leaves.exitQuote', { leaf }); QUOTES.set(leaf, r.quote || {}); return r; });
  if (!v) QUOTES.delete(leaf);
}
function exitQuoteBox(leaf, q) {
  const fee = (fs) => (fs || []).map((f) => f.amount + ' of ' + short(f.asset)).join(' + ') || 'none';
  const box = el('div', 'status leaf-exit-quote'); box.id = 'leafExitQuote';
  box.appendChild(el('div', null, (q.steps || []).length ? 'This run broadcasts, before anything is signed for the chain:' : 'This run broadcasts nothing before the claim.'));
  (q.steps || []).forEach((st, i) => box.appendChild(el('div', 'sub', `transaction ${i + 1}: ${st.vsize} vB, fee ${fee(st.fee)}, paid from ${st.paid_by}`)));
  const cl = q.claim || {};
  box.appendChild(el('div', 'sub', cl.error ? 'the claim: ' + cl.error : `the claim, once the leaf is in a block and its exit delay of ${q.exit_delay_seconds} s has run: fee about ${fee(cl.fee)}`));
  const ok = el('button', 'primary tiny', 'Broadcast on these fees'); ok.id = 'btnLeafExitConfirm';
  const no = el('button', 'ghost tiny', 'Cancel'); no.onclick = () => { QUOTES.delete(leaf); renderLeaves(); };
  ok.onclick = async () => {
    ok.disabled = no.disabled = true;
    QUOTES.delete(leaf);
    const r = await leafAct('Broadcasting…', async () => {
      const v = await rpc('leaves.exit', { leaf, shown: q.unroll || {}, feeAsset: q.fee_asset || null });
      const x = v.result || {};
      DRILLS.set(leaf, `Exit drill: ${x.state || ''}${(x.broadcast || []).map((b) => ' · broadcast ' + b.txid).join('')}${x.next ? ' · next: ' + x.next : ''}${x.error ? ' · ' + x.error : ''}`);
      return v;
    });
    if (!r) DRILLS.set(leaf, 'Exit drill: refused: ' + $('leafStatus').textContent);
  };
  const r = el('div', 'row'); r.appendChild(ok); r.appendChild(no); box.appendChild(r);
  return box;
}
$('btnLeafCare').onclick = () => leafAct('Running…', () => rpc('leaves.care'));

$('setMode').onchange = async () => {
  const captured = OV, epoch = overviewEpoch;
  try { await rpc('setMode', { mode: $('setMode').value }); await renderLeaves(); if (OV) { const value = await rpc('overview', { withLn: false }); if (overviewMatches(OV, captured, value, overviewEpoch, epoch)) { OV = value; renderOverview(); } } }
  catch (e) { $('settingsStatus').className = 'status err'; $('settingsStatus').textContent = e.message; }
};
$('btnLeafJoin').onclick = async () => {
  const v = (id) => $(id).value.trim();
  const cfg = { server: v('leafServer'), node_url: v('leafNodeUrl') };
  if (v('leafNodeUser')) cfg.node_user = v('leafNodeUser');
  if ($('leafNodePassword').value) cfg.node_password = $('leafNodePassword').value;
  if (v('leafDelay')) cfg.exit_delay_units = v('leafDelay');
  if (v('leafMinDelay')) cfg.min_exit_delay_units = v('leafMinDelay');
  $('btnLeafJoin').disabled = true;
  $('leafStatus').className = 'status'; $('leafStatus').textContent = 'Joining…';
  try { await rpc('leaves.join', cfg); $('leafNodePassword').value = ''; await renderLeaves(); }
  catch (e) { $('leafStatus').className = 'status err'; $('leafStatus').textContent = e.message; }
  finally { $('btnLeafJoin').disabled = false; }
};
$('btnLeafNodePasswordSave').onclick = async () => {
  const pw = $('leafNodePasswordEdit').value;
  if (!pw) { $('leafStatus').className = 'status err'; $('leafStatus').textContent = 'Enter a node password, or clear the saved password.'; return; }
  $('btnLeafNodePasswordSave').disabled = true;
  $('btnLeafNodePasswordClear').disabled = true;
  $('leafStatus').className = 'status'; $('leafStatus').textContent = 'Saving…';
  try { await rpc('leaves.setNodePassword', { password: pw }); $('leafNodePasswordEdit').value = ''; $('leafStatus').textContent = ''; await renderLeaves(); }
  catch (e) { await renderLeaves().catch(() => {}); $('leafStatus').className = 'status err'; $('leafStatus').textContent = e.message; }
  finally { $('btnLeafNodePasswordSave').disabled = false; $('btnLeafNodePasswordClear').disabled = false; }
};
$('btnLeafNodePasswordClear').onclick = async () => {
  $('btnLeafNodePasswordSave').disabled = true;
  $('btnLeafNodePasswordClear').disabled = true;
  $('leafStatus').className = 'status'; $('leafStatus').textContent = 'Clearing…';
  try { await rpc('leaves.setNodePassword', { password: '' }); $('leafNodePasswordEdit').value = ''; $('leafStatus').textContent = ''; await renderLeaves(); }
  catch (e) { await renderLeaves().catch(() => {}); $('leafStatus').className = 'status err'; $('leafStatus').textContent = e.message; }
  finally { $('btnLeafNodePasswordSave').disabled = false; $('btnLeafNodePasswordClear').disabled = false; }
};
$('btnLeafSync').onclick = async () => {
  $('btnLeafSync').disabled = true;
  $('leafStatus').className = 'status'; $('leafStatus').textContent = 'Syncing…';
  try { await rpc('leaves.sync'); $('leafStatus').textContent = ''; await renderLeaves(); }
  catch (e) { $('leafStatus').className = 'status err'; $('leafStatus').textContent = e.message; }
  finally { $('btnLeafSync').disabled = false; }
};
$('btnSaveSettings').onclick = async () => {
  const v = parseInt($('setAutolock').value, 10);
  if (!(v > 0)) { $('settingsStatus').className = 'status err'; $('settingsStatus').textContent = 'Enter a positive number of minutes.'; return; }
  await rpc('setSettings', { autoLockMin: v });
  $('settingsStatus').className = 'status ok'; $('settingsStatus').textContent = 'Saved.';
};
$('btnReveal').onclick = async () => {
  try {
    const { mnemonic } = await rpc('revealMnemonic', { password: $('revealPw').value });
    $('revealOut').textContent = mnemonic;
    $('revealOut').classList.remove('hide');
    $('revealPw').value = '';
  } catch (e) { $('settingsStatus').className = 'status err'; $('settingsStatus').textContent = e.message; }
};

boot().catch((e) => { view('vBoot'); $('vBoot').textContent = 'Failed to start: ' + e.message; });


// ---- the stakes of this wallet's key ----------------------------------------
// Every stake of the key, whichever wallet bonded it and under either lock, with
// Take back once its lock has passed and Return to wallet once its wait is over:
// the steps' names are Ambra's and the web wallet's (vendor/stake-words.js). Each
// step is reviewed here first; the service worker builds and signs it only once
// the review is confirmed, and broadcasts it only if it moves what was shown.
const tseq = (atoms) => fmtAtoms(atoms, 8) + ' tSEQ';
const SW = STAKE_WORDS;
// The day counts as the web wallet gives them: 60-second blocks, 144 Bitcoin blocks a day.
const BLOCK_SECONDS = 60;
function stakeWhen(s, tip) {
  switch (s.state) {
    case 'pending': return 'Staking, waiting for its first confirmation.';
    case 'bonded':
      if (s.timeLock) {
        if (!s.maturesAtTime) return 'Staked, with ' + s.lock + '.';
        const left = Math.max(0, s.maturesAtTime - (s.tipTime || 0));
        return SW.lockedUntilDate(formatDate(s.maturesAtTime * 1000), Math.ceil(left / 86400));
      } else {
        const left = Math.max(0, Number(s.maturesAt) - Number(tip || 0) - 1);
        return SW.lockedUntilBlock(Number(s.maturesAt).toLocaleString('en-US'), left.toLocaleString('en-US'), Math.ceil(left * BLOCK_SECONDS / 86400));
      }
    // A stake set to be taken back says it with its reminder instead (renderStakes).
    case 'unbondable': return s.withdraw ? '' : SW.unlocked;
    case 'unbonding':
      if (s.claimableAt == null) return SW.takingBackSent;
      {
        const left = s.spendAnchor != null ? Math.max(0, Number(s.claimableAt) - Number(s.spendAnchor)) : null;
        return SW.takingBack(Number(s.claimableAt).toLocaleString('en-US'), left != null ? left.toLocaleString('en-US') : null, left != null ? Math.ceil(left / 144) : null);
      }
    case 'claimable': return SW.ready;
    case 'claiming': return SW.returning;
    case 'left': return SW.spentElsewhere;
    case 'unknown': return 'Not found on the chain.';
    default: return 'Could not read where it stands; try again in a moment.';
  }
}
async function renderStakes() {
  const box = $('stakeList');
  let r;
  try { r = await rpc('stakes'); }
  catch (e) { box.textContent = 'Could not read your stakes: ' + e.message; return; }
  box.innerHTML = '';
  STAKES_R = r; paintStakeStatus();
  // The pools' shares count this key's stakes as just read (idle-stake.js shareWith).
  if (STAKE && STAKE.supported) drawPools();
  if (!r.supported) { box.textContent = 'This build cannot take a stake back; update the extension.'; return; }
  if (!r.stakes.length) { box.textContent = 'No stakes.'; return; }
  // Take back and Return to wallet wait for this session's first read of today's fees, as every
  // staking step does; the pool card says so, with Try again.
  const ready = !!(r.rates && r.rates.read);
  for (const s of r.stakes) {
    const row = el('div', 'item stake-row'); row.dataset.txid = s.txid; row.dataset.state = s.state;
    const mid = el('div', 'grow');
    mid.appendChild(el('div', null, tseq(s.held !== '0' ? s.held : s.atoms)));
    const set = s.withdraw && (s.state === 'bonded' || s.state === 'unbondable');
    const when = stakeWhen(s, r.tip);
    if (when) mid.appendChild(el('div', 'sub', when));
    // A stake set to be taken back says so, and offers the step and Keep staked.
    if (set) mid.appendChild(el('div', 'sub', s.state === 'unbondable' ? IDLE_WORDS.reminderDue : IDLE_WORDS.reminderSet));
    row.appendChild(mid);
    if (s.state === 'unbondable') {
      const b = el('button', 'ghost tiny', set ? IDLE_WORDS.takeBackNowButton : SW.takeBack); b.dataset.unbond = s.txid;
      b.disabled = !ready; b.onclick = () => stakeReview('unbond', s); row.appendChild(b);
    } else if (s.state === 'claimable') {
      const b = el('button', 'ghost tiny', SW.returnToWallet); b.dataset.claim = s.txid;
      b.disabled = !ready; b.onclick = () => stakeReview('claim', s); row.appendChild(b);
    }
    if (set) {
      const k = el('button', 'ghost tiny', IDLE_WORDS.keepStaked); k.dataset.keep = s.txid;
      k.onclick = async () => {
        try { await rpc('stakeSetFlag', { txids: [s.txid], withdraw: false }); renderStakes(); }
        catch (e) { $('stakeListMsg').className = 'status err'; $('stakeListMsg').textContent = e.message; }
      };
      row.appendChild(k);
    }
    box.appendChild(row);
  }
}

// A review's card: its rows, its own status line, and Confirm and Cancel. `host`
// ({ m, c, back }) shows it in that card (the idle-stake question's) instead of a
// modal of its own, its errors there, and Cancel going `back`.
function reviewCard(title, body, kv, host, ids = {}) {
  let m, c;
  if (host) { ({ m, c } = host); c.className = 'card'; c.innerHTML = ''; c.appendChild(el('h2', null, title)); }
  else ({ m, c } = modal(title));
  c.classList.add('stake-review');   // its sentences wrap between words (ui.css)
  if (ids.note) { const n = el('p', 'status err', ids.note); n.id = 'stakeReviewChanged'; c.appendChild(n); }
  if (body) c.appendChild(el('p', 'sub', body));
  for (const [k, v] of kv) { const d = el('div', 'kv'); d.appendChild(el('span', 'k', k)); d.appendChild(el('span', 'v', v)); c.appendChild(d); }
  const st = el('div', 'status'); st.id = ids.status || '';
  const row = el('div', 'row');
  const ok = el('button', 'primary', 'Confirm & sign'); if (ids.ok) ok.id = ids.ok;
  const no = el('button', 'ghost', host ? 'Back' : 'Cancel'); if (ids.no) no.id = ids.no;
  row.appendChild(ok); row.appendChild(no); c.appendChild(row); c.appendChild(st);
  const close = () => { if (host && host.back) host.back(); else m.remove(); };
  return { m, c, ok, no, st, close };
}

// The network a staking step is on, as the web wallet names it.
const NETWORK_ROW = ['Network', 'Sequentia testnet'];

// What a failed staking step says. Every answer of the worker is already plain words (the shared
// module's, the network's refusal in plain words, or src/stake-texts.js); a review is spent once
// its Confirm was pressed, so it is never offered again: Back or Cancel closes it.
function stakeFailure(msg) {
  // The shared words as they are: a refusal's sentence (R4's "The network did not take this …")
  // included.
  const notTaken = SW.notTaken('join', '\u0000').split('this join')[0];
  const shared = STEP_TEXTS.includes(msg) || msg.startsWith(SW.joinShort('\u0000').split('\u0000')[0]) || msg.startsWith(notTaken);
  return { text: REVIEW_ENDED.includes(msg) || shared ? msg : 'Failed: ' + msg };
}

// Take back (`unbond`) and Return to wallet (`claim`): one stake per review, planned without
// signing; Confirm signs it as shown or opens it again with today's figures (`note`).
// `remember`: the idle-stake question's answer this step carries out, kept by the worker once
// the step is sent (so a popup closed at that moment loses nothing).
async function stakeReview(kind, s, signed, host, remember = null, note = null) {
  $('stakeListMsg').className = 'status'; $('stakeListMsg').textContent = '';
  let rv;
  try { rv = await rpc(kind === 'unbond' ? 'stakeUnbondReview' : 'stakeClaimReview', { txid: s.txid }); }
  catch (e) {
    if (host) throw e;
    $('stakeListMsg').className = 'status err'; $('stakeListMsg').textContent = e.message; return false;
  }
  const card = kind === 'unbond'
    ? reviewCard(SW.takeBackTitle(tseq(rv.stake)), null,
        [NETWORK_ROW, [SW.rowAmount, tseq(rv.stake)], [SW.rowFee, SW.atMost(tseq(rv.fee))], ['Then', SW.takeBackThen]], host,
        { ok: 'btnStakeConfirm', note })
    : reviewCard(SW.returnTitle(tseq(rv.out)), null,
        [NETWORK_ROW, [SW.rowBack, SW.atLeast(tseq(rv.out))], [SW.rowFee, SW.atMost(tseq(rv.fee))], ['Then', SW.returnThen]], host,
        { ok: 'btnStakeConfirm', note });
  const { m, ok, no, st, close } = card;
  return await new Promise((resolve) => {
    no.onclick = () => { rpc('stakeStepDrop', { id: rv.id }).catch(() => {}); close(); resolve(false); };
    ok.onclick = async () => {
      ok.disabled = no.disabled = true; st.className = 'status'; st.textContent = 'Signing & broadcasting…';
      try {
        const res = await rpc('stakeStepConfirm', { id: rv.id, remember, shown: { kind, txid: rv.txid, fee: rv.fee } });
        if (signed) await signed();
        m.remove();
        toast((kind === 'unbond' ? SW.takeBackSent : SW.returnSent) + ' ' + String(res.txid).slice(0, 20) + '…');
        resolve(true);
        renderStakes(); refreshOverview();
      } catch (e) {
        if (e.message === STEP_CHANGED) {   // nothing sent: the review again, with today's figures
          if (!host) m.remove();
          try { resolve(await stakeReview(kind, s, signed, host, remember, STEP_CHANGED)); } catch (e2) { resolve(false); }
          return;
        }
        st.className = 'status err';
        st.textContent = /bad-unbond-premature/.test(e.message) ? SW.returnNotYet : stakeFailure(e.message).text;
        no.disabled = false; no.onclick = () => { close(); resolve(false); renderStakes(); };
      }
    };
  });
}

// ---- staking pools (delegation only) ----------------------------------------
// Delegating lends the weight this wallet's staking key already carries. The
// coins never move, the pool can never spend them, and only this wallet can end
// the delegation, so Leave is never gated on the pool board being reachable.
// Joining, moving and leaving are each reviewed here, with their fee, before
// anything is sent, and none is planned before this session has read today's fees.
let STAKE = null;          // last stakingOverview snapshot
let STAKE_SEL = null;      // the pool row the user picked

// The pool card's own sentence, the web wallet's.
$('poolCardIntro').textContent = STAKE_WORDS.poolCard;

// What a pool's share is worked out from: every stake of this key still counting, and the pool it
// is in now (its stake is counted there already): idle-stake.js shareWith and rankPools.
function poolShareArgs() {
  return { stake: BigInt((STAKES_R && STAKES_R.counting) || '0'), from: STAKE && STAKE.delegation ? STAKE.delegation.signer : null };
}
// The review row for a pool that would hold a third or more of all stake with this stake in it.
function poolSizeRow(signer) {
  const board = STAKE && STAKE.board;
  const p = board && board.pools.find((x) => x.signer === signer);
  if (!p) return null;
  const share = shareWith(board, p, poolShareArgs());
  return share.overThird ? [SW.rowPoolSize, SW.poolLarge(share.pct)] : null;
}
// Whether this session has read today's fees; until then no staking step is planned.
const ratesReady = () => !!(STAKE && STAKE.rates && STAKE.rates.read);

async function renderStake() {
  $('stakeMsg').textContent = '';
  try { STAKE = await rpc('stakingOverview'); }
  catch (e) { $('stakeStatus').textContent = 'Could not read staking status: ' + e.message; return; }

  const unsupported = $('stakeUnsupported');
  if (!STAKE.supported) {
    // Never offer joining a pool that this build could not leave.
    unsupported.textContent = SW.notInThisBuild;
    unsupported.classList.remove('hide');
    $('stakePools').innerHTML = '';
    $('stakeStatus').textContent = '';
    $('btnDelegate').disabled = true;
    $('btnLeavePool').classList.add('hide');
    return;
  }
  unsupported.classList.add('hide');
  paintStakeStatus();

  const warn = $('stakeWarnings');
  warn.innerHTML = '';
  for (const w of (STAKE.warnings || [])) {
    const box = el('div', 'status', '⚠ ' + w);
    box.style.marginBottom = '6px';
    warn.appendChild(box);
  }
  drawPools();
}

// The pool list, in the question's order (idle-stake.js rankPools): pools that stay under a third
// of all stake with this stake in them first, those producing their share first, the smallest
// first; a pool at a third or more is listed last and says so. Drawn again once the stakes are read.
function drawPools() {
  const list = $('stakePools');
  list.innerHTML = '';
  const board = STAKE && STAKE.board;
  const d = STAKE && STAKE.delegation;
  if (!board) {
    list.appendChild(el('div', 'sub', 'The pool list cannot be read right now'
      + (STAKE && STAKE.boardError ? ` (${STAKE.boardError})` : '') + '. Leaving a pool does not need it.'));
    return;
  }
  const ranked = rankPools(board, poolShareArgs()).filter((r) => r.pool.declared !== false);
  if (!ranked.length) {
    list.appendChild(el('div', 'sub', 'No pool has declared itself yet. A staker becomes a pool by committing to what it pays its members, and appears here when it does.'));
    return;
  }
  const total = Number(board.network_weight) || 0;
  for (const { pool: p, share: size } of ranked) {
    const row = el('div', 'card');
    row.style.cssText = 'cursor:pointer;padding:8px 10px;margin-bottom:6px';
    if (STAKE_SEL === p.signer || (d && d.signer === p.signer)) row.style.outline = '1px solid var(--gold,#f5b301)';
    // The pool in the web wallet's and Ambra's words: its name, its weight, its share,
    // its members and the board's verdict, then what it pays.
    row.appendChild(el('div', null, poolName(p.signer)));
    const share = total ? (Number(p.weight) / total * 100).toFixed(1) + '%' : '—';
    row.appendChild(el('div', 'sub', SW.poolLine(fmtAtoms(p.weight, 8) + ' tSEQ', SW.share(share), SW.members(Number(p.delegators) || 0), poolVerdict(p))));
    row.appendChild(el('div', 'sub', poolPayout(p)));
    if (size.overThird) {
      const w = el('div', 'sub', (d && d.signer === p.signer) ? SW.poolLargeNow(size.pct) : SW.poolLarge(size.pct));
      w.style.color = '#f5b301'; w.dataset.large = p.signer;
      row.appendChild(w);
    }
    for (const q of (p.policy_pending || [])) {
      const when = new Date(Date.now() + q.blocks_away * (board.block_seconds || 60) * 1000);
      const w = el('div', 'sub', '⚠ ' + SW.policyChange(poolPayout({ policy_in_force: q }), formatDate(when), Number(q.blocks_away).toLocaleString('en-US')));
      w.style.color = '#f5b301';
      row.appendChild(w);
    }
    if (p.eligible === false) {
      const w = el('div', 'sub', 'below the network minimum stake, so it cannot produce yet');
      w.style.color = '#e88';
      row.appendChild(w);
    }
    row.onclick = () => { STAKE_SEL = p.signer; $('stakeSigner').value = p.signer; drawPools(); };
    list.appendChild(row);
  }
}

// The pool card: the rule's R4 row the worker read from the chain, the mempool and the notes
// (stakingOverview `staking.row`; never from what this popup sent), its words as stake-words.js
// writes them and its buttons in the table's order. Pool steps are offered only in the rows that
// allow them (`poolStepAllowed`); Take back and Return to wallet in every row. What the worker
// gives to say once (a join whose coins another payment used, a join an earlier version kept)
// stays on the card for this popup's life, each sentence once, and goes when its ending is undone
// (`withdrawn`, in any row). The sentence a send's answer added is shown until a later block.
let STAKES_R = null;       // last 'stakes' answer
const STAKE_NOTICES = [];  // said once, kept for this popup's life, for the wallet they belong to
let NOTICES_FOR = null;
const REJOIN_WORDS = { 6: 'joinLate', 7: 'joinPaid', 8: 'joinPayHeld', 9: 'joinUnseen' };
function poolStepAllowed(step) {
  const r = ((STAKE && STAKE.staking) || {}).row;
  if (step === 'join') return [6, 7, 8, 9, 10].includes(r);
  if (step === 'move' || step === 'leave') return r === 3 || r === 4;
  return true;
}
// Withdraw the taken once-sentences of these join families (the worker's `withdrawn`: an ending
// undone); one said for several stays while any of them still ended so.
function withdrawTakenNotices(txids) {
  for (let i = STAKE_NOTICES.length - 1; i >= 0; i--) {
    const n = STAKE_NOTICES[i];
    if (n.kind !== 'used') continue;
    n.txids = (n.txids || []).filter((t) => !txids.includes(t));
    if (!n.txids.length) STAKE_NOTICES.splice(i, 1);
  }
}
// The way out (the rule's R6): all of the wallet's tSEQ to its own address in the clear, through
// the mode's own Send review: under a join's confidential-coins sentence, and as the quiet third
// choice wherever a join can be made again. While an earlier step of this wallet is held, that send
// may itself be refused as a conflict: said then in R5's words (wayOutWords). `say` shows a refusal
// where the button was.
let wayOutAt = 0;
const WAY_OUT_MS = 10 * 60_000;
async function sendAllHome(say) {
  try {
    const r = await rpc('sendAllHome', {});
    wayOutAt = Date.now();
    if (r.mode === 'user') defaultReview(r.plan); else reviewModal(r.prep);
  } catch (e) { say(refusalShown(e)); }
}
// A send's refusal: R5's sentence when it is the way out, opened in the last ten minutes, refused
// because the network holds an earlier step of this wallet that uses its coins; else null.
function wayOutWords(e) {
  if (!wayOutAt || Date.now() - wayOutAt > WAY_OUT_MS) return null;
  return answerClass(new Error(explorerWords((e && e.message) || e))).kind === 'conflict' ? SW.earlierHeld : null;
}
function sendAllHomeButton(say) {
  const b = el('button', 'ghost tiny', SW.sendAllToSelf); b.id = 'btnSendAllHome';
  b.onclick = async () => { b.disabled = true; try { await sendAllHome(say); } finally { b.disabled = false; } };
  return b;
}
function showStakeError(msg, e) {
  msg.className = 'status err'; msg.textContent = stakeFailure(e.message).text;
  // tSEQ held in confidential coins, or two waiting joins that share no coin: the way out under the sentence.
  if (e.message === SW.joinCoinsConfidential || e.message === SW.joinFamiliesApart) {
    const d = el('div'); d.style.marginTop = '6px';
    d.appendChild(sendAllHomeButton((t) => { msg.textContent = t; }));
    msg.appendChild(d);
  }
}
function paintStakeStatus() {
  if (!STAKE || !STAKE.supported) return;
  const S = STAKE.staking || { state: 'unknown', row: 1 };
  const row = S.row || 1;
  if (NOTICES_FOR !== STAKE.stakerKey) { STAKE_NOTICES.length = 0; NOTICES_FOR = STAKE.stakerKey; }
  // Each sentence once, with the join families it was said for.
  for (const n of (S.notices || [])) {
    const had = STAKE_NOTICES.find((x) => x.kind === n.kind);
    if (had) { if (n.txid && !had.txids.includes(n.txid)) had.txids.push(n.txid); }
    else STAKE_NOTICES.push({ kind: n.kind, txids: n.txid ? [n.txid] : [] });
  }
  S.notices = [];
  if (Array.isArray(S.withdrawn) && S.withdrawn.length) withdrawTakenNotices(S.withdrawn);
  S.withdrawn = [];
  const lines = [];
  for (const n of STAKE_NOTICES) {
    if (n.kind === 'earlier' && row === 1) continue;
    lines.push(n.kind === 'used' ? SW.joinUsed : SW.noticeEarlier);
  }
  // The sentence the node's answer to a send added, until a reading at a later block.
  if (S.answer) lines.push('⚠ ' + S.answer);
  // A reading whose own notes this browser would not save: the row stands, and is saved at the next reading.
  if (S.unsaved) lines.push(SW.notSaved);
  const next = $('stakeNext'); next.innerHTML = '';
  const say = (t) => { $('stakeMsg').className = 'status err'; $('stakeMsg').textContent = t; };
  const button = (label, id, run, quiet) => {
    const b = el('button', quiet ? 'ghost tiny' : 'ghost', label); b.id = id; b.dataset.poolStep = '1';
    b.onclick = async () => {
      $('stakeMsg').className = 'status'; $('stakeMsg').textContent = '';
      b.disabled = true;
      try { await run(); } catch (e) { showStakeError($('stakeMsg'), e); } finally { b.disabled = false; paintStakeStatus(); }
    };
    next.appendChild(b); return b;
  };
  const go = $('btnDelegate'), leave = $('btnLeavePool');
  let goLabel = null, leaveLabel = null;
  let status;
  if (row === 1) {
    status = SW.couldNotRead;
    // The balance keeps the last reading for ten minutes at most; said with the time it was read at.
    if (STAKE.kept && STAKE.kept.at) lines.push(SW.keptReading(new Date(STAKE.kept.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })));
    button(SW.reload, 'stakeReload', () => renderStake()).dataset.poolStep = '';
  } else if (row === 2) {
    status = SW.stepHeld(S.waiting && S.waiting.kind, poolName((S.waiting && S.waiting.signer) || ''));
  } else if (row === 3) {
    status = SW.stepUnseen(S.waiting.kind) + ' ' + SW.stepAgain;
    if (S.record) lines.unshift(`${poolName(S.record.signer)}: ${SW.joinKeeps(tseq(S.record.atoms))}.`);
    if (S.waiting.kind === 'leave') { button(SW.leaveAgain, 'stakeLeaveAgain', () => reviewSpend(null)); goLabel = SW.moveButton; }
    else { button(SW.moveAgain, 'stakeMoveAgain', () => reviewSpend(S.waiting.signer)); leaveLabel = SW.leaveButton; }
  } else if (row === 4) {
    status = SW.inPoolRow(poolName(S.record.signer));
    lines.unshift(`${SW.joinKeeps(tseq(S.record.atoms))}.`);
    goLabel = SW.moveButton; leaveLabel = SW.leaveButton;
  } else if (row === 5) {
    status = SW.joinHeld(poolName((S.waiting && S.waiting.signer) || ''));
  } else if (REJOIN_WORDS[row]) {
    status = SW[REJOIN_WORDS[row]];
    const pool = S.family && S.family.signer;
    if (pool) lines.unshift(poolName(pool));
    // Join again (to the family's pool, or the one picked when its pool is not known); another pool,
    // picked from the list; and, quietly, the way out.
    button(SW.joinAgain, 'stakeJoinAgain', async () => {
      const target = pool || ($('stakeSigner').value || '').trim().toLowerCase() || STAKE_SEL;
      if (!/^0[23][0-9a-f]{64}$/.test(String(target || ''))) throw new Error(BAD_POOL_KEY);
      await reviewJoin(target);
    });
    button(SW.chooseAnother, 'stakeChooseAnother', async () => {
      CHOOSING_ANOTHER = true; paintStakeStatus(); $('stakeSigner').focus();
    });
    next.appendChild(sendAllHomeButton(say));
    if (CHOOSING_ANOTHER) goLabel = SW.joinButton;
  } else {
    status = SW.notInPool;
    goLabel = SW.joinButton;
  }
  if (!REJOIN_WORDS[row]) CHOOSING_ANOTHER = false;
  $('stakeStatus').textContent = status;
  const w = $('stakeWaiting');
  w.textContent = lines.join(' ');
  w.classList.toggle('hide', !lines.length);
  next.classList.toggle('hide', !next.children.length);
  // Today's fees not read yet in this session (or the read failed): every step waits, said with Try again.
  const gate = $('stakeRates');
  gate.innerHTML = '';
  const ready = ratesReady();
  if (!ready) {
    gate.appendChild(el('span', null, STAKE.rates && STAKE.rates.failed ? SW.ratesFailed : SW.ratesReading));
    const again = el('button', 'ghost tiny', SW.tryAgain); again.id = 'stakeRatesAgain';
    again.onclick = () => { again.disabled = true; renderStake(); renderStakes(); };
    gate.appendChild(again);
  }
  gate.classList.toggle('hide', ready);
  for (const b of next.querySelectorAll('button[data-pool-step="1"]')) b.disabled = !ready;
  go.classList.toggle('hide', !goLabel);
  if (goLabel) go.textContent = goLabel;
  go.disabled = !ready || !poolStepAllowed(goLabel === SW.moveButton ? 'move' : 'join');
  leave.classList.toggle('hide', !leaveLabel);
  if (leaveLabel) leave.textContent = leaveLabel;
  leave.disabled = !ready || !poolStepAllowed('leave');
}
let CHOOSING_ANOTHER = false;   // rows 6 to 9: "Choose another pool" pressed, the list's Join shown

// A join's review, planned without signing: what it pays or uses, what it replaces, what is kept
// with the pool, its fees; signed and sent only on Confirm, as shown, or opened again with today's
// figures. Answers true once it is sent.
async function reviewJoin(signer, host, say, note = null) {
  const rv = await rpc('stakeJoinReview', { signer });
  // Which coin funds the record is not the person's concern: the pool, what is kept with it and the fees.
  const kv = [
    NETWORK_ROW,
    [SW.rowPool, poolName(rv.signer)],
    poolSizeRow(rv.signer),
    [SW.rowKept, SW.joinKeeps(tseq(rv.recordAtoms))],
    rv.fromKey ? [SW.rowFee, tseq(rv.createFee)]
               : [SW.rowFees, (rv.paymentFee != null ? tseq(rv.paymentFee) + ' + ' : '') + tseq(rv.createFee)],
    [SW.rowStake, SW.rowStakeValue],
  ].filter(Boolean);
  const { m, ok, no, st, close } = reviewCard(SW.joinTitle(poolName(rv.signer)), SW.joinBody, kv, host,
    { ok: 'btnJoinConfirm', no: 'btnJoinBack', status: 'joinStatus', note });
  return await new Promise((resolve) => {
    no.onclick = () => { rpc('stakeRecordDrop', { id: rv.id }).catch(() => {}); close(); resolve(false); };
    ok.onclick = async () => {
      ok.disabled = no.disabled = true; st.className = 'status'; st.textContent = 'Signing & broadcasting…';
      try {
        const r = await rpc('stakeRecordConfirm', { id: rv.id, shown: { kind: 'join', signer: rv.signer, kept: rv.kept, fee: rv.fee, coin: rv.coin } });
        m.remove();
        toast(SW.joiningToast + ' ' + String(r.txid).slice(0, 16) + '…');
        $('stakeSigner').value = ''; STAKE_SEL = null;
        resolve(true);
        if (!$('tStake').classList.contains('hide')) { renderStakes(); renderStake(); }
        refreshOverview();
      } catch (e) {
        if (e.message === STEP_CHANGED) {   // nothing sent: the review again, with today's figures
          if (!host) m.remove();
          try { resolve(await reviewJoin(signer, host, say, STEP_CHANGED)); } catch (e2) { resolve(false); }
          return;
        }
        const why = stakeFailure(e.message);
        st.className = 'status err'; st.textContent = why.text;
        // The review was spent either way: Back or Cancel closes it, and the pool card shows
        // where the wallet stands now, read again.
        no.disabled = false;
        no.onclick = () => { close(); resolve(false); renderStake(); };
      }
    };
  });
}

// A move's or a leave's review, planned without signing: its fee (a leave's at most), what stays
// with the pool or comes back; signed and sent only on Confirm, as shown, or opened again.
async function reviewSpend(rotateTo, note = null) {
  const rv = await rpc('stakeSpendReview', { rotateTo });
  const { m, ok, no, st } = rv.kind === 'move'
    ? reviewCard(SW.moveTitle(poolName(rv.signer)), SW.moveBody,
        [NETWORK_ROW, [SW.rowPool, poolName(rv.signer)], poolSizeRow(rv.signer), [SW.rowFee, tseq(rv.fee) + ' (from what is kept with the pool)'],
         [SW.rowKept, tseq(rv.keeps)], [SW.rowStake, SW.rowStakeValue]].filter(Boolean), null, { ok: 'btnSpendConfirm', note })
    : reviewCard(SW.leaveTitle, SW.leaveBody,
        [NETWORK_ROW, [SW.rowPool, poolName(rv.from)], [SW.rowBack, SW.leaveBack(SW.atLeast(tseq(rv.back)))], [SW.rowFee, SW.atMost(tseq(rv.fee))],
         [SW.rowStake, SW.rowStakeStays],
         ...(rv.waiting && rv.waiting.length ? [[SW.rowWaiting, SW.leaveWaiting(poolName(rv.waiting[0]))]]
           : rv.waitingUnchecked ? [[SW.rowWaiting, SW.leaveWaitingUnchecked]] : [])], null, { ok: 'btnSpendConfirm', note });
  no.onclick = () => { rpc('stakeRecordDrop', { id: rv.id }).catch(() => {}); m.remove(); };
  ok.onclick = async () => {
    ok.disabled = no.disabled = true; st.className = 'status'; st.textContent = 'Signing & broadcasting…';
    try {
      const r = await rpc('stakeRecordConfirm', { id: rv.id, shown: { kind: rv.kind, signer: rv.signer, record: rv.record, fee: rv.fee } });
      m.remove();
      toast((rv.kind === 'move' ? SW.moving : SW.leaving) + ' ' + String(r.txid).slice(0, 16) + '…');
      $('stakeSigner').value = ''; STAKE_SEL = null;
      await renderStake();
    } catch (e) {
      if (e.message === STEP_CHANGED) {
        // Opened again on a fresh reading; when that reading no longer allows the step, the card says why.
        m.remove();
        reviewSpend(rotateTo, STEP_CHANGED).catch((e2) => {
          $('stakeMsg').className = 'status err';
          $('stakeMsg').textContent = e2.message === STAKE_WORDS.couldNotRead ? SW.couldNotRead : e2.message === STEP_WAITS ? SW.stepGone : stakeFailure(e2.message).text;
          renderStake();
        });
        return;
      }
      st.className = 'status err'; st.textContent = stakeFailure(e.message).text; no.disabled = false;
    }
  };
}

$('btnDelegate').onclick = async () => {
  const msg = $('stakeMsg');
  msg.className = 'status'; msg.textContent = '';
  const target = ($('stakeSigner').value || '').trim().toLowerCase() || STAKE_SEL;
  if (!target) { msg.textContent = 'Pick a pool, or paste its signer key.'; return; }
  $('btnDelegate').disabled = true;
  try {
    if (STAKE && STAKE.delegation) await reviewSpend(target);
    else await reviewJoin(target);
  } catch (e) {
    showStakeError(msg, e);
  }
  finally { paintStakeStatus(); }
};

$('btnLeavePool').onclick = async () => {
  const msg = $('stakeMsg');
  msg.className = 'status'; msg.textContent = '';
  $('btnLeavePool').disabled = true;
  try { await reviewSpend(null); }
  catch (e) { msg.className = 'status err'; msg.textContent = stakeFailure(e.message).text; }
  finally { paintStakeStatus(); }
};

// ---- an idle stake: asked once per stake --------------------------------------
// A stake of this key earns only while a pool makes blocks with its weight: this
// wallet makes none. When a stake counts and no pool has it, the service worker
// answers the question to ask (its reading is fresh and complete, never a failed
// one), and the owner's answer is carried out through that step's own review,
// here in the question, and kept only once it is carried out.
let askingIdle = false;
async function askIfIdle() {
  if (askingIdle || document.querySelector('.modal')) return;
  askingIdle = true;
  try {
    // Opened at unlock as well as on the Stake tab: read the staking status (and with it today's
    // fees) first, so the question's steps wait only while the read is under way or failed.
    if (!ratesReady()) { try { STAKE = await rpc('stakingOverview'); } catch {} }
    const q = await rpc('stakeIdleQuestion').catch(() => null);
    if (q && !document.querySelector('.modal')) showIdleQuestion(q);
    else await offerWithdrawStep();
  } finally { askingIdle = false; }
}

// A stake its owner chose to take back is never signed by itself. Once its lock
// has passed, and again once it can return to the wallet, that step's own review
// is shown, at most once each time the popup is opened; the stake's line offers
// the same step and Keep staked. The service worker drops a reminder silently once
// the stake is in a pool again.
const remindedThisOpening = new Set();
async function offerWithdrawStep() {
  if (document.querySelector('.modal')) return;
  const due = await rpc('stakeWithdrawDue').catch(() => []);
  const next = (due || []).find((d) => !remindedThisOpening.has(d.txid + ':' + d.step));
  // A due step's notice waits for this session's first read of today's fees: its button opens
  // the step's review, which is planned only from them.
  if (!next || document.querySelector('.modal') || !ratesReady()) return;
  remindedThisOpening.add(next.txid + ':' + next.step);
  showStepNotice(next);
}

// A due step is a notice first: it builds and signs nothing. Its button builds the step and opens
// its review; the other keeps the stake staked (a take-back) or waits (a return).
function showStepNotice(d) {
  const W = IDLE_WORDS, unbond = d.step === 'unbond', amount = tseq(d.atoms);
  const m = el('div', 'modal'); m.id = 'stakeStepNotice';
  const c = el('div', 'card');
  c.appendChild(el('h2', null, unbond ? W.dueTitle : W.returnDueTitle));
  c.appendChild(el('p', 'sub', unbond ? W.dueBody(amount) : W.returnDueBody(amount)));
  const act = el('div', 'row');
  const go = el('button', 'primary', unbond ? W.takeBackNowButton : SW.returnToWallet); go.id = 'stepNoticeGo';
  const no = el('button', 'ghost', unbond ? W.keepStaked : W.notNow); no.id = 'stepNoticeNo';
  act.appendChild(go); act.appendChild(no); c.appendChild(act);
  const status = el('div', 'status err'); c.appendChild(status);
  m.appendChild(c); document.body.appendChild(m);
  no.onclick = async () => {
    if (unbond) { try { await rpc('stakeSetFlag', { txids: [d.txid], withdraw: false }); } catch {} }
    m.remove();
    if (!$('tStake').classList.contains('hide')) renderStakes();
  };
  go.onclick = async () => {
    go.disabled = no.disabled = true;
    m.remove();
    tab('stake');
    stakeReview(unbond ? 'unbond' : 'claim', { txid: d.txid });
  };
}

function showIdleQuestion(q) {
  const W = IDLE_WORDS;
  const txids = q.idle.map((x) => x.txid);
  const m = el('div', 'modal'); m.id = 'idleStakeQ';
  const c = el('div', 'card');
  m.appendChild(c); document.body.appendChild(m);
  const answer = (a) => rpc('stakeIdleAnswer', { txids, answer: a });
  const answerFor = (ids, a, withdraw = []) => rpc('stakeIdleAnswer', { txids: ids, answer: a, withdraw });
  let pick = q.pools[0] ? q.pools[0].signer : null;
  const host = { m, c, back: () => ask() };

  // A column: the explanation and the pools scroll in the body; Join, Take back and Not now sit in
  // a footer that does not scroll, so they are always in view, in the popup and in a full tab.
  function ask(err) {
    c.innerHTML = ''; c.className = 'card idle-q';
    const body = el('div', 'idle-body'), foot = el('div', 'idle-foot');
    c.appendChild(body); c.appendChild(foot);
    body.appendChild(el('h2', null, W.title));
    body.appendChild(el('p', 'sub', q.idle.length > 1 ? W.whyMany(q.idle.length, tseq(q.total)) : W.why(tseq(q.total))));
    body.appendChild(el('p', 'sub', W.ask)).style.marginTop = '6px';

    // Join: pools producing their share first, then the smallest; the first chosen.
    body.appendChild(el('h3', 'idle-head', W.joinHead));
    body.appendChild(el('p', 'sub', W.joinNote));
    const total0 = Number(q.networkWeight) || 0;
    if (!q.pools.length) body.appendChild(el('p', 'sub', q.noPool === 'none-fits' ? W.noPoolFits : W.noPoolProducing)).style.marginTop = '6px';
    for (const p of q.pools) {
      const row = el('label', 'idle-pool');
      const r = document.createElement('input'); r.type = 'radio'; r.name = 'idlePool'; r.value = p.signer; r.checked = p.signer === pick;
      r.onchange = () => { pick = p.signer; };
      const share = total0 ? (Number(p.weight) / total0 * 100).toFixed(1) + '%' : '—';
      const txt = el('div', 'grow');
      txt.appendChild(el('div', null, W.poolLine(poolName(p.signer), share, p.verdict)));
      txt.appendChild(el('div', 'sub', poolPayout(p)));
      row.appendChild(r); row.appendChild(txt); body.appendChild(row);
    }
    const join = el('button', 'primary', W.joinButton); join.id = 'idleDelegate'; join.disabled = !q.pools.length;

    // Take back: one stake, named when there are several (the others stay as they are,
    // unanswered). Its review at once where the lock has passed, else a reminder for when it does.
    body.appendChild(el('h3', 'idle-head', W.takeBackHead));
    const t = q.target;
    if (q.idle.length > 1) body.appendChild(el('p', 'sub', W.takeBackWhich(tseq(t.atoms))));
    body.appendChild(el('p', 'sub', t.unlocked ? W.takeBackNow : W.takeBackLater(formatDate(t.at))));
    const wd = el('button', null, t.unlocked ? W.takeBackButton : W.takeBackLaterButton); wd.id = 'idleWithdraw';
    const later = el('button', 'ghost', W.notNow); later.id = 'idleLater';
    const act = el('div', 'row idle-actions');
    act.appendChild(join); act.appendChild(wd); act.appendChild(later); foot.appendChild(act);
    const status = el('div', 'status err'); status.id = 'idleStatus'; foot.appendChild(status);
    const say = (t, bad) => { status.className = bad ? 'status err' : 'status'; status.textContent = t || ''; };
    if (err) say(err, true);
    // Join, and a take-back that is due now, wait for this session's first read of today's fees.
    const noRates = !ratesReady();
    const busy = (on) => { join.disabled = on || !q.pools.length || noRates; wd.disabled = on || (t.unlocked && noRates); later.disabled = on; };
    if (noRates) { busy(false); if (!err) say(STAKE && STAKE.rates && STAKE.rates.failed ? SW.ratesFailed : SW.ratesReading, true); }

    later.onclick = async () => {
      try { await answer('later'); m.remove(); } catch (e) { say('Failed: ' + e.message, true); }
    };
    join.onclick = async () => {
      if (!pick) return;
      busy(true); say(W.checking);
      // Read again now: another page or device may have joined meanwhile.
      let now;
      try { now = await rpc('stakeDelegationNow'); } catch { say(W.readFailed, true); busy(false); return; }
      if (now.state === 'unknown') { say(W.readFailed, true); busy(false); return; }
      if (now.state === 'waiting') { say(STEP_WAITS, true); join.disabled = true; later.disabled = false; return; }
      if (now.delegated) {
        say(W.alreadyInPool, true); await answer('in-pool').catch(() => {});
        join.disabled = true; wd.disabled = true; later.disabled = false; return;
      }
      try {
        if (await reviewJoin(pick, host)) await answer('join').catch(() => {});
      } catch (e) { ask(stakeFailure(e.message).text); }
    };
    wd.onclick = async () => {
      busy(true); say('');
      if (t.unlocked) {
        // Its review; only once it is signed is the answer kept for this stake, and
        // the reminder set that shows its return's review when due.
        try {
          // The answer, and the reminder that offers the return when due, are kept by the
          // worker as it sends the step: a popup closed at that moment loses neither.
          await stakeReview('unbond', { txid: t.txid }, null, host, { txids: [t.txid], answer: 'take-back', withdraw: [t.txid] });
        } catch (e) { ask(stakeFailure(e.message).text); }
      } else {
        try {
          await answerFor([t.txid], 'take-back-later', [t.txid]);
          m.remove(); toast(W.set);
          if (!$('tStake').classList.contains('hide')) renderStakes();
        } catch (e) { say('Failed: ' + e.message, true); busy(false); }
      }
    };
  }

  ask();
}


// --- staking rewards, and converting them ----------------------------------
// The engine lives in the background (it needs the wallet and the kit's wasm);
// this only shows what it decided. "Nothing happened" and "nothing should have
// happened" look identical otherwise, and the second is far the more common.
let REWARDS = null;

// The background knows the registry, so it names the assets; the popup only
// has to remember what it was told.
const AC_TICKERS = new Map();
function acTicker(target) {
  if (!target || target === 'BTC') return 'BTC';
  return AC_TICKERS.get(target) || (target.slice(0, 8) + '…');
}

async function renderRewards() {
  const list = $('rewardList');
  if (!list) return;
  $('acMsg').textContent = '';
  try { REWARDS = await rpc('rewardsOverview'); }
  catch (e) { list.textContent = 'Could not read staking rewards: ' + e.message; return; }

  const totals = REWARDS.totals || [];
  for (const t of totals) if (t.ticker) AC_TICKERS.set(t.asset, t.ticker);
  for (const r of (REWARDS.considered || [])) if (r.ticker) AC_TICKERS.set(r.batch.asset, r.ticker);
  if (!totals.length) {
    list.textContent = 'No staking rewards yet. A block pays its own fees, so rewards appear once a block you (or your pool) produced carried some.';
  } else {
    list.innerHTML = '';
    for (const t of totals) {
      const row = document.createElement('div');
      const srcs = Object.entries(t.sources || {}).map(([k, v]) => `${v}× ${k}`).join(' · ');
      const maturing = BigInt(t.immature || '0') > 0n ? ` · ${t.immature} maturing` : '';
      row.textContent = `${acTicker(t.asset)}: ${t.mature} spendable${maturing}${srcs ? ' · ' + srcs : ''}`;
      list.appendChild(row);
    }
  }

  const s = REWARDS.settings || {};
  $('acEnabled').checked = !!s.enabled;
  $('acSettings').classList.toggle('hide', !s.enabled);

  // Bitcoin first: the top seat is the whole of its privilege here.
  const sel = $('acTarget');
  sel.innerHTML = '';
  const btc = document.createElement('option');
  btc.value = 'BTC'; btc.textContent = 'BTC (Bitcoin)';
  sel.appendChild(btc);
  for (const t of totals) {
    if (t.asset === 'BTC') continue;
    const o = document.createElement('option');
    o.value = t.asset; o.textContent = acTicker(t.asset);
    sel.appendChild(o);
  }
  sel.value = s.target || 'BTC';
  $('acMin').value = s.minReceive || '';
  $('acSlip').value = String(s.maxSlippageBp || 200);

  const lines = [];
  if (!s.enabled) {
    lines.push('Rewards are being kept as they are.');
  } else if ((REWARDS.considered || []).length) {
    for (const r of REWARDS.considered) {
      const d = r.decision || {};
      lines.push(`${r.batch.value} ${r.ticker || acTicker(r.batch.asset)} → ${acTicker(s.target)}: ${d.converts ? 'converting' : (d.reason || 'waiting')}`);
    }
  } else {
    lines.push('Nothing to convert right now. Rewards are gathered per asset until a batch is worth converting.');
  }
  for (const c of (REWARDS.recent || [])) {
    lines.push(`Converted ${c.value} ${acTicker(c.asset)} → ${acTicker(c.target)}`);
  }
  if (REWARDS.error) lines.push(REWARDS.error);
  $('acMsg').textContent = lines.join('\n');
}

async function saveRewardSettings(patch) {
  try {
    await rpc('rewardsSetConvert', patch);
    await renderRewards();
  } catch (e) {
    $('acMsg').textContent = 'Could not save: ' + e.message;
  }
}

$('acEnabled').onchange = () => saveRewardSettings({ enabled: $('acEnabled').checked });
$('acTarget').onchange = () => saveRewardSettings({ target: $('acTarget').value });
$('acSlip').onchange = () => saveRewardSettings({ maxSlippageBp: Number($('acSlip').value) });
$('acMin').onchange = () => {
  const v = $('acMin').value.trim();
  if (v && !/^[0-9]+$/.test(v)) { $('acMsg').textContent = 'That is not an amount in atoms.'; return; }
  saveRewardSettings({ minReceive: v || '0' });
};


// ==== default mode (src/default-mode.js; the words are the web wallet's, vendor/) ====
const isDefault = () => !!OV && OV.mode !== 'developer';
function applyMode() {
  const d = isDefault();
  $('tabTradeBtn').classList.toggle('hide', !d);
  $('sendDefault').classList.toggle('hide', !d);
  $('sendDev').classList.toggle('hide', d);
  $('recvDefault').classList.toggle('hide', !d);
  $('recvDev').classList.toggle('hide', d);
  $('faucetCard').classList.remove('hide');
  paintFaucet();
  if (!d && !$('tTrade').classList.contains('hide')) tab('balance');
}

// ---- receive: one code ----
// Receive is one card of three things (docs/DEFAULT_MODE.md of the web wallet, Receive): the QR code,
// one line and Copy, with a payment coming in said under them. Behind More options: where the
// payment name is changed, an amount in BTC or in an asset the operator receives over Lightning,
// New code, Show full code, the Confidential switch and Receive a restricted asset.
let recvCode = null, recvAsk = null, recvWatch = 0, recvChoices = ['BTC'], recvMetas = {};
const recvAsset = () => $('recvDAsset').value || 'BTC';
const recvMeta = (k) => (k === 'BTC' ? { ticker: 'BTC', precision: 8 } : recvMetas[k] || (() => { const r = OV && OV.rows.find((x) => x.key === k); return r ? { ticker: r.ticker, precision: r.precision } : { ticker: k.slice(0, 8), precision: 8 }; })());
function recvAtoms() {
  const v = $('recvDAmt').value.trim();
  if (!v) return null;
  try { const n = parseAmount(v, recvMeta(recvAsset()).precision ?? 8); return n > 0n ? n : null; } catch { return null; }
}
async function paintRecvChoices() {
  try { recvChoices = await rpc('default.receiveChoices'); } catch { recvChoices = ['BTC']; }
  const unknown = recvChoices.filter((k) => k !== 'BTC' && !recvMetas[k]);
  if (unknown.length) { try { Object.assign(recvMetas, await rpc('default.assetMeta', { hexes: unknown })); } catch {} }
  const sel = $('recvDAsset'), was = sel.value || 'BTC';
  if (sel.dataset.choices !== recvChoices.join()) {
    sel.innerHTML = '';
    for (const k of recvChoices) { const o = el('option', null, recvMeta(k).ticker); o.value = k; sel.appendChild(o); }
    sel.value = recvChoices.includes(was) ? was : 'BTC';
    sel.dataset.choices = recvChoices.join();
  }
  sel.classList.toggle('hide', recvChoices.length < 2);
  $('recvDAmt').placeholder = recvAsset() === 'BTC' ? BTC_WORDS.amountHint : DEFAULT_WORDS.amountHint;
}
function paintConf() {
  $('recvDConfLbl').textContent = DEFAULT_WORDS.confidential;
  $('recvDConf').checked = recvConf0;
  $('recvDConfTip').textContent = DEFAULT_WORDS.confidentialTip;
  $('recvDConfNote').textContent = DEFAULT_WORDS.confidentialNote;
  $('recvDConfNote').classList.toggle('hide', !recvConf0);
  $('recvDAmtRow').classList.toggle('hide', recvConf0);
  $('recvDAmtLbl').classList.toggle('hide', recvConf0);
}
// The card around the picture, from the last answer: the line, the code's text (only when asked
// for), More options and what sits in it.
function paintRecvCard() {
  const hasAmount = !!recvAtoms();
  const v = receiveView(recvCode, { full: recvFull, conf: recvConf0, amount: hasAmount });
  $('recvDLine').textContent = v.line;
  $('recvDCode').textContent = v.codeText || '';
  $('recvDCode').classList.toggle('hide', !v.codeText);
  $('btnDCopy').textContent = DEFAULT_WORDS.copy;
  $('btnRecvMore').textContent = recvMore ? DEFAULT_WORDS.fewerOptions : DEFAULT_WORDS.moreOptions;
  $('btnRecvMore').setAttribute('aria-expanded', String(recvMore));
  $('recvMore').classList.toggle('hide', !recvMore);
  $('recvMoreName').textContent = v.settingsLine || ''; $('recvMoreName').classList.toggle('hide', !v.settingsLine);
  $('btnDNew').textContent = DEFAULT_WORDS.newCode; $('btnDNew').classList.toggle('hide', recvConf0);
  $('btnDFull').classList.toggle('hide', !v.toggle); $('btnDFull').textContent = v.toggle || '';
  const oamp = !!(OV && OV.oampAid && OV.oampAssets && OV.oampAssets.length);
  $('recvOampToggle').classList.toggle('hide', !oamp);
  $('btnRecvOamp').textContent = DEFAULT_WORDS.restrictedReceive;
  $('btnRecvOamp').setAttribute('aria-expanded', String(recvOampOpen));
  paintOamp(oamp && recvOampOpen);
  paintRecvArrive();
}
async function renderDefaultReceive(fresh = false) {
  paintConf();
  paintRecvChoices().catch(() => {});
  ensureDefaultName();
  renderName().catch(() => {});
  if (!recvCode || fresh) { recvCode = null; $('recvDQr').removeAttribute('src'); }
  if (!recvW.watching() && OV) recvW.start(recvSnapshot());
  paintRecvCard();
  const atoms = recvAtoms(), asset = recvAsset();
  const ask = (recvAsk = rpc('default.receiveCode', { asset, amount: atoms ? $('recvDAmt').value.trim() : null, fresh, confidential: recvConf0, full: recvFull }));
  try {
    const r = await ask;
    if (ask !== recvAsk) return;
    recvCode = r;
    paintRecvCard();
    if (r.qr) $('recvDQr').src = r.qr; else $('recvDQr').removeAttribute('src');
    if (r.invoiceHash) watchInvoice(r.invoiceHash, r.invoiceKind || 'BTC', atoms);
    // The address stands in while the wallet cannot hold coins with the operator yet: the open
    // screen asks again on its own, and the code takes the address's place once it can.
    clearTimeout(recvRetry);
    if (!r.isCode) recvRetry = setTimeout(() => { if (receiveOpen()) renderDefaultReceive(); }, RECV_RETRY_MS);
  } catch (e) {
    $('recvDStatus').className = 'status err'; $('recvDStatus').textContent = refusalShown(e);
    clearTimeout(recvRetry);
    recvRetry = setTimeout(() => { if (receiveOpen()) { $('recvDStatus').textContent = ''; renderDefaultReceive(); } }, RECV_RETRY_MS);
  }
}
const RECV_RETRY_MS = 5000;
let recvRetry = null;
const receiveOpen = () => isDefault() && !$('tReceive').classList.contains('hide') && document.visibilityState !== 'hidden';
// A code with an amount carries an invoice: once it is paid, say so and make a new code. BTC's is
// the ark's; an asset's the leaf library's, claimed by the sync it starts.
function watchInvoice(hash, kind, atoms) {
  const mine = ++recvWatch;
  const until = Date.now() + 15 * 60_000;
  const tick = async () => {
    if (mine !== recvWatch || Date.now() > until || !document.body.isConnected) return;
    let r = null;
    try { r = kind === 'BTC' ? await rpc('default.invoiceReceived', { hash }) : await rpc('default.assetInvoiceState', { hash }); } catch {}
    if (r && r.state === 'paid') {
      const m = recvMeta(kind);
      $('recvDAmt').value = '';
      // The card says it once, as a payment coming in (below); this says it only if that did not.
      await recvTick();
      const st = recvW.state();
      if (!(st && st.kind === 'received')) {
        $('recvDStatus').className = 'status ok';
        $('recvDStatus').textContent = kind === 'BTC' ? BTC_WORDS.received(fmtAtoms(atoms, 8)) : DEFAULT_WORDS.faucetReceived(fmtAtoms(atoms, m.precision ?? 8) + ' ' + m.ticker);
      }
      refreshOverview(); renderDefaultReceive(true); return;
    }
    if (r && r.state === 'gone') { renderDefaultReceive(); return; }
    setTimeout(tick, kind === 'BTC' ? 3000 : 5000);
  };
  setTimeout(tick, 3000);
}
$('btnDCopy').onclick = () => { if (recvCode) navigator.clipboard.writeText(recvCode.code).then(() => { toast('Copied'); const b = $('btnDCopy'); b.textContent = 'Copied'; setTimeout(() => { b.textContent = DEFAULT_WORDS.copy; }, 1500); }); };
$('btnRecvMore').onclick = () => { recvMore = !recvMore; paintRecvCard(); };
$('btnRecvOamp').onclick = () => { recvOampOpen = !recvOampOpen; paintRecvCard(); if (recvOampOpen) { try { $('recvOamp').scrollIntoView({ block: 'nearest', behavior: 'smooth' }); } catch {} } };
$('btnDFull').onclick = () => { recvFull = !recvFull; $('recvDStatus').textContent = ''; recvWatch++; renderDefaultReceive(); };
$('btnDNew').onclick = () => { $('recvDStatus').textContent = ''; recvWatch++; renderDefaultReceive(true); };
$('recvDConf').onchange = () => { recvConf0 = $('recvDConf').checked; recvWatch++; renderDefaultReceive(); };
{ let t = null; $('recvDAmt').addEventListener('input', () => { clearTimeout(t); t = setTimeout(() => { recvWatch++; renderDefaultReceive(); }, 600); }); }
$('recvDAsset').onchange = () => { $('recvDAmt').placeholder = recvAsset() === 'BTC' ? BTC_WORDS.amountHint : DEFAULT_WORDS.amountHint; recvWatch++; renderDefaultReceive(); };

// A payment coming in while Receive is open (vendor/receive-watch.js): "Payment arriving…", then
// "Received <amount> <TICKER>." on the card, read from the figures Balance shows: what counts now
// and what is on its way. A move of the wallet's own, or a trade, says nothing.
const recvW = makeReceiveWatch();
function recvSnapshot() {
  const snap = {};
  for (const r of (OV && OV.rows) || []) {
    const vestedArr = (Array.isArray(r.vesting) ? r.vesting : []).filter((l) => l.arriving).reduce((n, l) => n + BigInt(l.atoms), 0n);
    const total = BigInt(r.total || 0);
    let arriving = BigInt(r.arriving || 0) + vestedArr;
    if (arriving > total) arriving = total;
    snap[r.key] = { settled: total - arriving, arriving };
  }
  return snap;
}
function paintRecvArrive() {
  const st = recvW.state(), box = $('recvArrive');
  if (!st || !isDefault()) { box.textContent = ''; box.classList.add('hide'); return; }
  if (st.kind === 'arriving') { box.className = 'status recv-arrive'; box.textContent = DEFAULT_WORDS.paymentArriving; }
  else {
    const m = recvMeta(st.asset);
    box.className = 'status ok recv-arrive'; box.textContent = DEFAULT_WORDS.faucetReceived(fmtAmount(st.atoms, m.precision ?? 0) + ' ' + m.ticker);
  }
}
async function recvTick() {
  if (!receiveOpen()) { if (recvW.watching()) recvW.stop(); return; }
  // The wallet's figures are read again every few seconds while Receive is open. The wallet looks for
  // what it was paid on its own schedule: no sync is asked for here, which would queue ahead of a
  // payment or a trade a person starts meanwhile.
  try { await refreshDisplayedOverview(); } catch {}
  if (!receiveOpen()) return;
  if (!recvW.watching()) recvW.start(recvSnapshot()); else recvW.update(recvSnapshot());
  paintRecvArrive();
  renderName().catch(() => {});
}
setInterval(() => { recvTick().catch(() => {}); }, 4000);

// ---- the payment name (vendor/lnaddr.js): name@LNADDR_DOMAIN ----
// Every wallet in default mode holds one, made with nothing asked; Receive's picture is the name,
// and it is changed or removed in Settings (developer mode keeps it under the address).
let nameEditing = false, nameBusy = false, nameNow = null, nameShownNow = false;
// Start the default name (the service worker asks again by itself while the name service does not
// answer; the name then appears without a reload).
function ensureDefaultName() { if (isDefault()) rpc('default.nameEnsure').catch(() => {}); }
async function renderName() {
  let st = null; try { st = await rpc('default.name'); } catch {}
  const box = $('nameBox'), dev = !isDefault();
  // Default mode keeps the name in Settings, where it is changed or removed; developer mode keeps
  // it on Receive, under the address.
  const setCard = $('setNameCard');
  if (!dev) { if (box.parentNode !== setCard) setCard.appendChild(box); }
  else if (box.parentNode !== $('tReceive')) $('tReceive').insertBefore(box, $('recvOamp'));
  setCard.classList.toggle('hide', dev || !st);
  if (!st) { box.classList.add('hide'); return; }
  box.classList.remove('hide');
  const was = nameShownNow;
  nameNow = st.name || null;
  nameShownNow = nameShown(st);
  // A name kept from before shows once the service has confirmed it; until then the card says
  // nothing and offers nothing, so no name is copied or replaced on a stale word.
  const checking = !!nameNow && !st.verified, name = checking ? null : nameNow;
  const refused = !name && st.refused;
  $('nameLbl').textContent = dev ? NAME_WORDS.devLabel : NAME_WORDS.label;
  $('nameTip').textContent = checking ? '' : name ? (dev ? NAME_WORDS.devTip : NAME_WORDS.tip) : refused === 'busy' ? NAME_WORDS.newBusy : NAME_WORDS.none;
  $('nameAddr').textContent = name ? (st.display || st.address || '') : '';
  $('nameAddr').classList.toggle('hide', !name || nameEditing);
  const mark = name && !nameEditing && /^[0-9a-f]{8}$/.test(String(st.mark || '')) ? st.mark : '';
  $('nameMark').textContent = mark ? NAME_WORDS.yourMark(mark) : '';
  $('nameMark').classList.toggle('hide', !mark);
  $('nameForm').classList.toggle('hide', !nameEditing);
  $('nameDomain').textContent = '@' + LNADDR_DOMAIN;
  $('nameInput').placeholder = NAME_WORDS.hint;
  const vis = (id, on) => $(id).classList.toggle('hide', !on);
  vis('btnNameGet', !checking && !name && !nameEditing);
  // Default mode changes a name in place (registering another releases the first).
  vis('btnNameChoose', !checking && (!name || !dev) && !nameEditing);
  // A name that is not one of this wallet's word names can become one in one tap.
  vis('btnNameWords', !!name && !nameEditing && !st.isWordName); $('btnNameWords').textContent = NAME_WORDS.useWords;
  if (!nameBusy) $('btnNameGet').textContent = NAME_WORDS.getName;
  vis('btnNameSave', nameEditing); vis('btnNameCancel', nameEditing);
  vis('btnNameCopy', !!name && !nameEditing); vis('btnNameRemove', !!name && !nameEditing);
  $('btnNameChoose').textContent = name ? NAME_WORDS.change : NAME_WORDS.choose; $('btnNameCancel').textContent = NAME_WORDS.cancel; $('btnNameCopy').textContent = NAME_WORDS.copy;
  if (!nameBusy) { $('btnNameSave').textContent = NAME_WORDS.save; $('btnNameRemove').textContent = NAME_WORDS.remove; }
  // Receive's picture is the name while it is shown: drawn again when that changes, with no reload.
  if (was !== nameShownNow && isDefault() && receiveOpen()) renderDefaultReceive();
}
// Get a name: the wallet's own word name, registered in one tap; the same for a wallet holding a
// name of another kind (Use a word name instead).
async function getWordName(btn) {
  if (nameBusy) return;
  const st = $('nameStatus');
  nameBusy = true; btn.textContent = NAME_WORDS.getting; st.textContent = '';
  try { await rpc('default.nameWords'); nameEditing = false; st.className = 'status'; }
  catch (e) { st.className = 'status err'; st.textContent = e.message; }
  finally { nameBusy = false; await renderName(); if (isDefault()) renderDefaultReceive(); }
}
$('btnNameGet').onclick = () => getWordName($('btnNameGet'));
$('btnNameWords').onclick = () => getWordName($('btnNameWords'));
$('btnNameChoose').onclick = () => { nameEditing = true; $('nameStatus').textContent = ''; renderName(); try { $('nameInput').focus(); } catch {} };
$('btnNameCancel').onclick = () => { nameEditing = false; $('nameStatus').textContent = ''; renderName(); };
$('nameInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('btnNameSave').click(); });
$('btnNameSave').onclick = async () => {
  if (nameBusy) return;
  const st = $('nameStatus'), want = $('nameInput').value.trim().toLowerCase();
  const p = nameProblem(want); if (p) { st.className = 'status err'; st.textContent = p; return; }
  nameBusy = true; $('btnNameSave').textContent = NAME_WORDS.saving; st.textContent = '';
  try { await rpc('default.nameRegister', { name: want }); nameEditing = false; st.className = 'status'; }
  catch (e) { st.className = 'status err'; st.textContent = e.message; }
  finally { nameBusy = false; await renderName(); if (isDefault()) renderDefaultReceive(); }
};
$('btnNameCopy').onclick = () => { if (nameNow) navigator.clipboard.writeText(nameNow + '@' + LNADDR_DOMAIN).then(() => toast(NAME_WORDS.copied)); };
$('btnNameRemove').onclick = async () => {
  if (nameBusy) return;
  const st = $('nameStatus');
  nameBusy = true; $('btnNameRemove').textContent = NAME_WORDS.removing; st.textContent = '';
  try { await rpc('default.nameRelease'); } catch (e) { st.className = 'status err'; st.textContent = e.message; }
  finally { nameBusy = false; await renderName(); if (isDefault()) renderDefaultReceive(); }
};

// ---- the testnet faucet: it pays the receive code ----
// It pays each asset once per wallet: a button whose asset this wallet has received says so.
$('faucetRule').textContent = FAUCET_WORDS.rule;
let faucetGot = new Set();
function markFaucet() {
  for (const x of document.querySelectorAll('#faucetBtns button')) {
    const label = faucetLabel(x.dataset.faucet);
    const got = faucetGot.has(label);
    x.textContent = got ? FAUCET_WORDS.received(label) : label;
    x.disabled = got;
  }
}
async function paintFaucet() {
  try { const r = await rpc('default.faucetReceived', {}); if (r && r.claimed) { faucetGot = new Set(r.claimed); markFaucet(); } }
  catch (e) { console.warn('[faucet] what this wallet has received:', e.message); }
}
// The faucet's coin the wallet had not taken in when the line last spoke: { asset, received }.
let faucetWaiting = null;
for (const b of document.querySelectorAll('#faucetBtns button')) b.onclick = async () => {
  const btns = [...document.querySelectorAll('#faucetBtns button')];
  btns.forEach((x) => { x.disabled = true; });
  $('faucetStatus').className = 'status'; $('faucetStatus').textContent = 'Requesting from the faucet…';
  try {
    const r = await rpc('default.faucet', { asset: b.dataset.faucet });
    $('faucetStatus').className = 'status ok'; $('faucetStatus').textContent = r.text;
    // Not taken in yet: the line says Received once a later read of the wallet takes it in.
    faucetWaiting = r.arriving && r.arriving.asset ? r.arriving : null;
    refreshOverview();
    if (isDefault()) renderDefaultReceive();
  } catch (e) {
    $('faucetStatus').className = 'status err';
    // The faucet's own refusal is a sentence a person can act on; anything else is a failure.
    $('faucetStatus').textContent = /from the faucet\.|the faucet has already|^The faucet (is|has many)/i.test(e.message) ? e.message : 'The faucet could not pay: ' + e.message;
  } finally { btns.forEach((x) => { x.disabled = false; }); await paintFaucet(); }
};

// ---- send: one recipient field ----
function fillDefaultSend() {
  if (!OV) return;
  const sel = $('sendDAsset'); const prev = sel.value; sel.innerHTML = '';
  const totals = {};
  for (const r of OV.rows) if (r.key !== 'BTC' && !r.restricted) totals[r.key] = r.total;
  for (const k of heldAssetList(totals)) {
    const row = OV.rows.find((r) => r.key === k);
    const o = el('option', null, k === 'BTC' ? 'BTC' : (row ? row.ticker : k.slice(0, 8))); o.value = k; sel.appendChild(o);
  }
  if (prev && [...sel.options].some((o) => o.value === prev)) sel.value = prev;
  sel.onchange = updateDefaultAvail;
  updateDefaultAvail();
}
function updateDefaultAvail() {
  const row = OV && OV.rows.find((r) => r.key === $('sendDAsset').value);
  $('sendDAvail').textContent = row ? 'balance ' + fmtAtoms(BigInt(row.total) - BigInt(row.vestingAtoms || 0), row.precision) : '';
  // On the chain the figure counts what Max counts: someone else's payment not in a block yet is said
  // as arriving instead (paintSendFigures).
  if (row && row.key !== 'BTC') {
    const rest = BigInt(row.total) - BigInt(row.vestingAtoms || 0) - BigInt(row.onchain || 0);
    paintSendFigures(row.key, row, 'sendDAvail', (n) => 'balance ' + fmtAtoms(n, row.precision), -rest);
  }
  // Max is offered for a Sequentia asset the wallet holds on the chain (dm.sendMax).
  $('btnSendDMax').classList.toggle('hide', !row || row.key === 'BTC' || !(BigInt(row.onchain || 0) > 0n));
}
// Max of default mode's Send: what the chain's coins of the asset pay an address in the clear, its
// fee in that asset; of tSEQ, the kit's drain (engine.seqSendMax). A send of that same Max is built
// as the drain.
let sendDDrainFor = null;
$('btnSendDMax').onclick = async () => {
  $('sendDErr').className = 'status'; $('sendDErr').textContent = '';
  const to = $('sendDTo').value.trim(), asset = $('sendDAsset').value;
  $('btnSendDMax').disabled = true;
  try {
    const r = await rpc('default.sendMax', { to, asset });
    $('sendDAmt').value = r.amtS;
    sendDDrainFor = r.drain ? { to, asset, amtS: r.amtS } : null;
  } catch (e) { sendDDrainFor = null; $('sendDErr').className = 'status err'; $('sendDErr').textContent = e.message; }
  finally { $('btnSendDMax').disabled = false; }
};
// A payment to a confidential address first moves its coins out of what is held for instant
// payments (src/confidential-send.js): while they move, the wallet says so and asks again every
// ten seconds, and the review shows once they are there. Closing the popup loses nothing: the
// move goes on, and Review asks again.
const MOVE_ASK_MS = 10_000;
$('btnDReview').onclick = async () => {
  $('sendDErr').className = 'status'; $('sendDErr').textContent = '';
  const wait = activeSendReview = reviewWait({ say: text => { if (activeSendReview === wait) $('sendDErr').textContent = text; }, busy: () => rpc('default.reviewBusy') });
  const ask = { to: $('sendDTo').value.trim(), amtS: $('sendDAmt').value.trim(), asset: $('sendDAsset').value };
  // Still the Max it was (same recipient, asset and amount): sent as the kit's drain.
  const d = sendDDrainFor;
  if (d && d.to === ask.to && d.asset === ask.asset && d.amtS === ask.amtS) ask.drain = true;
  try {
    $('btnDReview').disabled = true;
    let plan = await wait.run(rpc('default.prepareSend', ask));
    while (plan && plan.moving) {
      if (activeSendReview !== wait) return;
      $('sendDErr').className = 'status'; $('sendDErr').textContent = plan.text;
      await new Promise((r) => setTimeout(r, MOVE_ASK_MS));
      if (activeSendReview !== wait) return;
      plan = await wait.run(rpc('default.prepareSend', ask));
    }
    if (activeSendReview === wait) { wait.close(); defaultReview(plan); }
  } catch (e) {
    if (activeSendReview === wait) {
      wait.close();
      $('sendDErr').className = 'status err'; $('sendDErr').textContent = e.message;
      $('btnDReview').disabled = false;
      activeSendReview = null;
    }
  } finally {
    if (activeSendReview === wait) {
      wait.close(false);
      $('btnDReview').disabled = false;
      activeSendReview = null;
    }
  }
};
// The host's last `releasing` (null once nothing waits): a payment of default mode's Send that waits
// for a round of the wallet's own reads "Goes through within about N minutes" meanwhile, never a
// bare "Sending…" for minutes.
let lastReleasing = null;
const SEND_COMMANDS = new Set(['send', 'offboard', 'offboard_quote']);
function sendWaitWords(since) {
  const rel = lastReleasing;
  if (!rel || !SEND_COMMANDS.has(rel.command) || !(Number(rel.since) >= since)) return null;
  return releasingWords(rel);
}
function defaultReview(plan) {
  const { m, c } = modal(plan.title);
  if (plan.note) c.appendChild(el('p', 'sub', plan.note));
  for (const line of plan.lines || []) c.appendChild(el('p', 'sub', line));
  const st = el('div', 'status'); const row = el('div', 'row');
  const ok = el('button', 'primary', plan.button || DEFAULT_WORDS.send); const no = el('button', 'ghost', 'Cancel');
  row.appendChild(ok); row.appendChild(no); c.appendChild(row); c.appendChild(st);
  // While the person reviews, the wallet reads no channel, so the payment never waits for one.
  rpc('default.holdReads', { ms: 120_000 }).catch(() => {});
  const release = () => rpc('default.holdReads', { ms: 0 }).catch(() => {});
  no.onclick = () => { release(); rpc('default.cancelSend', { id: plan.id }).catch(() => {}); m.remove(); };
  ok.onclick = async () => {
    ok.disabled = no.disabled = true;
    st.className = 'status'; st.textContent = DEFAULT_WORDS.sending;
    const since = Date.now() - 1000;
    const tell = setInterval(() => { const w = sendWaitWords(since); if (w) st.textContent = w; }, 1000);
    let r;
    try { r = await rpc('default.confirmSend', { id: plan.id }).finally(() => { clearInterval(tell); release(); }); }
    catch (e) { st.className = 'status err'; st.textContent = wayOutWords(e) || e.message; no.disabled = false; return; }
    // Nothing was sent: the same payment, reviewed again (a review closed meanwhile is not reopened).
    if (r.again) { if (document.body.contains(m)) { m.remove(); defaultReview(r.again); } return; }
    ok.classList.add('hide'); no.textContent = 'Close'; no.disabled = false;
    $('sendDAmt').value = ''; $('sendDTo').value = ''; sendDDrainFor = null;
    refreshOverview();
    if (!r.follow) { st.className = 'status ok'; st.textContent = r.text; return; }
    // A payment to an address out of the tree: "Sending" until the library says it is made, then
    // "Sent"; one that ended unmade says so here, and not again on Balance.
    st.className = 'status'; st.textContent = r.text;
    const t0 = Date.now();
    while (document.body.contains(m) && Date.now() - t0 < FOLLOW_MS) {
      await new Promise((ok2) => setTimeout(ok2, 5000));
      let p; try { p = await rpc('default.addressPayment', { id: r.follow }); } catch { continue; }
      if (p.stage === 'made') { st.className = 'status ok'; st.textContent = r.sent; refreshOverview(); return; }
      if (p.stage === 'not_made' || p.stage === 'reclaimed') {
        await rpc('default.addressPaymentTold', { id: r.follow }).catch(() => {});
        st.className = 'status err'; st.textContent = p.text; refreshOverview(); return;
      }
    }
  };
}
const FOLLOW_MS = 15 * 60_000;

// ---- trade: the user composer (vendor/user-composer.js), the web wallet's own ----
let leafAnchorDepth = null;
let composer = null, userTrade = null, pairs = { chains: {} }, genesis = null, assetInfo = {}, supervised = [];
// The wallet the composer was opened for; its claim on following that wallet's trades, which the
// background follows whenever the popup does not (src/trade-follow.js, src/bg-trades.js); its life;
// and the box it draws in. On a lock or another wallet all of it is let go of (dropComposer): the
// composer then draws, says, asks and moves nothing more of the wallet it was opened for.
let composerTag = null, followHold = null, composerLife = null, composerBox = null;
let composerHooks = null, factsTimer = null;
function dropComposer() {
  overviewEpoch++;
  clearInterval(factsTimer); factsTimer = null; composerHooks = null;
  const oldHold = followHold;
  if (composerLife) composerLife.stop().finally(() => oldHold?.release());
  else oldHold?.release();
  if (composer) {
    const S = composer.state;
    clearTimeout(S.timer); clearInterval(S.refresh); clearTimeout(S.estTimer); clearTimeout(S.offeredTimer);
    if (S.card && S.card.m) S.card.m.remove();
  }
  if (composerBox) composerBox.remove();
  composer = null; userTrade = null; composerTag = null; followHold = null; composerLife = null; composerBox = null;
}
// The Trade tab drawn again for the wallet open now, when it is the tab shown.
function reopenTrade() { if (!$('tTrade').classList.contains('hide')) renderTrade(); }
// The trade records changed under the composer (a background pass): its rows drawn again, soon.
let followSoonTimer = null;
function followSoon() { clearTimeout(followSoonTimer); followSoonTimer = setTimeout(() => { if (composer) composer.follow(); }, 250); }
window.addEventListener('storage', (e) => { if (composer && composerTag && e.key === tradesKey(composerTag)) followSoon(); });
// The pairs as the operator serves them (a supervised asset's only by the in-tree swap).
const served = () => servedPairs(pairs, supervised);
const READ_TIMEOUT_MS = 20_000;
seqob.setSeqobBase(BASE + '/seqob');
// The restricted assets the policy server lists, by their on-chain id (the registry's). What one
// it co-signs holds is at the wallet's enclave, so in a balance row of its own ('oamp:<id>').
const oampAssetsNow = () => Object.fromEntries(((OV && OV.oampAssets) || []).map((a) => [a.id, a]));
function metaOf(h) {
  if (h === 'BTC') return { ticker: 'BTC', precision: 8 };
  const row = OV && (OV.rows.find((r) => r.key === 'oamp:' + h) || OV.rows.find((r) => r.key === h));
  if (row) return { ticker: row.ticker, precision: row.precision };
  const restricted = OV && (OV.oampAssets || []).find((a) => a.id === h);
  if (restricted && restricted.ticker) return { ticker: restricted.ticker, precision: restricted.precision || 0 };
  return assetInfo[h] || (OV && OV.registryAssets && OV.registryAssets[h]) || { ticker: h.slice(0, 8), precision: 8 };
}
// What the wallet holds of an asset to spend: its figure less what vests later, which no Max counts.
function held(h) { const row = OV && (OV.rows.find((r) => r.key === 'oamp:' + h) || OV.rows.find((r) => r.key === h)); return row ? BigInt(row.total) - BigInt(row.vestingAtoms || 0) : 0n; }
function vestingOf(h) { const row = OV && OV.rows.find((r) => r.key === h); return row && Array.isArray(row.vesting) ? row.vesting : []; }
function vestingAtomsOf(h) { const row = OV && OV.rows.find((r) => r.key === h); return row ? BigInt(row.vestingAtoms || 0) : 0n; }
function knownAssets() {
  const s = new Set(['BTC']);
  for (const r of (OV && OV.rows) || []) if (!r.restricted) s.add(r.key);
  for (const c of Object.values((pairs && pairs.chains) || {})) for (const p of c.pairs || []) { s.add(p.pay); s.add(p.receive); }
  for (const h of Object.keys((OV && OV.registryAssets) || {})) s.add(h);
  for (const x of (OV && OV.oampAssets) || []) if (!x.enforcement || x.enforcement === 'cosign') s.add(x.id);
  return [...s].filter((a) => a === 'BTC' || /^[0-9a-f]{64}$/.test(a));
}
async function relayPairBook(base, quote, fetcher = fetch, check = () => {}) {
  check();
  const get = async (b, q) => {
    const r = await fetcher(`${seqob.seqobBase()}/v1/market/${b}/${q}/orderbook`, { cache: 'no-store', signal: AbortSignal.timeout(READ_TIMEOUT_MS) });
    check();
    if (!r.ok) return [];
    const j = await r.json(); check();
    return (j.offers || []).map((o, i) => { const raw = JSON.parse(JSON.stringify(o)); seqob.normRelayOffer(o); return { ...o, _verified: seqob.verifyOffer(o), _relayJson: raw, _status: (j.statuses || [])[i] || null }; });
  };
  const t0 = Date.now();
  const [a, b] = await Promise.all([get(base, quote), get(quote, base).catch(() => [])]);
  check();
  console.log(`[trade] book: ${a.length + b.length} offers in ${Date.now() - t0} ms`);
  const seen = new Set();
  return [...a, ...b].filter((o) => { const k = (o.maker_pubkey || '') + ':' + (o.offer_id || ''); if (seen.has(k)) return false; seen.add(k); return true; });
}
let arkUp = false;
// The confirmations the Bitcoin ark's server waits for before a board's BTC can be traded.
let arkBoardConfs = null;
// An amount's value in the reference currency, in words ("≈ $12.30"), from the overview's own
// valuation of what is held; '' for an asset it does not value.
function refValue(h, atoms) {
  const row = OV && (OV.rows.find((r) => r.key === 'oamp:' + h) || OV.rows.find((r) => r.key === h));
  if (!row || row.refVal == null || BigInt(row.total || 0) <= 0n) return '';
  const v = row.refVal * Number(BigInt(atoms || 0)) / Number(BigInt(row.total));
  try { return '≈ ' + new Intl.NumberFormat('en-US', { style: 'currency', currency: OV.ref, maximumFractionDigits: 2 }).format(v); }
  catch { return '≈ ' + v.toFixed(2) + ' ' + OV.ref; }
}
// Trades the popup waits on now, and the longest the wallet's upkeep is held for one of them.
let tradeHolds = 0;
const TRADE_HOLD_MS = 120_000;
async function renderTrade() {
  const root = $('userComposerRoot');
  const tagNow = (OV && OV.tag) || 'default';
  // Another wallet than the one the composer was opened for: its composer is let go of first.
  if (composer && (composerTag !== tagNow || composerLife.generation !== OV?.generation)) dropComposer();
  if (!composer) {
    const tag = tagNow;
    const life = tradeLife();
    const generation = OV?.generation;
    life.generation = generation;
    const checkLife = life.check;
    life.check = () => { checkLife(); if (!generation || OV?.tag !== tag || OV?.generation !== generation) throw walletStopped(); };
    const tradeFetch = boundedFetch(fetch, () => life.controller.signal);
    // What the composer asks the service worker, for this wallet alone (refused while another is
    // open), and nothing at all once it is let go of.
    const trpc = (method, params = {}) => life.run(() => rpc(method, { ...params, tag, generation }));
    // The trade's BTC is paid and received on the Bitcoin ark, which lives in the offscreen
    // document: each method asked there (BigInt crosses as { $big }).
    const arkBtc = new Proxy({}, { get: (_, method) => async (arg) => fromWire(await trpc('default.ark', { method: String(method), args: toWire(arg) })) });
    const box = el('div');
    root.innerHTML = '';
    root.appendChild(box);
    trpc('default.leafInfo').then((i) => { life.check(); leafAnchorDepth = anchorDepth(i); }).catch(() => {});
    // The wallet's money on the chain, the move in and the wait for the leaf wallet to open.
    const chainHooks = makeComposerHooks({
      trpc, life, tag, store: localStorage, held,
      assets: () => ((OV && OV.rows) || []).filter((r) => !r.restricted).map((r) => r.key),
      devMode: () => !isDefault(),
      isOampAsset: (a) => String(a).startsWith('oamp:') || !!(OV && (OV.oampAssets || []).some((x) => x.id === a)),
      changed: () => { if (life.alive && composer && composerLife === life) composer.render(); },
      log: (...a) => console.log(...a),
    });
    composerHooks = chainHooks;
    userTrade = createUserTrade({
      ...chainHooks.engine,
      // Restricted assets trade on the chain under their policy server (the web wallet's
      // restricted-engine.js); what is of the wallet's is asked of the service worker.
      restricted: makeRestrictedDeps({
        ask: (method, params) => trpc('default.restricted', { method, params }),
        check: () => life.check(), assets: oampAssetsNow, name: (h) => metaOf(h).ticker,
        relayBook: (base, quote) => life.run(() => relayPairBook(base, quote, tradeFetch, life.check)),
        relayBase: () => seqob.seqobBase(), fetchFn: tradeFetch,
        pairs: served, genesis: () => genesis,
        held: (a) => held(a), onItsWay: (a) => chainHooks.composer.onItsWay(a),
        depth: () => chainHooks.anchorDepth() ?? leafAnchorDepth,
      }),
      leaves: { command: async (cmd, args) => {
        const t = Date.now();
        console.log(`[trade] ${cmd} asked`);
        // While a quote or a confirmation holds (tradeHolds), the person waits on its reads.
        try { return await trpc('default.leaf', { command: cmd, args: args || {}, person: tradeHolds > 0 }); }
        finally { console.log(`[trade] ${cmd}: ${Date.now() - t} ms`); }
      },
      // The wallet's upkeep starts nothing new while a person waits on a quote or a confirmation
      // (the offscreen host's `holdUpkeep`), as the web wallet's does.
      hold: async (f) => {
        life.check();
        if (tradeHolds++ === 0) trpc('default.holdUpkeep', { ms: TRADE_HOLD_MS }).catch(() => {});
        try { return await life.run(f); }
        finally { if (--tradeHolds === 0 && life.alive) trpc('default.holdUpkeep', { ms: 0 }).catch(() => {}); }
      } },
      fetchJson: async (url, init) => {
        const t = Date.now();
        try { return await life.run(async () => {
          await trpc('wallet.check'); life.check();
          const r = await tradeFetch(url, { ...init, cache: 'no-store', headers: { ...(init?.body != null ? { 'content-type': 'application/json' } : {}), ...init?.headers } }); life.check();
          const j = await r.json().catch(() => null); life.check();
          if (!r.ok) { const e = new Error(j?.error || ('HTTP ' + r.status)); e.status = r.status; e.body = j; throw e; }
          return j;
        }); } finally { console.log(`[trade] ${init ? 'POST' : 'GET'} ${url.replace(BASE, '')}: ${Date.now() - t} ms`); }
      },
      makers: () => LEAF_MAKERS,
      relayBook: (pay, receive) => life.run(() => relayPairBook(receive, pay, tradeFetch, life.check)),
      relayFills: (pay, receive) => life.run(async () => {
        const get = async (b, q) => { const r = await tradeFetch(`${seqob.seqobBase()}/v1/market/${b}/${q}/fills?limit=500`, { cache: 'no-store' }); return r.ok ? ((await r.json()).fills || []) : []; };
        const [a, b] = await Promise.all([get(receive, pay).catch(() => []), get(pay, receive).catch(() => [])]);
        life.check(); return [...a, ...b];
      }),
      outputValue: (txid, vout) => life.run(async () => {
        const r = await tradeFetch(`${ESPLORA}/tx/${txid}`, { cache: 'no-store' }); life.check(); if (!r.ok) return null;
        const o = ((await r.json()).vout || [])[vout]; life.check(); return o && o.value != null ? String(o.value) : null;
      }),
      admitted: () => life.run(() => ({ pairs: served(), genesis })),
      // Atoms of `receive` an atom of `pay` is worth on the price feed, or null when either is
      // unpriced: the engine leaves out any entry far off it (the web wallet's rule).
      fairRate: (pay, receive) => {
        const a = assetInfo[pay], b = assetInfo[receive];
        if (!a || !b || !(a.price > 0) || !(b.price > 0) || a.precision == null || b.precision == null) return null;
        return (a.price / b.price) * Math.pow(10, b.precision - a.precision);
      },
      // A trade that changed what the wallet holds: the balance is read again.
      changed: () => { if (life.alive) refreshDisplayedOverview().catch(() => {}); },
      // BTC at the wallet's address, moved to the Bitcoin ark for a trade that pays more than the
      // ark holds (default mode only; the service worker answers 0 otherwise).
      btcAtAddress: async () => BigInt((await trpc('default.btcAtAddress', {})).sats || 0),
      btcMove: (sats) => { trpc('default.boardBtcFor', { sats: String(sats) }).catch(() => {}); },
      // What the balance shows of an asset, so one held but not payable yet reads as not ready,
      // never as none; and the board of what is on the chain, asked for at once.
      held: (a) => held(a),
      // What vests later: a trade that needs it is refused with its date.
      vesting: (a) => vestingOf(a),
      prepare: () => { trpc('default.prepare').catch(() => {}); },
      get btc() { return arkUp ? arkBtc : null; },
      onchain: makeOnchainDeps({
        ask: (method, params) => trpc('default.onchain', { method, params }),
        check: () => life.check(),
        fetchFn: tradeFetch,
        depth: () => chainHooks.anchorDepth() ?? leafAnchorDepth,
      }),
      // The operator's anchor depth, as the leaf library follows it: at 0 what is not ready yet
      // is on its way, ready a minute or two after its block.
      anchorDepth: () => chainHooks.anchorDepth() ?? leafAnchorDepth,
      // The records of the wallet it was opened for, and no other, whatever OV says later.
      store: localStorage, tag: () => tag,
      log: (...a) => console.log(...a),
    });
    // Its claim on following this wallet's trades: while a background pass runs, it is held once
    // that pass lets go, and the composer follows at once.
    const hold = holdFollow(typeof navigator !== 'undefined' ? navigator.locks : null, tag, {
      onHeld: () => { if (composerLife === life && composer) composer.follow(); },
    });
    composerTag = tag; composerLife = life; followHold = hold; composerBox = box;
    composer = mountUserComposer({
      root: box, engine: popupEngine(userTrade, { hold, life, started: () => { if (life.alive) rpc('trades.started').catch(() => {}); } }),
      assetMeta: metaOf, fmtAtoms, fmtShow: fmtAmount, parseAtoms: (t, p) => parseAmount(t, p),
      session: (() => { try { return sessionStorage; } catch { return null; } })(), tag: () => tag,
      knownAssets, vestingAtoms: vestingAtomsOf, ...chainHooks.composer,
      isHidden: (h) => !!(OV && (OV.hidden || []).includes(h)),
      refValue,
      btcMoveBlocks: () => arkBoardConfs,
      admittedReceives: (pay) => admittedReceives(served(), genesis, pay),
      // The chosen pair's market above the inputs, from the relay's one trade log.
      market: { relay: () => seqob.seqobBase(), pairOf: (a, b) => displayPair(a, b, (h) => metaOf(h).ticker),
        visible: () => life.alive && !$('tTrade').classList.contains('hide') },
      // A trade's transaction on Sequentia (an order taken with the wallet's own coins), in the explorer.
      links: (r) => r && /^[0-9a-f]{64}$/i.test(String(r.txid || '')) && OV ? [{ chain: 'Sequentia', href: OV.explorerTx + r.txid, text: r.txid.slice(0, 12) + '…' + r.txid.slice(-8) }] : [],
      // A trade's end, said wherever the person is in the popup (never one of a wallet let go of).
      notify: (text) => { if (life.alive) toast(text); },
      openHistory: () => tab('history'),
    });
    factsTimer = setInterval(() => { if (life.alive && !$('tTrade').classList.contains('hide')) chainHooks.refresh().catch(() => {}); }, 10_000);
  }
  // The tab draws at once; what it lists comes in behind it, and it draws again with it.
  if (!tradeLoad) tradeLoad = loadTradeContext().catch(() => {}).finally(() => { tradeLoad = null; });
  composer.render();
  composer.follow();
  composerHooks.refresh().catch(() => {});
}
let tradeLoad = null;
// What the tab lists, in two steps, each drawn as soon as it is in. First what lists anything:
// the pairs admitted, their assets' tickers from the registry the service worker holds, and the
// chain the pairs are for (from esplora, so it never waits on the leaf wallet, whose one worker
// runs its commands in turn behind whatever it is doing). Then what refines it: whether the
// Bitcoin ark is open, and which assets the operator supervises.
const tradeKey = () => JSON.stringify([Object.keys((pairs && pairs.chains) || {}), genesis, Object.keys(assetInfo).length, arkUp, supervised]);
async function loadTradeContext() {
  let drawn = tradeKey();
  const redraw = () => { const k = tradeKey(); if (k !== drawn && composer) { drawn = k; composer.render(); } };
  await Promise.all([
    (async () => {
      if (!Object.keys((pairs && pairs.chains) || {}).length) {
        try { const r = await fetch(USER_PAIRS_URL, { cache: 'no-store', signal: AbortSignal.timeout(READ_TIMEOUT_MS) }); if (r.ok) pairs = await r.json(); } catch {}
      }
      try { assetInfo = { ...assetInfo, ...(await rpc('default.assetMeta', { hexes: knownAssets() })) }; } catch {}
    })(),
    (async () => { if (!genesis) genesis = await chainGenesis({ esplora: ESPLORA, info: () => rpc('default.leafInfo') }); })(),
  ]);
  redraw();
  // The second step is not waited on: a slow leaf wallet holds back no retry of the first.
  if (!tradeRefine) tradeRefine = Promise.all([
    rpc('default.joined').then((j) => { arkUp = !!j.ark; arkBoardConfs = j.boardConfirmations || null; }, () => {}),
    rpc('default.leafInfo').then((i) => { supervised = supervisedAssets(i); }, () => {}),
  ]).then(redraw).finally(() => { tradeRefine = null; });
}
let tradeRefine = null;

// ---- remove the wallet ----
$('btnRemoveWallet').onclick = async () => {
  $('removeStatus').className = 'status'; $('removeStatus').textContent = '';
  try {
    $('btnRemoveWallet').disabled = true;
    await rpc('removeWallet', { password: $('removePw').value });
    resetChannels($('leafChannels'));
    $('removePw').value = '';
    dropComposer();
    OV = null; recvCode = null;
    view('vWelcome');
  } catch (e) { $('removeStatus').className = 'status err'; $('removeStatus').textContent = e.message; }
  finally { $('btnRemoveWallet').disabled = false; }
};

// ==== Report a problem (vendor/problem-report.js; the words are the web wallet's) ====
// The report carries the extension's version, the mode and the recent errors of the popup and
// the service worker. The address goes only when ticked; the exact payload is shown as it changes.
let reportCtx = { errors: [], mode: 'user', address: '' };
function reportNow() {
  const errors = [...popupErrors.list(), ...reportCtx.errors].sort((a, b) => a.at.localeCompare(b.at));
  return buildReport({
    wallet: 'ambra-browser', version: chrome.runtime.getManifest().version, mode: reportCtx.mode === 'developer' ? 'developer' : 'default',
    description: $('reportText').value, accountCode: $('reportCode').value, errors,
    context: { platform: navigator.platform, user_agent: navigator.userAgent, network: 'testnet' },
    addresses: $('reportAddr').checked && reportCtx.address ? [reportCtx.address] : [],
  });
}
function paintReportNow() {
  const ticked = $('reportAddr').checked;
  $('reportAddrList').classList.toggle('hide', !ticked);
  $('reportAddrValue').textContent = ticked ? reportCtx.address : '';
  $('reportPayload').textContent = JSON.stringify(reportNow(), null, 2);
}
async function paintReport() {
  try { reportCtx = await rpc('reportContext'); } catch {}
  paintReportNow();
}
(function mountReport() {
  const W = REPORT_WORDS;
  const set = (id, t) => { $(id).textContent = t; };
  set('reportTitle', W.title); set('reportIntro', W.intro); set('reportTextLabel', W.descriptionLabel);
  set('reportCodeLabel', W.codeLabel); set('reportCodeHint', W.codeHint); set('reportIncludes', W.includes);
  set('reportAddrLabel', W.addressesBox); set('reportAddrWill', W.addressesWill); set('reportPreviewLabel', W.preview);
  set('btnReport', W.send);
  $('reportText').placeholder = W.descriptionHint;
  const clearRefusal = () => { if ($('reportStatus').classList.contains('err')) { $('reportStatus').className = 'status'; $('reportStatus').textContent = ''; } paintReportNow(); };
  $('reportText').addEventListener('input', clearRefusal);
  $('reportCode').addEventListener('input', clearRefusal);
  $('reportAddr').addEventListener('change', paintReportNow);
  $('reportPreview').addEventListener('toggle', paintReport);
  $('btnReport').onclick = async () => {
    const st = $('reportStatus');
    await paintReport();
    const r = reportNow();
    let no = r.description ? null : W.needDescription;
    if (!no) { try { no = (await rpc('reportCheck', { report: r })).refusal; } catch {} }
    if (no) { st.className = 'status err'; st.textContent = no; return; }
    $('btnReport').disabled = true; st.className = 'status'; st.textContent = W.sending;
    const res = await sendReport(r, { url: BASE + '/emissio/api/problem-reports' });
    $('btnReport').disabled = false;
    if (!res.ok) { st.className = 'status err'; st.textContent = res.message; return; }
    st.className = 'status ok'; st.textContent = sentWords(res);
    $('reportText').value = ''; $('reportAddr').checked = false; paintReportNow();
  };
})();


// ==== every asset menu is the shared asset chooser (vendor/asset-picker.js attachChooser) ====
// A search box, what the wallet holds first with its balance and value, hidden assets out of the
// way until searched for (the web wallet's docs/DEFAULT_MODE.md, "Asset pickers"). The <select>
// stays, hidden, as the value the popup reads and listens to; its button is `<id>Chooser`.
function walletAssetRow(v, text) {
  const t = String(text || '').split(' · ')[0].replace(/\s*\(.*\)$/, '').trim();
  if (v === '') return { ticker: t, name: '', pin: true };
  const row = OV && OV.rows.find((r) => r.key === v);
  const atoms = row ? BigInt(row.total || 0) : 0n;
  const precision = row ? row.precision : (v === 'BTC' ? 8 : 0);
  return {
    ticker: v === 'BTC' ? 'BTC' : (t || (row && row.ticker) || String(v).slice(0, 8)),
    name: v === 'BTC' ? 'Bitcoin' : ((row && row.name) || ''),
    held: atoms > 0n,
    hidden: !!(OV && (OV.hidden || []).includes(v)),
    bal: atoms > 0n ? { b: fmtAtoms(atoms, precision), r: (row && row.refStr) || '' } : null,
  };
}
const ASSET_SELECTS = ['sendDAsset', 'sendAsset', 'feeAsset', 'lnPayAsset', 'lnRecvAsset', 'oampRecvAsset', 'acTarget'];
const SELECT_VALUE = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value');
function attachAssetChoosers() {
  for (const id of ASSET_SELECTS) {
    const sel = $(id);
    if (!sel || sel._chooser || !sel.parentNode) continue;
    const c = attachChooser(sel, walletAssetRow, { hint: PICKER_WORDS.hintSearch });
    c.button.id = id + 'Chooser';
    sel._chooser = c;
    // The popup sets some of these from code (a pasted invoice names its asset, a saved choice is
    // shown): the button follows every value set, not only a person's choice.
    Object.defineProperty(sel, 'value', { configurable: true, get() { return SELECT_VALUE.get.call(this); }, set(v) { SELECT_VALUE.set.call(this, v); c.refresh(); } });
  }
}
attachAssetChoosers();
