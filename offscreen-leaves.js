import { commandDeadline, workerRefusal } from './src/leaf-deadline.js';
import { slicedSync } from './src/sliced-sync.js';
import { reserveRefresh, deferredLeaf, instantBudgetRefusal } from './src/deferred-leaf.js';
import { walletStopped, WALLET_STOPPED, WALLET_STOPPED_CODE } from './src/wallet-stopped.js';
// The leaf wallet's host in the offscreen document.
//
// The leaf wallet is the operator's wallet library compiled to wasm (leaves/pkg),
// run in a dedicated worker (leaves/worker.js): the library is blocking, and only a
// worker may block on its synchronous requests. This module owns that worker for as
// long as the offscreen document lives, so the service worker never waits on a sync:
// it asks, and the answer comes back as a message.
//
// When a wallet opens it syncs once, whatever the schedule says (a planned coin's step
// is taken up only by a sync), then runs `care`.
//
// While a wallet is open it syncs on the library's own schedule (`schedule`: when a
// coin's refresh window opens, while a receive request waits; when it falls due, and
// when the time it first gave after the last sync arrives, whatever `due` says), and
// every 30 s while
// something is moving (a coin pending, being sent, given or on its way out, or a
// participation not done). Each sync's mailbox answer becomes `leafArrived` events,
// and a schedule that falls due becomes `leafSyncDue`, sent to the service worker,
// which relays them to connected sites.
//
// While a receive request the wallet handed out waits (the receive code, a code of the payment
// name's stock, however long ago it was made, within the life of a request), it reads the mailbox
// on every tick in either mode. A coin paid to a code another store of the phrase handed out (the
// phrase open in another browser, in Ambra or in the web wallet, or a store this browser held
// before) is refused by this store's mailbox and taken in only by the library's catch-up, a step
// of `sync` that runs at most once every ten minutes of median time. The host keeps each refused
// coin and syncs, without the watchtowers' step, once that catch-up is open by the library's own
// clock (the schedule's `now`; when it opens next is kept for each wallet), until it holds the
// coin: at least a minute between two attempts, whatever the library answered or threw; at the
// library's ten minutes once ten attempts in a row ran none; ended after six catch-ups without
// the coin, or a day (src/leaf-schedule.js, `catchUpWait`). Each such coin becomes `leafArrived`
// once held. A refusal read between two ticks only brings the next tick forward.
//
// After every sync and every command that can change a balance, it reports the library's
// `balance` as `leafBalance`, which the service worker keeps for the popup, with what of
// each asset its issuer has frozen for this wallet (`frozen`: held leaves of a supervised
// asset whose landing the node shows frozen or the asset paused, and the on-chain coins the
// library counts frozen). While it holds a leaf of a supervised asset it reads its coins on
// every tick, so a freeze or a lift shows within a tick.
//
// At care's pace, in either mode, it reads the operator's equivocation bond (`bond`: once
// the wallet has seen it bonded, the library requires it from then on, and refuses a
// receive or a swap while it is missing or in notice) and runs `watch_bond`, which checks
// the wallet's evidence against the chain and the mempool and sends the slash itself
// should the operator key have signed twice under one salt. Both are kept for developer
// mode (`status`: `bond`, `lastWatch`); nothing is said while the bond stands.
//
// What the wallet does by itself, in either mode, is the library's `care`, run once after
// the wallet opens and after a sync or a tick of the schedule at most every ten minutes
// (`careDue`): it takes up every open claim named for one of the wallet's receive keys
// (`scan`: the kit wallet's next receive index and 20 more, which the service worker
// keeps current), cancels each refresh plan whose coin has moved, plans a coin of a round
// once its first step could run within ten days, and asks a round's refresh for a coin no
// round made once that refresh could run within ten days. A claim taken up counts in the
// balance like any leaf. Each run is reported as `leafCared` and kept for developer mode
// (`status`).
//
// A planned coin is paid out of round by no wallet, so every command a person or a site
// starts (`run` with `paying`) is asked through `payThrough`: a refusal of kind `planned`
// gives the coins the library names up in the next round (`plan_release`), syncs every
// 15 s until that round has freed them, and asks the same command again. The host carries
// that wait itself, so it outlives the service worker; while it waits, `status` names what
// is released (`releasing`) and `leafReleasing` is sent.
//
// Messages (scope 'leaf'), answered { ok, value } or { ok: false, error: { kind, message } }:
//   'status'                                -> { open, lastSync, lastError, schedule, ..., diag }
//        (`diag`: what a capture of a held-up wallet needs, see diag())
//   'start' { mnemonic, config?, nodePassword? } -> opens the wallet of that mnemonic
//        (created against `config` when this browser holds none); answers { created, info? }
//   'run'   { command, args, paying?, person?, prompt?, keep?, from? } -> the library's { result,
//        start }; with `paying`, a command the planned coins cover is made through the next round,
//        a person's command (a read only with `person`, or while the popup holds the upkeep);
//        with `prompt`, a read a person waits on, run before the host's own work; with `keep`, an
//        outside read never refused as busy; `from`, where the service worker asked it, kept with
//        the command for the slow and dropped lines and `diag`
//   'sync'                                  -> runs sync now (events as on the schedule)
//   'takeIn' { asset, since, ms? }          -> reads the mailbox until a coin of `asset` has
//        arrived since `since` (ms), or `ms` (45 s) have passed: { arrived }
//   'watch' { takes, tickMs? }              -> the takes to sync for every tickMs while
//        their forfeits wait on the wallet; each change of one is sent as `leafTake`
//   'scan'  { scan }                        -> the receive keys `care` looks for claims under
//   'care'                                  -> runs `care` now, whenever it last ran
//   'watchBond'                             -> reads the bond and runs `watch_bond` now
//   'homeQuote'                             -> every coin's way home quoted, while or whenever:
//        { quotes: [{ coin, quote }], channels: [coin], refused: [{ coin, error }] }
//   'takeHome' { quote }                    -> what homeQuote quoted, sent home on the fees shown:
//        { started, refused, kept }. `status` carries `home`: { unreachable, offer, onWay }
//   'stop'                                  -> closes the wallet and stops the schedule
//   'defaults' { on, quietUntil? }          -> default mode on the pinned operator, or not:
//        while on, coins that land at the wallet's address on the chain are boarded by
//        themselves (vendor/default-arca.js, never before `quietUntil`, when the kit wallet's
//        own payment may still be spending them), and the mailbox is read every few seconds
//        while nothing is asked, so a payment to the receive code shows at once
//   'inUse' { on }                          -> whether the popup is open: while it is, and the
//        wallet was used, opened or paid within three minutes, channels are read fast
//   'holdReads' { ms }                      -> no channel read for `ms` (0 lets them go on): while
//        a person reviews a payment, so it never waits behind one
//
// Channels: in developer mode `care` runs with `channels`, so the library opens a channel leaf in
// each asset the operator makes them of, reads it and folds its credit by itself; default mode
// keeps its money in coins, opens none and closes each it holds at the next round
// (`closeChannels`). While the wallet holds a channel, a payment from
// another wallet's channel into this one is final for this wallet at once, with no round: the
// host reads the channels (`channel_sync`) every 300 ms while the popup is open and the wallet in
// use, else every 5 s, never while another command runs, and reports the balance as soon as a
// channel's credit grows (`leafArrived`, kind 'channel'). Whenever the channels a payer can pay
// change, `channelsChanged` is sent, and the receive code is made again to name them.
// The library runs one command at a time, and the host keeps the line in front of it
// (src/leaf-queue.js): a person's commands first, then what a person started waits on (`prompt`),
// then the host's own work (its scheduled pass, every sync, the mailbox and channel reads), then
// what the rest of the wallet asks; fairly, so that each lower priority with work waiting gets its
// turn after three commands of higher ones, whatever a caller asks. The wallet's own work steps
// aside for a person's commands for at most STEP_ASIDE_MOST_MS at a stretch, and a sync joined by a
// caller of a higher priority goes at that priority for its remaining steps. Every pass ends: it waits only for the one command running, and
// stops at its bound (PASS_MOST_COMMANDS, PASS_MOST_MS), checked between two steps, two whole boards
// and two keys, saying where. A read the rest of the wallet asks shares the answer of the same read
// waiting, and is refused as busy once it has waited OUTSIDE_READ_WAIT_MOST_MS unless its caller
// keeps it, so the line stays bounded however often it is asked. A person's command and the host's
// own are never shared and never refused as busy.
// The mnemonic is handed to the worker and not kept here.

import { inFlight, nextAskMs, requestWaits, catchUpWait, catchUpAfterSync, catchUpHeld, catchUpAttempt, catchUpGate, catchUpSyncIn, readUntil, syncDecision, careDue, careSummary, careArgs, channelsToClose, payThrough, CARE_EVERY_MS, RELEASE_WAIT_MS, laterMode,
  channelPollMs, channelArrivals, payableChannels, releaseDone, ROUND_POLL_MS } from './src/leaf-schedule.js';
import { createBringHost, createMoveLedger } from './vendor/trade-chain.js';
import { frozenAtoms, holdingRefusal } from './src/leaf-profiles.js';
import { redoingAtoms, settleMinutesOf } from './vendor/default-arca.js';
import { boardCandidates, boardAll, boardSpent, CLAIMS_EVERY_MS, vestingLots, vestedOpen } from './vendor/default-arca.js';
import { homeCoins, unreachableOf, homeQuote, homeTake, homeUnderWay } from './vendor/default-arca.js';
import { createQueue, PERSON, PROMPT, SITE, PASS, UPKEEP } from './src/leaf-queue.js';
import { LEAF_PAUSE_URL } from './src/config.js';

const TICK_MS = 60_000;
let worker = null;
let next = 1;
const pending = new Map();
let failed = null;
const S = { open: false, fp: null, timer: null, heldFor: null, schedule: null, coins: [], participations: [], lastSync: null, lastError: null, tickMs: TICK_MS,
  watch: new Set(), watchMs: 3000, seen: new Map(), scan: null, careAt: null, careMs: CARE_EVERY_MS, lastCare: null, releasing: null, bond: null, lastWatch: null,
  claimsAt: null, vesting: null, defaultMode: false, defaultModeAt: -1, quietUntil: 0, lastAsked: 0, info: null, boardRefused: new Map(), lastBoard: null, mailTimer: null,
  channels: [], chanTimer: null, visible: false, inUseAt: 0, channelIn: 0, holdUntil: 0, running: 0, upkeepHoldUntil: 0,
  // For the trade composer: the last balance read, how many starts are under way, whether the wallet
  // has synced since it opened, and whether upkeep's boards wait for a trade's move.
  balance: null, starting: 0, syncedOnce: false, upkeepLater: false };

function errorOf(e) {
  if (e && typeof e === 'object' && e.message) {
    const out = { kind: e.kind || 'error', message: e.message, code: e.code, status: e.status };
    // A payment the planned coins would cover: their asset, and which to give up.
    if (e.asset) out.asset = e.asset;
    if (Array.isArray(e.release)) out.release = e.release;
    // A payment a channel's side would cover (`in_channel`): the most it can pay then, and its fee.
    if (e.most != null) out.most = String(e.most);
    if (e.fee != null) out.fee = String(e.fee);
    return out;
  }
  return { kind: 'error', message: String(e) };
}

// The commands, one in the worker at a time, the person's first (src/leaf-queue.js). A command
// that has not answered within its command deadline is taken for a hung library: the worker is ended and every
// command waiting fails at once, so a hung call costs one refusal instead of the session; the wallet
// opens again at the next request (the service worker's ensureRunning).

const Q = createQueue({
  send: (op, args) => {
    if (args.hostGeneration !== walletGeneration) throw walletStopped();
    // A command its caller may call off while it waits in line (a trade's board): asked here, the
    // last moment before the library has it. `io`: nothing was sent, the move reads again.
    const { unless, ...sent } = args;
    if (unless && unless()) throw { kind: 'io', message: 'called off before it was sent' };
    if (op === 'deferred') {
      if (args.generation !== walletGeneration || !S.open) return null;
      return post('run', { command: args.command, args: { budget_ms: DEPOSIT_SLICE_MS } });
    }
    return post(op, sent);
  },
  hungAfter: commandDeadline,
  onCommand: ({ phase, command, ms }) => console.info(`[leaves] ${phase} ${command}${phase === 'end' ? ` ${ms} ms` : ''}`),
  onHung: ({ op, args, ms }) => {
    console.warn(`[leaves] the library did not answer ${op === 'run' ? args.command : op} in ${Math.round(ms / 1000)} s: the leaf wallet is started again`);
    restartWorker(workerRefusal(op, args));
  },
  // Every command over ten seconds is named, with what it waited behind: the one long command that
  // holds every other can then be told.
  onSlow: ({ op, args, prio, ms, waited, from }) => console.info(`[leaves] slow ${op === 'run' ? args.command : op} ${ms} ms${prio >= PROMPT ? ' (asked by a person)' : ''}${waited > 1000 ? `, after waiting ${waited} ms` : ''}${from ? ', asked from ' + from : ''}`),
  onDropped: (list) => noteDropped(list),
  onCapped: (c) => noteCapped(c),
});

// Reads the rest of the wallet asked (the service worker: a figure, a trade's follow, a move) that
// waited OUTSIDE_READ_WAIT_MOST_MS behind other work are refused as busy rather than kept: their
// callers ask again, and the line in front of the library stays bounded in time. Said at most once
// a minute, with what was asked most and from where.
const OUTSIDE_READ_WAIT_MOST_MS = 120_000;
const D = { dropped: 0, droppedSaidAt: 0, droppedSince: new Map() };
function noteDropped(list) {
  for (const d of list) {
    D.dropped += d.callers;
    const k = d.command + (d.from ? ' from ' + d.from : '');
    D.droppedSince.set(k, (D.droppedSince.get(k) || 0) + d.callers);
  }
  if (Date.now() - D.droppedSaidAt < 60_000) return;
  const n = [...D.droppedSince.values()].reduce((a, b) => a + b, 0);
  const most = [...D.droppedSince].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k, c]) => `${k} ×${c}`).join(', ');
  console.warn(`[leaves] ${n} upkeep read(s) asked from outside the host were not run: each waited over ${OUTSIDE_READ_WAIT_MOST_MS / 1000} s behind other work (most: ${most})`);
  D.droppedSaidAt = Date.now();
  D.droppedSince = new Map();
}

// A person's reads: at their priority, the same read waiting shares one answer (a site that polls
// one read over and over adds one command to the line, not one per poll), and one caller (`from`)
// has at most PERSON_READS_WAITING_MOST of them waiting; one more is refused at once as busy, which
// the caller sees. They do not make the wallet's own work step aside (`read`): the queue's order
// serves them first, and the pass, the mailbox and the upkeep keep their turns (src/leaf-queue.js).
const PERSON_READS_WAITING_MOST = 16;
const personRead = (from) => ({ read: true, share: true, cap: { key: 'person:' + (from || '-'), most: PERSON_READS_WAITING_MOST, what: 'reads asked by the same caller' }, from });
// A person's other commands (a receive, a payment, a trade): one caller has at most as many waiting,
// and one more is refused at once as busy, which it sees; a caller that asks one after another as
// each is answered never meets the bound.
const personWrite = (from) => ({ cap: { key: 'write:' + (from || '-'), most: PERSON_READS_WAITING_MOST, what: 'commands asked by the same caller' }, from });
// A site's commands the person has not approved (`site`, its origin): at SITE, after the person's own,
// and counted per site whatever line of the wallet asked them: at most SITE_WAITING_MOST of a site's
// commands wait, its reads and its others together; the same read waiting is shared.
const SITE_WAITING_MOST = 16;
const siteCap = (site) => ({ key: 'site:' + site, most: SITE_WAITING_MOST, what: 'commands of this site' });
const siteRead = (site, from) => ({ read: true, share: true, cap: siteCap(site), from: from ? site + ' ' + from : site });
const siteWrite = (site, from) => ({ cap: siteCap(site), from: from ? site + ' ' + from : site });
const C = { capped: 0, saidAt: 0, since: new Map() };
function noteCapped(c) {
  C.capped++;
  const k = c.command + (c.from ? ' from ' + c.from : '');
  C.since.set(k, (C.since.get(k) || 0) + 1);
  if (Date.now() - C.saidAt < 60_000) return;
  const n = [...C.since.values()].reduce((a, b) => a + b, 0);
  const most = [...C.since].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k2, v]) => `${k2} ×${v}`).join(', ');
  console.warn(`[leaves] ${n} read(s) refused as busy: their caller already had ${c.most} waiting (most: ${most})`);
  C.saidAt = Date.now();
  C.since = new Map();
}

// A new host generation: what the one replaced owned is let go of at once. Its release state (its
// own `finally` may no longer clear it), its moves in, their kept answers and their timers; and
// every sleep of its is woken, to see that it is over.
function replaceGeneration() {
  walletGeneration++;
  if (S.releasing) { S.releasing = null; emit('leafReleasing', null); }
  S.upkeepLater = false;
  retireBringer();
  wakeSleepers();
}

function restartWorker(e) {
  replaceGeneration();
  S.syncing = null; S.running = 0;
  S.syncTicket = null; S.syncOnOpen = false;
  startEpoch++; starting = Promise.resolve();
  try { worker && worker.terminate(); } catch {}
  S.channelsHeldUntil = null;
  worker = null;
  for (const p of pending.values()) p.no(workerRefusal(p.op, p.args));
  pending.clear();
  Q.failAll(job => workerRefusal(job.op, job.args));
  S.open = false; S.fp = null; S.tag = null;
  clearTimeout(S.timer); clearTimeout(S.mailTimer); clearTimeout(S.chanTimer);
  ticking = false;
  emit('leafStopped', { why: e.message });
}

function ensureWorker() {
  if (worker && !failed) return;
  worker = new Worker(new URL('./src/leaf-worker.js', import.meta.url), { type: 'module' });
  failed = null;
  worker.onmessage = (ev) => {
    const m = ev.data || {};
    const p = pending.get(m.id);
    if (!p) return;
    pending.delete(m.id);
    if (m.ok) p.ok(m.value); else p.no(m.error || { kind: 'error', message: 'the leaf wallet failed' });
  };
  const owned = worker;
  const crash = (ev) => {
    if (worker !== owned) return;
    console.warn('[leaves] worker failed:', ev?.message);
    restartWorker(workerRefusal());
  };
  worker.onerror = crash;
  worker.onmessageerror = crash;
  // The library's pauses wait on the node route's hold, as the web wallet's do (leaves/worker.js):
  // a setting of the worker, answered at once, not a command of the library's.
  post('pause', { url: LEAF_PAUSE_URL }).catch((e) => console.warn('[leaves] pause:', e && e.message));
}

// The host's own commands (its scheduled pass, the reads that show a payment, a sync's reads) go at
// PASS, before what the rest of the wallet asks (UPKEEP): a pass waits at most for the one command
// running, so it ends. Each command of a pass is counted against its bound (passOver).
const DEPOSIT_SLICE_MS = 100;
let walletGeneration = 0;
const deferLeaf = deferredLeaf({
  current: () => walletGeneration,
  open: () => S.open,
  complete: () => reportBalance(UPKEEP),
  send: (command, generation) => call('deferred', { command, generation }, UPKEEP),
  failed: e => console.warn('[leaves] background upkeep:', e?.message || e),
});

function call(op, args = {}, prio = PASS, opts) {
  // `aside`: the host's own command that is no step of the pass (the reads after a command that moves
  // coins), counted against no pass's bound.
  if (ticking && prio === PASS && !(opts && opts.aside)) { P.commands++; P.last = op === 'run' ? String(args.command) : op; }
  if (opts && opts.unless) args = { ...args, unless: opts.unless };
  return Q.call(op, { ...args, hostGeneration: walletGeneration }, prio, opts);
}
function post(op, args) {
  ensureWorker();
  if (failed) return Promise.reject(failed);
  const id = next++;
  return new Promise((ok, no) => {
    pending.set(id, { ok, no, op, args });
    try { worker.postMessage({ id, op, args }); } catch {
      restartWorker(workerRefusal(op, args));
    }
  });
}

async function fingerprint(text) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('leaf-host/' + String(text).trim()));
  return [...new Uint8Array(d)].map((x) => x.toString(16).padStart(2, '0')).join('');
}

function emit(event, data) {
  // An arrival names the wallet whose host saw it, so the service worker writes it under that one.
  if (event === 'leafArrived') data = { ...data, tag: S.tag || null };
  chrome.runtime.sendMessage({ scope: 'leaf-event', event, data }).catch(() => {});
}

// The leaf wallet's balance, reported to the service worker after anything that can
// change it, which keeps it for the popup's figures and headline (`leafBalance`), with
// what of each asset is frozen by its issuer (both modes show it under the figure).
async function reportBalance(prio = PASS, run = call) {
  const generation = walletGeneration;
  try {
    const b = (await run('run', { command: 'balance' }, prio)).result;
    if (generation === walletGeneration) S.balance = b;
    const frozen = {};
    for (const [a, v] of frozenAtoms(S.coins, b)) frozen[a] = v.toString();
    S.frozenShown = Object.keys(frozen).length > 0;
    // What of each asset a Bitcoin reorganisation took back out of the chain and is being redone.
    const redoing = {};
    for (const c of S.coins || []) if (c && c.asset && redoing[c.asset] === undefined) { const n = redoingAtoms(S.coins, c.asset); if (n > 0n) redoing[c.asset] = n.toString(); }
    // What a board just made spent on the chain, once: the service worker keeps it until its own
    // reading of the chain shows the coins spent (onchainLessBoards).
    const boards = S.newBoards || {};
    S.newBoards = {};
    // What vests later, as `claims` last listed it (null until read: the service worker keeps
    // the last reading meanwhile).
    emit('leafBalance', { balance: b, frozen, redoing, boards, vesting: S.vesting });
  } catch { /* the next change reports it again */ }
}
// Whether the wallet holds a leaf of a supervised asset (one that lands at its key), or
// shows something frozen (a landed coin stays frozen on the chain until a lift).
const SUPERVISED_HELD = new Set(['pending', 'live', 'offered', 'sending', 'given', 'forfeited', 'exiting']);
function holdsSupervised() {
  return !!S.frozenShown || S.coins.some((c) => c.landing && SUPERVISED_HELD.has(c.state));
}
const SCAN_BUSY = /Scan already in progress/;
const READS = new Set(['info', 'address', 'balance', 'coins', 'record', 'boards', 'participations', 'schedule', 'refusals', 'quote', 'board_quote', 'exit_quote', 'send_quote',
  'take_quote', 'order_quote', 'orders', 'plans', 'claims', 'distributions',
  // The trade composer's quotes and reads (vendor/user-trade.js): they move no coin.
  'settle_quote', 'order_fill_resting_quote', 'swap_read', 'swaps', 'offboard_quote', 'offboards',
  'lightning_pay_quote', 'lightning_receive_quote', 'lightning_payments', 'lightning_receives',
  'lightning_receive_ready', 'locks', 'lock_ready', 'coin_places']);

// The takes the service worker asked the host to watch (`watch`): while one waits on
// the wallet (its forfeits not yet handed over), the host syncs every `watchMs`, so
// they go in as soon as the operator builds the round, well inside its forfeit window.
// Each change of a watched take is reported as `leafTake`.
const TAKE_WAITS = new Set(['pending', 'issued']);
function takeWaits() {
  return S.participations.some((p) => S.watch.has(p.participation) && !p.released && TAKE_WAITS.has(String(p.state)));
}
function reportTakes() {
  for (const p of S.participations) {
    if (!S.watch.has(p.participation)) continue;
    const key = `${p.state}/${p.round || ''}/${p.released ? 1 : 0}`;
    if (S.seen.get(p.participation) === key) continue;
    S.seen.set(p.participation, key);
    console.info(`[leaves] take ${p.participation.slice(0, 12)}…: ${p.state}${p.round ? ', round ' + p.round.slice(0, 12) + '…' : ''}${p.released ? ', released' : ''}`);
    emit('leafTake', { take: p.participation, participation: p });
  }
}

// Whether the operator answers, as the library last said (a sync's `unreachable`): while it does
// not, the popup offers to take every coin home (`home`, in either mode).
function noteUnreachable(u) {
  if (u === undefined) return;
  if (!!u !== !!S.unreachable) console.info(u ? '[leaves] the operator cannot be reached: ' + u.why : '[leaves] the operator answers again');
  S.unreachable = u ? { ...u, since: (S.unreachable && S.unreachable.since) || Date.now() } : null;
}

// Every coin home, from the wallet's record and the chain alone (vendor/default-arca.js homeQuote
// and homeTake, the web wallet's): each coin quoted by the library, each exit broadcast only on the
// fees shown. What was sent, and when, is kept for each wallet in this document's storage.
const homeKey = () => 'ext.leaves.home.' + S.fp;
function homeKept() { try { return JSON.parse(localStorage.getItem(homeKey()) || '{}') || {}; } catch { return {}; } }
function keepHome(m) { try { localStorage.setItem(homeKey(), JSON.stringify(m)); } catch {} }
// Every step of taking the coins home is the person's: they asked for the quote and for the exits.
const result = async (command, args) => (await runCommand(command, args, PERSON, READS.has(command) ? personRead('home') : undefined)).result;
function homeState() {
  const kept = homeKept();
  const way = homeUnderWay(S.coins, kept, !!S.unreachable);
  if (S.coins.length && Object.keys(way.kept).length !== Object.keys(kept).length) keepHome(way.kept);
  const offer = S.unreachable ? homeCoins(S.coins).map((c) => ({ leaf_id: c.leaf_id, asset: c.asset, value: String(c.value ?? '') })) : [];
  return { unreachable: S.unreachable, offer, onWay: way.list };
}
// The quote is made from a reading of the coins and the channels made now, never from an older one:
// a refusal of either is the answer the person sees.
async function quoteHome() {
  const channels = ((await result('channels', {})) || []).map((c) => c && c.leaf_id);
  S.coins = (await result('coins', {})) || [];
  return await homeQuote(result, S.coins, channels);
}
async function takeHome(q) {
  const r = await homeTake(result, q, { log: (l) => console.info(l) });
  keepHome({ ...homeKept(), ...r.kept });
  // What the exits left, read for the person: a refusal here leaves only the figures to a later read.
  try { S.coins = (await result('coins', {})) || []; } catch {}
  await reportBalance(PERSON);
  plan(1000);
  return r;
}

// Every coin the library takes in, by whichever read: the service worker told, and the asset kept
// with when, for takeIn.
// `refusals`: false for a sync's own mailbox, whose refusals the sync's answer handles whole.
function arrivals(mailbox, refusals = true) {
  for (const c of (Array.isArray(mailbox && mailbox.accepted) ? mailbox.accepted : [])) {
    S.arrived = [...(S.arrived || []).slice(-49), { asset: String(c.asset || '').toLowerCase(), at: Date.now() }];
    emit('leafArrived', { leaf_id: c.leaf_id, asset: c.asset, value: String(c.value ?? ''), kind: c.kind });
  }
  if (refusals) noteCatchUp(mailbox);
}

// A coin paid to a code another store of the phrase handed out waits for the library's catch-up
// (src/leaf-schedule.js catchUpWait): the host keeps its leaf id and syncs once the catch-up is
// open, until the wallet holds it. A refusal read between two ticks only ever brings the next
// tick forward: the schedule's own sync, what is moving, care, boards and claims keep their times.
function noteCatchUp(mailbox) {
  const before = S.catchUp ? S.catchUp.pending.length : 0;
  setCatchUp(catchUpWait(S.catchUp, { mailbox, now: Date.now() }));
  if ((S.catchUp ? S.catchUp.pending.length : 0) > before) {
    const ms = catchUpSyncIn(S.catchUp, { now: Date.now(), libNow: libNow(), openAt: S.catchUpOpenAt });
    console.info(`[leaves] a payment to a code another wallet of the phrase handed out: the catch-up that takes it in runs in about ${Math.round(ms / 1000)} s`);
    planEarlier(ms);
  }
}
// The wait, replaced (and kept); a wait that ends with coins still out says so.
function setCatchUp(w) {
  const was = S.catchUp;
  S.catchUp = w;
  if (JSON.stringify(was) !== JSON.stringify(w)) keepCatchUp();
  if (was && !w && was.pending.length) {
    console.info(`[leaves] the wait for the catch-up ends with ${was.pending.length} coin(s) not found after ${was.tries} catch-up(s); the library's own catch-ups and daily sync still look for them`);
  }
}
// The coins of the wait the wallet now holds: each said as an arrival, as a mailbox's coin is.
function caughtIn(arrived) {
  for (const c of arrived) {
    S.arrived = [...(S.arrived || []).slice(-49), { asset: String(c.asset || '').toLowerCase(), at: Date.now() }];
    emit('leafArrived', c);
  }
  if (arrived.length) console.info(`[leaves] ${arrived.length} coin(s) paid to another wallet's code taken in by the catch-up`);
}
// The library's median time now, from its last schedule read, counted on at one second a second.
function libNow() {
  const n = S.schedule && S.schedule.now;
  return typeof n === 'number' ? n + Math.floor((Date.now() - (S.scheduleAt || Date.now())) / 1000) : null;
}
async function readSchedule() {
  S.schedule = (await call('run', { command: 'schedule' })).result;
  S.scheduleAt = Date.now();
  return S.schedule;
}
// The wait and when the library's catch-up is open next, kept for each wallet in this document's
// storage: a wallet locked and opened again, or a document started again, goes on waiting for the
// coins it was refused, and one opened again soon after a catch-up knows the library runs none yet.
const catchUpKey = () => 'ext.leaves.catchUp.' + S.fp;
function keepCatchUp() {
  if (!S.fp) return;
  try { localStorage.setItem(catchUpKey(), JSON.stringify({ wait: S.catchUp || null, openAt: S.catchUpOpenAt ?? null })); } catch {}
}
function keptCatchUp() {
  let v = null;
  try { v = JSON.parse(localStorage.getItem(catchUpKey()) || 'null'); } catch {}
  const w = v && v.wait && Array.isArray(v.wait.pending) ? v.wait : null;
  return { wait: w, openAt: v && typeof v.openAt === 'number' ? v.openAt : null };
}

// One sync at a time: a caller asking while one is under way joins it. The sync goes at the highest
// priority of the callers waiting on it (PASS at least, the host's own work): a person or a payment's
// release that joins a sync of the wallet's own carries their priority into its remaining steps,
// the command it waits on in the queue included (src/leaf-queue.js raise). One already running
// cannot be cut short.
async function sync(by, prio = UPKEEP, args = {}) {
  const want = Math.max(prio, PASS);
  if (S.syncing) { raiseSync(want); return await S.syncing; }
  S.syncPrio = want; S.syncTicket = null;
  const p = S.syncing = syncOnce(by, args);
  try { return await p; } finally { if (S.syncing === p) S.syncing = null; }
}
function raiseSync(prio) {
  if (!S.syncing || !(prio > S.syncPrio)) return;
  S.syncPrio = prio;
  if (S.syncTicket) Q.raise(S.syncTicket, prio);
}
// One command of the sync under way, at the sync's priority when it is asked, raised while it waits.
async function syncStep(op, args) {
  const ticket = {};
  S.syncTicket = ticket;
  try { return await call(op, args, S.syncPrio, { ticket }); } finally { if (S.syncTicket === ticket) S.syncTicket = null; }
}
async function syncOnce(by, args) {
  const t0 = Date.now();
  const generation = walletGeneration;
  const check = () => { if (generation !== walletGeneration) throw walletStopped(); };
  const step = async (op, args) => { check(); const value = await syncStep(op, args); check(); return value; };
  let v;
  // Every sync is an attempt at the catch-up a wait holds, one that throws too.
  try { v = await slicedSync(step, args, () => generation === walletGeneration); } catch (e) { check(); S.syncedOnce = true; setCatchUp(catchUpAttempt(S.catchUp, Date.now())); throw e; }
  check();
  if (args.deposits === false) deferLeaf('deposits', generation);
  S.lastSyncValue = v;
  S.mailReadAt = S.mailReadEnd = Date.now();   // a sync reads the mailbox
  const r = (v && v.result) || {};
  // A slow sync names its slowest steps (the library's cost_by_step): what to make faster.
  if (Date.now() - t0 > 10_000) {
    const steps = Object.entries(r.cost_by_step || {}).map(([k, c]) => [k, Number((c && c.ms) ?? c) || 0]).filter(([, ms]) => ms >= 500)
      .sort((a, b) => b[1] - a[1]).slice(0, 5).map(([k, ms]) => `${k} ${ms} ms`).join(', ');
    console.info(`[leaves] sync (${by}) took ${Date.now() - t0} ms${steps ? ': ' + steps : ''}`);
  }
  S.heldFor = null;
  S.lastSync = { at: Date.now(), by };
  console.info(`[leaves] sync (${by}): mailbox accepted ${((r.mailbox && r.mailbox.accepted) || []).length}`);
  // The library's catch-up with the phrase's other wallets (at most every ten minutes): coins they
  // made taken in, coins of this store they gave up dropped.
  const cu = r.caught_up;
  if (cu && cu.error) console.info(`[leaves] catch up: ${cu.error}`);
  else if (cu && ((cu.restored || []).length || (cu.given_elsewhere || []).length)) {
    console.info(`[leaves] caught up: ${(cu.restored || []).length} coin(s) taken in, ${(cu.given_elsewhere || []).length} given up by another wallet of the phrase`);
  }
  arrivals(r.mailbox, false);
  // The coins of the phrase this sync refused or its catch-up restored (both, in one sync), and
  // when the library's catch-up is open next.
  S.catchUpOpenAt = catchUpGate(S.catchUpOpenAt, r, libNow());
  keepCatchUp();
  const a = catchUpAfterSync(S.catchUp, { sync: r, now: Date.now() });
  setCatchUp(a.wait);
  caughtIn(a.arrived);
  noteUnreachable(unreachableOf(r, 'sync'));
  try {
    // The sync's own reads, at its priority: a person's sync (a payment's release) is read for them.
    S.coins = (await step('run', { command: 'coins' })).result || [];
    S.participations = (await step('run', { command: 'participations' })).result || [];
    const h = catchUpHeld(S.catchUp, S.coins, Date.now());
    setCatchUp(h.wait);
    caughtIn(h.arrived);
  } catch { /* the next tick reads them again */ }
  check();
  reportTakes();
  await readChannels(S.syncPrio, (op, a) => step(op, a));
  check();
  emit('leafSynced', { by, mailbox: r.mailbox || null });
  await reportBalance(S.syncPrio, (op, a) => step(op, a));
  check();
  S.syncedOnce = true;
  return v;
}

// One sync answers every caller asking within SYNC_SHARED_MS of its end, and those asking while it
// runs; a caller asking while a person waits on a quote or a confirmation waits until they are done
// (at most the hold's own bound).
// A sync a person asks for (a site's, the developer page's) runs at once at their priority, its reads
// too; one asked otherwise waits for a person at most SYNC_WAITS_MOST_MS, so no stream of persons'
// commands keeps it back for good.
const SYNC_SHARED_MS = 10_000;
const SYNC_WAITS_MOST_MS = 60_000;
async function syncForCaller(paying, person = false, site = false) {
  const generation = walletGeneration;
  if (!person) {
    const until = Date.now() + SYNC_WAITS_MOST_MS;
    while (stepAside() && Date.now() < until) await new Promise((r) => setTimeout(r, 500));
  }
  if (generation !== walletGeneration) throw walletStopped();
  const prio = !person ? UPKEEP : site ? SITE : PERSON;
  if (S.syncing) { raiseSync(Math.max(prio, PASS)); return await S.syncing; }
  if (S.lastSyncValue && S.lastSync && Date.now() - S.lastSync.at < SYNC_SHARED_MS) return S.lastSyncValue;
  return await sync(site ? 'asked by a site' : person ? 'asked by a person' : paying ? 'asked by a trade' : 'asked', prio);
}

// The wallet's channels as the library holds them (asking nothing of the operator). When those a
// payer can pay change, `channelsChanged` is sent: the receive code is made again, to name them.
async function readChannels(prio = PASS, run = call) {
  const was = JSON.stringify(payableChannels(S.channels));
  try { S.channels = (await run('run', { command: 'channels' }, prio)).result || []; } catch { return; }
  const now = payableChannels(S.channels);
  if (JSON.stringify(now) !== was) {
    console.info(`[leaves] channels a payer can pay: ${Object.keys(now).length ? Object.entries(now).map(([a, l]) => a.slice(0, 8) + ' ' + String(l).slice(0, 12)).join(', ') : 'none'}`);
    emit('channelsChanged', { channels: now });
  }
}

// ---- default mode: a payment into a channel shows at once ----
// While the wallet holds a live channel, its channels are read from the operator (`channel_sync`,
// one short command) at channelPollMs's pace, never while another command of the wallet runs nor
// while the reads are held; a channel that was paid reports the balance at once.
function watchChannels() {
  clearTimeout(S.chanTimer);
  if (!S.open || !S.defaultMode) return;
  const usedAt = Math.max(S.lastAsked || 0, S.inUseAt || 0, S.channelIn || 0);
  S.chanTimer = setTimeout(async () => {
    if (!ticking && !Q.running()) await readChannelsNow();
    watchChannels();
  }, channelPollMs({ visible: S.visible, usedAt, now: Date.now() }));
}
// One read of the channels, when the wallet holds a live one and nobody is reviewing a payment or
// waiting on the library; also between two commands of the scheduled pass (readsBetween).
async function readChannelsNow() {
  const live = (S.channels || []).some((c) => c && c.coin_state === 'live');
  if (!(live && S.open && S.defaultMode && !(Date.now() < (S.holdUntil || 0)) && !stepAside())) return;
  S.chanReadAt = Date.now();
  try {
    const before = S.channels || [];
    const after = (await call('run', { command: 'channel_sync', args: {} })).result;
    if (Array.isArray(after)) S.channels = after.map((c) => ({ ...(before.find((x) => x.leaf_id === c.leaf_id) || {}), ...c }));
    const came = channelArrivals(before, S.channels);
    if (came.length) {
      S.channelIn = Date.now();
      await reportBalance();
      for (const a of came) {
        console.info(`[leaves] channel ${String(a.leaf_id).slice(0, 12)} paid ${a.atoms} of ${String(a.asset).slice(0, 8)}`);
        emit('leafArrived', { leaf_id: a.leaf_id, asset: a.asset, value: String(a.atoms), kind: 'channel' });
      }
    }
  } catch { /* the next read tries again */ }
}

// While a payment closes a channel to spend its side (payThrough's `in_channel`), care leaves
// channels alone, so it never puts half of the side just freed back into a channel.
const channelsHeld = () => S.channelsHeldUntil != null && Date.now() < S.channelsHeldUntil;
// Default mode keeps no channel (the web wallet's docs/DEFAULT_MODE.md): each live channel coin is
// given up in the next round for a plain coin of the wallet's side, once (one a participation
// already holds is left alone). A wallet that opened channels before keeps nothing on a side that a
// trade, a swap or a payment in the tree cannot spend.
async function closeChannels() {
  let chans = S.channels || [];
  try { chans = (await call('run', { command: 'channels' })).result || chans; } catch { /* the last reading */ }
  const ids = channelsToClose(chans, S.coins);
  if (!ids.length) return;
  try {
    const q = (await call('run', { command: 'quote', args: { leaves: ids } })).result;
    await call('run', { command: 'participate', args: { leaves: ids, shown: q && q.coins } });
    console.info(`[leaves] closing ${ids.length} channel(s) into coins at the next round`);
    try { S.coins = (await call('run', { command: 'coins' })).result || S.coins; } catch { /* the next sync reads them */ }
    await readChannels();
  } catch (e) { console.warn('[leaves] closing channels:', (e && e.message) || e); }
}

// `care`, when it is due (or `force`d): the wallet's own upkeep, with no prompt.
async function careIfDue(force = false) {
  if (!S.open || (!force && !careDue(S.careAt, Date.now(), S.careMs))) return null;
  S.careAt = Date.now();
  try {
    // Default mode keeps its money in coins: care opens and folds no channel there, and so does no
    // care while a payment closes one to spend its side (`channelsHeldUntil`).
    const v = (await call('run', { command: 'care', args: careArgs(S.scan, { channels: !S.defaultMode && !channelsHeld() }) })).result;
    const sum = careSummary(v);
    S.lastCare = { at: Date.now(), value: v, summary: sum };
    console.info(`[leaves] care: ${sum.taken} claim(s) taken up, ${sum.planned} plan(s) signed, ${sum.cancelled} cancelled, ${sum.refreshing} sent to a round, ${sum.later} not yet near`);
    // What care did with the channels: opened one (into the next round), folded credit.
    const ch = (v && v.channels) || {};
    const chMoved = ((ch.folded || []).length + (ch.opened || []).filter((o) => o && o.participation).length) > 0;
    if ((ch.opened || []).length || (ch.folded || []).length) console.info(`[leaves] care: channels ${(ch.opened || []).length} opened, ${(ch.folded || []).length} folded`);
    if (sum.taken || sum.planned || sum.cancelled || sum.refreshing || chMoved) {
      try {
        S.coins = (await call('run', { command: 'coins' })).result || [];
        S.participations = (await call('run', { command: 'participations' })).result || [];
      } catch { /* the next sync reads them */ }
      await readChannels();
      await reportBalance();
    }
    if (S.defaultMode && !channelsHeld()) await closeChannels();
    // A claim taken up arrives as any coin does: the asset is its coin's.
    for (const c of (v && Array.isArray(v.claims) ? v.claims : [])) {
      if (!c || !c.taken_up || c.error) continue;
      const coin = S.coins.find((x) => x.leaf_id === c.leaf_id);
      emit('leafArrived', { leaf_id: c.leaf_id, asset: coin ? coin.asset : null, value: String(c.value ?? ''), kind: 'claim' });
    }
  } catch (e) {
    S.lastCare = { at: Date.now(), error: errorOf(e) };
    console.warn('[leaves] care failed:', S.lastCare.error.message);
  }
  emit('leafCared', S.lastCare);
  // The bond's watch reads the chain for a while: a person waiting goes first, and it runs at a
  // later pass.
  await readsBetween();
  if (yieldNow()) { S.bondLater = true; return S.lastCare; }
  step('claims and bond');
  await claimsIfDue(true);
  await watchBond();
  return S.lastCare;
}

// What vests later (vendor/default-arca.js vestingLots): the library's `claims`, the only answer
// that gives a vesting claim's asset and value, read after each care and at most every
// CLAIMS_EVERY_MS besides, in either mode, and reported with the balance. A claim whose date has
// passed that care has not taken up yet has care run at once.
async function claimsIfDue(force = false) {
  if (!S.open) return;
  if (!force && S.claimsAt != null && Date.now() - S.claimsAt < CLAIMS_EVERY_MS) return;
  S.claimsAt = Date.now();
  try {
    const v = (await call('run', { command: 'claims', args: S.scan ? { scan: S.scan } : {} })).result;
    const lots = vestingLots(v);
    const changed = JSON.stringify(lots) !== JSON.stringify(S.vesting);
    S.vesting = lots;
    if (vestedOpen(v)) S.careAt = null;
    if (changed) await reportBalance();
  } catch (e) { console.warn('[leaves] claims:', (e && e.message) || e); }
}

// The operator's bond, read (which engages the library's ratchet) and watched.
async function watchBond() {
  try { S.bond = (await call('run', { command: 'bond' })).result; } catch (e) { S.bond = { error: errorOf(e) }; }
  try { S.lastWatch = { at: Date.now(), value: (await call('run', { command: 'watch_bond', args: {} })).result }; }
  catch (e) { S.lastWatch = { at: Date.now(), error: errorOf(e) }; }
  const w = S.lastWatch.value || {};
  console.info(`[leaves] bond: ${S.bond && (S.bond.state || (S.bond.error && S.bond.error.message))}; watch: ${(w.slashed || []).length} slash(es)${S.lastWatch.error ? ', ' + S.lastWatch.error.message : ''}`);
  return { bond: S.bond, lastWatch: S.lastWatch };
}

function plan(ms) {
  clearTimeout(S.timer);
  if (!S.open) return;
  S.timerAt = Date.now() + ms;
  S.timer = setTimeout(() => { tick().catch(() => {}); }, ms);
}
// The next tick no later than `ms` from now, never later than it was planned: a pass under way
// plans its own next one when it ends.
function planEarlier(ms) {
  if (!S.open || ticking) return;
  if (S.timer && typeof S.timerAt === 'number' && S.timerAt <= Date.now() + ms) return;
  plan(Math.max(0, ms));
}


// ---- default mode: coins on the chain go into the tree, payments show in seconds ----
const MAILBOX_POLL_MS = 10_000;
const MAILBOX_QUIET_MS = 20_000;
// A payment another service says it made to the receive code (the faucet's): how long the host
// reads the mailbox for it, and how often, before the popup says it is still on its way.
const TAKE_IN_MS = 45_000;
const TAKE_IN_EVERY_MS = 2_000;

// The faucet answers once its coin is in the wallet's mailbox, so `mailbox` (a read of seconds)
// takes it in, never a whole sync, which can sit in a round for a minute or more. It waits only
// for the library's command already running; meanwhile the wallet's own mailbox and channel reads
// stay off (lastAsked). It reads again every TAKE_IN_EVERY_MS until a coin of `asset` has arrived
// since `since` (by this read or any other, a sync's included) or `ms` have passed; then the
// balance is reported, so the figure holds the coin before the popup says Received.
// -> { arrived }.
async function takeIn({ asset, since = 0, ms = TAKE_IN_MS } = {}) {
  const hex = String(asset || '').toLowerCase();
  const came = () => (S.arrived || []).some((a) => a.asset === hex && a.at >= Number(since || 0));
  const arrived = await readUntil({ came, ms: Number(ms || TAKE_IN_MS), every: TAKE_IN_EVERY_MS, read: async () => {
    noteAsked();
    const t0 = Date.now();
    try { arrivals((await call('run', { command: 'mailbox' }, PROMPT)).result); } catch (e) { console.warn('[leaves] mailbox read:', e && e.message); }
    if (Date.now() - t0 > 2000) console.info(`[leaves] mailbox read: ${Date.now() - t0} ms`);
  } });
  if (arrived) await reportBalance(PROMPT);
  return { arrived };
}

// Each asset the operator serves, held at the phrase's keys on the chain at least at its
// smallest leaf, is boarded whole less its fee (vendor/default-arca.js boardAll: the fee the
// library quoted for that very board, in the asset boarded). Coins the library refused to
// board are asked again only once they change.
// The leaf wallet finds its on-chain coins by a gap of 20 unused keys past the last key it handed
// out or saw holding an UNSPENT coin, where the kit wallet finds them by a gap past the last key
// with any history: a coin at a key past the leaf wallet's window (keys used and spent before it
// looked) is shown in the balance and never boarded. So the leaf wallet is handed keys (`address`,
// each the next key) until its window covers every key the kit wallet handed out (`S.scan`, the
// receive index and 20 more), once per key, remembered per wallet in this document's storage.
// `inPass`: false for a trade's move, which is no step of the pass and never gives way to itself.
async function coverReceiveKeys({ inPass = true, stop = null } = {}) {
  const want = Number(S.scan || 0) - 20;
  if (!(want > 0) || !S.fp) return 0;
  const key = 'ext.leaves.window.' + S.fp;
  let had = 0;
  try { had = Number(localStorage.getItem(key) || 0); } catch {}
  let n = 0;
  const generation = walletGeneration;
  if (inPass) step('boards: handing the leaf wallet its keys');
  try {
    for (let i = had; i < want; i++) {
      // One key a command: a person, the mailbox and the pass's bound are looked at between two.
      if (n && inPass) await giveWay();
      if (generation !== walletGeneration || (stop && stop())) break;
      try { await call('run', { command: 'address' }, inPass ? PASS : PROMPT); } catch (e) { console.warn('[leaves] handing the leaf wallet its keys:', e && e.message); break; }
      n++;
      try { localStorage.setItem(key, String(i + 1)); } catch {}
    }
  } finally {
    if (n) console.info(`[leaves] the leaf wallet reads its on-chain coins up to key ${had + n + 20} now (${n} key(s) handed to it${had + n < want ? `, ${want - had - n} still to hand` : ''})`);
  }
  if (inPass) step('boards');
  return n;
}

async function boardArrivals() {
  if (!S.open || !S.defaultMode || Date.now() < S.quietUntil) return;
  // A trade is moving money in: the boards wait for it.
  if (bringer && bringer.generation === walletGeneration && bringer.host.bringing()) { S.upkeepLater = true; return; }
  S.upkeepLater = false;
  if (!S.info) { try { S.info = (await call('run', { command: 'info' })).result; } catch { return; } }
  await coverReceiveKeys();
  let balance;
  try { balance = (await call('run', { command: 'balance' })).result; } catch { return; }
  let boarded = false, n = 0;
  try {
    for (const c of boardCandidates(balance, S.info)) {
      if (S.boardRefused.get(c.asset) === String(c.onchain)) continue;
      // Between two whole boards (never inside one: its quotes, the board and the reads after it go
      // together), a person, the mailbox and the pass's bound are looked at.
      if (n++) await giveWay();
      try {
        const v = await boardAll(async (cmd, a) => (await runCommand(cmd, a)).result, c);
        if (v) {
          boarded = true; S.lastBoard = { at: Date.now(), asset: c.asset, value: v };
          if (v.spent) (S.newBoards || (S.newBoards = {}))[c.asset] = boardSpent(c.onchain, v.spent, Date.now(), v.txid);
          // Upkeep's move counts in a waiting trade's fees as the trade's own does.
          createMoveLedger({ store: localStorage, tag: () => S.tag }).noteMove(c.asset, v);
          emit('leafArrived', { asset: c.asset, value: String(c.onchain), kind: 'board' });
        }
        else S.boardRefused.set(c.asset, String(c.onchain));
        console.info(`[leaves] board of ${c.asset.slice(0, 8)}: ${v ? 'boarded' : 'nothing to board after the fee'}`);
      } catch (e) {
        S.boardRefused.set(c.asset, String(c.onchain));
        S.lastBoard = { at: Date.now(), asset: c.asset, error: errorOf(e) };
        console.warn(`[leaves] board of ${c.asset.slice(0, 8)} refused: ${e && e.message}`);
      }
    }
  } finally {
    // What was boarded before a stop is reported all the same.
    if (boarded) await reportBalance();
  }
}

// ---- the trade composer's move in and release (vendor/trade-chain.js createBringHost) ----
// One host for each opening of a wallet: after a lock or another wallet its state reads closed and
// stopped, and nothing more is asked of the library for it.
const BRING_ANSWER_MS = 1500;   // how long one poll of a move waits for its end
const BRING_ABANDON_MS = 8000;  // a move nobody asks after for this long: its popup is closed
// An ended move's answer is kept this long, so the same ask repeated does not start it again, and
// of the ended moves at most this many.
const BRING_KEPT_MS = 60_000;
const BRING_KEPT_MOST = 32;
const BRING_WAKE_MS = 500;      // how often a sleeping move looks whether it is over
let bringer = null;
const sleepers = new Set();
const keptTimers = new Set();

// A sleep that ends early once `stop()` says so: looked at every BRING_WAKE_MS, and at once when
// wakeSleepers is called. It leaves no timer behind.
function sleepUnless(ms, { stop } = {}) {
  const over = () => { try { return !!(stop && stop()); } catch { return true; } };
  return new Promise((resolve) => {
    if (over()) { resolve(); return; }
    const until = Date.now() + ms;
    let timer;
    const done = () => { clearTimeout(timer); sleepers.delete(wake); resolve(); };
    const wake = () => { if (over()) done(); };
    const arm = () => { timer = setTimeout(() => { if (over() || Date.now() >= until) done(); else arm(); }, Math.max(0, Math.min(BRING_WAKE_MS, until - Date.now()))); };
    sleepers.add(wake);
    arm();
  });
}
function wakeSleepers() { for (const wake of [...sleepers]) wake(); }

function dropJob(b, id, job) {
  clearTimeout(job.timer);
  keptTimers.delete(job.timer);
  if (b.jobs.get(id) === job) b.jobs.delete(id);
}
// A move that ended, asked after or not: dropped by itself later, the oldest first past the cap.
function keepJob(b, id, job) {
  if (b.jobs.get(id) !== job) return;
  b.jobs.delete(id);
  b.jobs.set(id, job);   // in the order they ended
  job.timer = setTimeout(() => dropJob(b, id, job), BRING_KEPT_MS);
  keptTimers.add(job.timer);
  const ended = [...b.jobs].filter(([, j]) => j.result);
  for (const [k, j] of ended.slice(0, Math.max(0, ended.length - BRING_KEPT_MOST))) dropJob(b, k, j);
}
function retireBringer() {
  if (!bringer) return;
  for (const [id, job] of [...bringer.jobs]) { job.cancelled = true; dropJob(bringer, id, job); }
  bringer = null;
}

function bringHost() {
  if (bringer && bringer.generation === walletGeneration) return bringer;
  const generation = walletGeneration, tag = S.tag;
  const live = () => generation === walletGeneration && S.open;
  const check = () => { if (!live()) throw walletStopped(); };
  const state = { busy: false, bringWaits: 0, bringLocks: new Map(),
    get open() { return live(); }, get stopped() { return !live(); } };
  for (const k of ['info', 'balance', 'coins', 'lastBoard', 'releasing', 'upkeepLater']) {
    Object.defineProperty(state, k, { get: () => (live() ? S[k] : null), set: (v) => { if (live()) S[k] = v; } });
  }
  // Its reads are what a person's trade waits on (PROMPT); what moves coins is the person's.
  // `unless`: a board is not sent once its move was called off, however long it waited in line.
  const runFor = (unless) => async (command, args = {}) => {
    check();
    const read = READS.has(command);
    const v = command === 'sync' ? await sync('asked by a trade', PROMPT)
      : await runCommand(command, args, read ? PROMPT : PERSON,
        read ? personRead('trade') : { ...personWrite('trade'), unless: command === 'board' ? unless : undefined });
    check();
    return v && v.result;
  };
  // One over the shared state for the releases, and one for each move, which knows when that move
  // is called off.
  const run = runFor();
  const make = (unless) => createBringHost({
    state, run: unless ? runFor(unless) : run, sleep: sleepUnless, tag: () => tag, store: localStorage,
    log: (l) => console.info(l),
    dev: () => !S.defaultMode,
    asking: async (f) => { check(); noteAsked(); return await f(); },
    coverReceiveKeys: async () => { check(); if (unless && unless()) return 0; return coverReceiveKeys({ inPass: false, stop: unless }); },
    keepBoard: (asset, rec) => { if (live()) (S.newBoards || (S.newBoards = {}))[asset] = rec; },
    reload: async () => { if (live()) await reportBalance(PROMPT); },
    emit: (event, data) => { if (live()) emit(event, data); },
    onChange: () => { if (live()) emit('leafReleasing', S.releasing); },
    upkeepSoon: (ms) => { if (live()) planEarlier(ms); },
    waitReleased: async (ids) => {
      const until = Date.now() + RELEASE_WAIT_MS;
      for (;;) {
        try { await run('sync'); } catch { check(); }
        let coins = null;
        try { coins = await run('coins'); } catch { check(); }
        if (coins && releaseDone(coins, ids)) return;
        if (Date.now() >= until) throw new Error('the planned coins were not freed in time');
        await sleepUnless(ROUND_POLL_MS, { stop: () => !live() });
        check();
      }
    },
  });
  bringer = { generation, state, make, host: make(), jobs: new Map() };
  return bringer;
}
// One move asked for by the composer, polled by its `id`: -> { done: false } or { done, value }.
async function pollBring({ id, asset, want, until, since }) {
  const b = bringHost();
  // The host's move finds what to board by the operator's `info`, which upkeep may not have read yet.
  if (!S.info) {
    const v = await runCommand('info', {}, PROMPT, personRead('trade'));
    if (b.generation !== walletGeneration) throw walletStopped();
    S.info = v.result;
  }
  if (b.generation !== walletGeneration) throw walletStopped();
  let job = b.jobs.get(id);
  if (!job) {
    job = { seen: Date.now(), cancelled: false, result: null };
    const stop = () => job.cancelled || Date.now() - job.seen > BRING_ABANDON_MS;
    b.jobs.set(id, job);
    job.done = b.make(() => stop() || Date.now() >= Number(until))
      .bringIn(String(asset), { want: BigInt(want || 0), until: Number(until), since: Number(since), stop })
      .then((value) => { job.result = { value }; }, (e) => { job.result = { error: errorOf(e) }; })
      .then(() => keepJob(b, id, job));
  }
  job.seen = Date.now();
  let timer;
  await Promise.race([job.done, new Promise((r) => { timer = setTimeout(r, BRING_ANSWER_MS); })]);
  clearTimeout(timer);
  if (b.generation !== walletGeneration) throw walletStopped();
  job.seen = Date.now();
  if (!job.result) return { done: false };
  // A failure told is forgotten, so asking again tries again.
  if (job.result.error) { dropJob(b, id, job); throw job.result.error; }
  return { done: true, value: job.result.value };
}
function stopBring(id) {
  const b = bringHost();
  const job = b.jobs.get(id);
  if (!job) {
    // Told to stop before the move began (its first ask still reads `info`): it never begins.
    const off = { seen: Date.now(), cancelled: true, result: { value: null }, done: Promise.resolve() };
    b.jobs.set(id, off);
    keepJob(b, id, off);
    return { stopped: false };
  }
  job.cancelled = true;
  wakeSleepers();
  return { stopped: !job.result };
}
// A command that names a wallet (`tag`, `generation`) is never run in another's store.
function sameWallet(args) {
  if (!S.open) throw { kind: 'refused', message: 'the leaf wallet is not open' };
  if (args.tag !== S.tag || !args.generation || args.generation !== S.generation) throw walletStopped();
}
// What the composer's chain hooks read of the leaf wallet.
async function chainFacts(args) {
  if (!S.open) return { open: false, restoring: S.starting > 0 };
  sameWallet(args);
  const generation = walletGeneration;
  const read = async (command) => {
    const v = await runCommand(command, {}, PROMPT, personRead('trade'));
    if (generation !== walletGeneration) throw walletStopped();
    return v.result;
  };
  if (!S.info) S.info = await read('info');
  if (!S.balance) S.balance = await read('balance');
  return { open: true, restoring: !S.syncedOnce, unreachable: !!S.unreachable, balance: S.balance, info: S.info };
}

// Default mode, when REFRESH_RECEIVED is on: every coin received out of round is given up in the operator's next round for
// a coin of the wallet's own (`refresh_received`), which ends what its senders could still do
// with it; at most once every two minutes, and not while the wallet's own payment is under way.
// Until that round is final the coin counts as arriving. Nothing is said unless it goes wrong.
const REFRESH_EVERY_MS = 120_000;
// On: the library gives a coin up only with an operator that takes back a refresh that waits,
// and only as much of each asset as the operator can fund now; a refresh that still waits is
// taken back after two minutes, and a payment or a trade that needs its coins takes it back first.
const REFRESH_RECEIVED = true;
async function refreshReceived() {
  if (!REFRESH_RECEIVED) return;
  if (!reserveRefresh(S, Date.now(), REFRESH_EVERY_MS)) return;
  try {
    const v = await runCommand('refresh_received', {});
    const r = (v && v.result) || {};
    S.lastRefresh = { at: Date.now(), value: r };
    if ((r.refreshed || []).length) { console.info(`[leaves] ${r.refreshed.length} coin(s) received out of round given up in the next round`); await reportBalance(); }
    for (const l of r.left || []) console.info(`[leaves] a received coin left as it is: ${l.why}`);
  } catch (e) {
    S.lastRefresh = { at: Date.now(), error: errorOf(e) };
    console.warn(`[leaves] refreshing what was received: ${e && e.message}`);
  }
}

// The gap between two mailbox reads: MAILBOX_POLL_MS, or twice what the last read took when that
// is longer. A read the operator answers slowly (10 s and more were seen) otherwise kept the
// library busy most of the time with reads that find nothing, and every other command waited.
const mailboxGapMs = () => Math.max(MAILBOX_POLL_MS, 2 * (S.mailCostMs || 0));
const mailboxDue = () => Date.now() - (S.mailReadEnd || 0) >= mailboxGapMs();
function watchMailbox() {
  clearTimeout(S.mailTimer);
  if (!S.open || !S.defaultMode) return;
  S.mailTimer = setTimeout(async () => {
    if (!ticking && mailboxDue()) await readMailboxNow();
    watchMailbox();
  }, Math.max(1000, mailboxGapMs() - (Date.now() - (S.mailReadEnd || 0))));
}
// One read of the mailbox in default mode, when nobody waits on the library; also between two
// commands of the scheduled pass (readsBetween), so a payment to the receive code is not held up
// behind the whole pass.
async function readMailboxNow() {
  if (!(S.open && S.defaultMode && !stepAside() && askedQuiet())) return;
  S.mailReadAt = Date.now();
  try {
    const t0 = Date.now();
    const mb = (await call('run', { command: 'mailbox' })).result;
    S.mailCostMs = Date.now() - t0;
    // Its refusals too: one of a coin paid to another store's code has the host sync for it.
    arrivals(mb);
    if (mb && ((mb.accepted || []).length || (mb.pending || []).length)) await reportBalance();
  } catch { /* the next read tries again */ } finally { S.mailReadEnd = Date.now(); }
}
// Between two commands of the scheduled pass: the reads that show a payment to this wallet, when
// they are due. A pass is several commands, some of them long, and the watchers above wait for it.
async function readsBetween() {
  if (!S.defaultMode) return;
  if (mailboxDue()) await readMailboxNow();
  const usedAt = Math.max(S.lastAsked || 0, S.inUseAt || 0, S.channelIn || 0);
  if (Date.now() - (S.chanReadAt || 0) >= channelPollMs({ visible: S.visible, usedAt, now: Date.now() })) await readChannelsNow();
}

// While a person waits on the wallet (a trade's price, its confirmation: the popup's `holdUpkeep`),
// the wallet's own upkeep starts nothing new: the library answers one command at a time, and a
// sync, a care pass or a bond watch started then held the person's next step for up to a minute.
// The pass runs once the hold ends; a hold lapses by itself after the time it was given.
const upkeepHeld = () => Date.now() < (S.upkeepHoldUntil || 0);

// A person waits on the library (a command of theirs queued or running, or the popup's hold): the
// pass gives way between two of its commands, and takes up the rest at its next tick. One long
// command already running cannot be cut short, so a pass does not start within PERSON_QUIET_MS of
// a person's last command either (a trade's quote asks the library several times, with the
// network between), unless it has been put off for PASS_DEFER_MOST_MS already or a take waits on it.
const PERSON_QUIET_MS = 15_000;
const PASS_DEFER_MOST_MS = 90_000;
const HELD = Symbol('held');

// The wallet's own work (the pass, the mailbox and channel reads, a sync asked by the rest of the
// wallet) steps aside while a person waits on a command of theirs that is not a read, or while the
// popup holds the upkeep, but only for a while: STEP_ASIDE_MOST_MS at a stretch (a hold of the
// popup's, which it lets go when the person's step ends, HOLD_ASIDE_MOST_MS). Past that it takes its
// fair turns in the queue among the person's commands, which still go first, until the person's
// stream pauses. So no stream of a person's or a site's commands keeps a payment to the receive code
// from showing, or the pass from running, for longer than that.
const STEP_ASIDE_MOST_MS = 30_000;
const HOLD_ASIDE_MOST_MS = 180_000;
function stepAside() {
  const held = upkeepHeld(), person = Q.personWaits();
  if (!held && !person) { S.asideSince = 0; S.asideSaid = false; return false; }
  const now = Date.now();
  if (!S.asideSince) S.asideSince = now;
  if (now - S.asideSince < (held ? HOLD_ASIDE_MOST_MS : STEP_ASIDE_MOST_MS)) return true;
  if (!S.asideSaid) {
    S.asideSaid = true;
    console.info(`[leaves] a person's commands have kept the wallet's own work aside for ${Math.round((now - S.asideSince) / 1000)} s: it takes its turns among them from now on`);
  }
  return false;
}
// A person's command that moves coins keeps the mailbox read off for MAILBOX_QUIET_MS after it (a
// payment's next step goes first), but a stream of them for at most STEP_ASIDE_MOST_MS.
function noteAsked() {
  const now = Date.now();
  if (now - (S.lastAsked || 0) > MAILBOX_QUIET_MS) S.askedSince = now;
  S.lastAsked = now;
}
const askedQuiet = () => Date.now() - (S.lastAsked || 0) > MAILBOX_QUIET_MS || Date.now() - (S.askedSince || 0) >= STEP_ASIDE_MOST_MS;
const yieldNow = () => stepAside();

// Every pass ends: at most PASS_MOST_COMMANDS commands of its own and PASS_MOST_MS, checked between
// two of its commands. A pass that reaches its bound stops there, says in which step and command,
// and the next pass takes up the rest a few seconds later (each step keeps its own place: the keys
// handed so far, care's and the bond's times). One command running cannot be cut short; the host's
// HUNG_MS bounds that.
const PASS_MOST_COMMANDS = 200;
const PASS_MOST_MS = 180_000;
const BOUND = Symbol('bound');
// The pass under way (or the last): when it began, its step, how many commands it made, the last.
const P = { at: 0, step: null, commands: 0, last: null };
const passOver = () => ticking && (P.commands >= PASS_MOST_COMMANDS || Date.now() - P.at >= PASS_MOST_MS);
const step = (name) => { P.step = name; };
const giveWay = async () => {
  if (yieldNow()) throw HELD;
  if (passOver()) throw BOUND;
  await readsBetween();
  // The reads between count against the bound too.
  if (yieldNow()) throw HELD;
  if (passOver()) throw BOUND;
};

let ticking = false;
async function tick() {
  if (!S.open || ticking) return;
  if (upkeepHeld() && stepAside()) { plan(Math.min(S.upkeepHoldUntil - Date.now(), 5000)); return; }
  const quiet = PERSON_QUIET_MS - (Date.now() - (S.lastAsked || 0));
  // A stream of a person's commands puts the pass off for STEP_ASIDE_MOST_MS at most, as it does
  // the mailbox read; a person's single step, for PERSON_QUIET_MS after it.
  const stream = Date.now() - (S.askedSince || 0) >= STEP_ASIDE_MOST_MS;
  if (((quiet > 0 && !stream) || stepAside()) && !S.watchPending && !takeWaits()) {
    S.deferredSince = S.deferredSince || Date.now();
    if (Date.now() - S.deferredSince < PASS_DEFER_MOST_MS) { plan(Math.max(1000, Math.min(quiet, 5000))); return; }
  }
  S.deferredSince = 0;
  ticking = true;
  const tickStart = Date.now();
  P.at = tickStart; P.step = 'schedule'; P.commands = 0; P.last = null;
  let wait = S.tickMs, end = 'done';
  try {
    const s = await readSchedule();
    const moving = inFlight(S.coins, S.participations);
    if (s && s.due) emit('leafSyncDue', { now: s.now, next_sync_at: s.next_sync_at, why: s.why ?? null });
    let d = syncDecision(s, S.heldFor, moving);
    S.heldFor = d.held;
    // A take the service worker asked to watch, and the host has not synced since:
    // sync now, whatever the schedule says (its forfeits may be due within minutes).
    if (!d.sync && S.watchPending) d = { sync: true, why: 'take' };
    // Once when the wallet opens, whatever the schedule says: the schedule wakes a
    // planned coin only at its plan's sync_by, and a wallet back after an expiry must
    // take up the coin the plan's step made before it shows its balance.
    if (!d.sync && S.syncOnOpen) d = { sync: true, why: 'open' };
    // Asked for by a quote that found coins not ready yet (`syncSoon`).
    if (!d.sync && S.syncAsked) d = { sync: true, why: 'asked' };
    // A payment to a code another store of the phrase handed out, which only the catch-up takes in:
    // once the library's catch-up is open by its own clock (the schedule's `now`).
    setCatchUp(catchUpWait(S.catchUp, { now: Date.now() }));
    if (!d.sync && catchUpSyncIn(S.catchUp, { now: Date.now(), libNow: s && s.now, openAt: S.catchUpOpenAt }) === 0) d = { sync: true, why: 'catch up' };
    await giveWay();
    if (d.sync) {
      S.watchPending = false; S.syncAsked = false;
      step('sync (' + d.why + ')');
      // A sync for the catch-up alone leaves out the watchtowers' step, which nobody waits on.
      await sync(d.why, PASS, d.why === 'catch up' ? { deposits: false } : {});
      S.syncOnOpen = false;
      await giveWay();
      step('care');
      await careIfDue();
      await giveWay();
      step('schedule');
      await readSchedule();
    } else if (careDue(S.careAt, Date.now(), S.careMs)) {
      step('care');
      await careIfDue();
      await giveWay();
      step('schedule');
      await readSchedule();
    } else if (S.bondLater) {
      // The bond's watch a pass gave way before.
      S.bondLater = false;
      step('claims');
      await claimsIfDue(true);
      await giveWay();
      step('bond');
      await watchBond();
    } else if (requestWaits(s) && mailboxDue()) {
      step('mailbox (a request waits)');
      // A request handed out still waits (the receive code, the payment name's codes): read the
      // mailbox, not the whole sync.
      S.mailReadAt = Date.now();
      let mb = null;
      try { mb = (await call('run', { command: 'mailbox' })).result; } finally { S.mailReadEnd = Date.now(); }
      if (mb && mb.accepted && mb.accepted.length) console.info(`[leaves] mailbox read (a request waits): accepted ${mb.accepted.length}`);
      arrivals(mb);
      if (mb && mb.accepted && mb.accepted.length) await reportBalance();
      await readSchedule();
    }
    // A freeze or a lift is read from the node at each coin's landing by `coins`: while
    // the wallet holds a leaf of a supervised asset, read them on every tick.
    await giveWay();
    step('claims');
    if (!d.sync) await claimsIfDue();
    if (!d.sync && holdsSupervised()) {
      await giveWay();
      step('supervised coins');
      S.coins = (await call('run', { command: 'coins' })).result || [];
      await reportBalance();
    }
    await giveWay();
    step('boards');
    if (S.defaultMode) await boardArrivals();
    await giveWay();
    step('refresh received');
    if (S.defaultMode) await refreshReceived();
    S.lastError = null;
    wait = inFlight(S.coins, S.participations) ? Math.min(S.tickMs, 30_000) : nextAskMs(S.schedule, S.tickMs);
    if (takeWaits()) wait = Math.min(wait, S.watchMs);
    wait = Math.min(wait, catchUpSyncIn(S.catchUp, { now: Date.now(), libNow: libNow(), openAt: S.catchUpOpenAt }));
  } catch (e) {
    // Given way to a person: the rest of the pass at the next tick, soon.
    if (e === HELD) { wait = 5000; end = 'gave way'; }
    else if (e === BOUND) {
      // At its bound: said, with where it was, and the rest at the next tick, soon.
      wait = 5000; end = 'bound';
      console.info(`[leaves] the pass stopped at its bound (${P.commands} of its commands in ${Math.round((Date.now() - P.at) / 1000)} s; at most ${PASS_MOST_COMMANDS} and ${PASS_MOST_MS / 1000} s): it was in ${P.step}, its last command ${P.last}; the rest at the next pass, in 5 s`);
    } else {
      end = 'failed';
      S.lastError = errorOf(e);
      console.warn('[leaves] the scheduled pass failed:', S.lastError.message);
      // A schedule that threw is an attempt too (a sync that threw counted itself): the wait's
      // cadence holds while the node does not answer.
      if (S.catchUp && !(S.catchUp.attemptAt >= tickStart)) setCatchUp(catchUpAttempt(S.catchUp, Date.now()));
    }
  }
  S.lastPass = { at: P.at, ms: Date.now() - P.at, commands: P.commands, step: P.step, last: P.last, end };
  ticking = false;
  plan(Math.max(wait, 1000));
}

// One command of the library. The node runs one UTXO-set scan at a time, and every wallet
// sharing it scans: a read refused for that alone is asked again, a little later. A
// command that signs or moves anything is never repeated here; the caller sees the refusal.
async function runCommand(command, cargs, prio = PASS, opts) {
  const generation = walletGeneration;
  S.running++;
  try {
    for (let i = 0; ; i++) {
      if (generation !== walletGeneration) throw walletStopped();
      try { const value = await call('run', { command, args: cargs }, prio, opts); if (generation !== walletGeneration) throw walletStopped(); return value; }
      catch (e) {
        if (generation !== walletGeneration) throw walletStopped();
        // Refused for what the wallet holds out of round (a large payment just received, such as
        // the faucet's five assets): what it received is given up at the next turn, not after the
        // refresh's usual two minutes, so room comes back sooner (faucet#30).
        if (holdingRefusal(e)) S.refreshedAt = 0;
        if (command === 'receive' && instantBudgetRefusal(e)) void refreshReceived();
        if (!(READS.has(command) || command === 'sync') || i >= 8 || !SCAN_BUSY.test(String((e && e.message) || e))) throw e;
        await new Promise((r) => setTimeout(r, 750 * (i + 1)));
      }
    }
  } finally {
    if (generation === walletGeneration) S.running--;
    if (generation === walletGeneration && !READS.has(command)) {
      // A command that moves coins (a take, an order, a board, a send) changes what
      // the schedule follows: read the coins and participations again now, so the
      // next tick syncs for what moves instead of waiting for the next sync to see it. A command
      // a person waits on is answered first, and read after: its next step goes before the read.
      if (prio >= PROMPT && !['channel_sync', 'channel_fold', 'channel_exit', 'channel_open', 'participate'].includes(command)) readAfterMove().catch(() => {}); else await readAfterMove();
    }
  }
}
// The reads after a command that moves coins, in numbered rounds, one at a time: a command that
// ends asks for the first round that starts after it (the round under way began before it ended, so
// it is the next one), and its caller waits for that round alone, never for the rounds after it. So
// commands back to back (a site's stream of them) add one round to the line, not three reads each,
// which once put a thousand reads ahead of the mailbox read (sequentia-extension#221); and a caller
// that waits (the pass's board, an upkeep command) waits at most for the round under way and its
// own, however long the stream lasts. The rounds are no step of the pass and count nothing against
// its bound.
const AFTER = { started: 0, finished: 0, running: false, waiters: [] };
function readAfterMove() {
  const need = AFTER.started + 1;
  const p = new Promise((ok) => AFTER.waiters.push({ need, ok }));
  if (!AFTER.running) afterRounds();
  return p;
}
async function afterRounds() {
  AFTER.running = true;
  try {
    while (AFTER.waiters.some((w) => w.need > AFTER.finished)) {
      const round = ++AFTER.started;
      try {
        S.coins = (await call('run', { command: 'coins' }, PASS, { aside: true })).result || [];
        S.participations = (await call('run', { command: 'participations' }, PASS, { aside: true })).result || [];
      } catch { /* the next sync reads them */ }
      await readChannels(PASS, (op, a, prio) => call(op, a, prio, { aside: true }));
      await reportBalance(PASS, (op, a, prio) => call(op, a, prio, { aside: true }));
      AFTER.finished = round;
      const done = AFTER.waiters.filter((w) => w.need <= round);
      AFTER.waiters = AFTER.waiters.filter((w) => w.need > round);
      for (const w of done) w.ok();
      if (inFlight(S.coins, S.participations)) plan(1000);
    }
  } finally { AFTER.running = false; }
}

// Default mode's upkeep follows the mode set last: each message carries when the mode it was read
// from was set, and an older one than the host already has is ignored (a start that read the
// mode before the person changed it arrives after the change).
function setDefaultMode(on, at) {
  const v = laterMode({ on: S.defaultMode, at: S.defaultModeAt }, on, at);
  S.defaultMode = v.on;
  S.defaultModeAt = v.at;
}

// Starts run one at a time, so two at once open the wallet once.
let starting = Promise.resolve();
let startEpoch = 0;

async function start(args) {
  const epoch = startEpoch;
  if (!args.mnemonic) throw { kind: 'refused', message: 'the wallet is locked' };
  if (args.tickMs) S.tickMs = Number(args.tickMs);
  if (args.careMs) S.careMs = Math.max(1000, Number(args.careMs));
  if (args.scan) S.scan = Number(args.scan);
  if (args.defaultMode !== undefined) setDefaultMode(args.defaultMode, args.defaultModeAt);
  if (args.inUse !== undefined) S.visible = !!args.inUse;
  // Two callers may ask at once (an unlock, and a site's request): the wallet of
  // this mnemonic, already open, is left as it is. Only a digest of the mnemonic
  // is kept to tell.
  const fp = await fingerprint(args.mnemonic);
  if (epoch !== startEpoch) throw workerRefusal();
  if (args.tag !== undefined && S.open && S.fp === fp) S.tag = args.tag || null;
  if (S.open && S.fp === fp && !args.config) { S.generation = args.generation; return { created: false, info: null }; }
  replaceGeneration();
  const has = await call('exists', { mnemonic: args.mnemonic });
  if (epoch !== startEpoch) throw walletStopped();
  let info = null;
  if (has) {
    await call('open', { mnemonic: args.mnemonic, nodePassword: args.nodePassword || undefined });
  } else {
    if (!args.config) throw { kind: 'refused', message: 'this wallet has not joined a leaf operator: join one in the wallet’s Settings' };
    info = await call('create', { mnemonic: args.mnemonic, config: args.config });
    if (epoch !== startEpoch) throw walletStopped();
    // A phrase that already holds leaves with this operator (another browser, Ambra, the web
    // wallet) finds them under its mailbox key: restore once, as Ambra's join does.
    try { await call('run', { command: 'restore', args: {} }); } catch (e) { console.warn('[leaves] restore after joining:', e && e.message); }
  }
  if (epoch !== startEpoch) throw workerRefusal();
  S.open = true;
  S.fp = fp;
  S.tag = args.tag || null;
  S.generation = args.generation;
  // The wait for another wallet's coins and the library's catch-up time, as this wallet left them.
  ({ wait: S.catchUp, openAt: S.catchUpOpenAt } = keptCatchUp());
  S.careAt = null;      // care once after the wallet opens,
  S.claimsAt = null; S.vesting = null;
  S.syncOnOpen = true;  // after one sync
  console.info(`[leaves] the leaf wallet is open (${has ? 'from its store' : 'created'}); it syncs on its schedule`);
  S.info = null;
  S.balance = null; S.syncedOnce = false; S.upkeepLater = false;
  S.boardRefused = new Map();
  S.channels = [];
  S.inUseAt = Date.now();
  await readChannels();
  if (epoch !== startEpoch) throw walletStopped();
  await reportBalance();
  if (epoch !== startEpoch) throw walletStopped();
  plan(0);
  watchMailbox();
  watchChannels();
  return { created: !has, info };
}

// What a capture of a stuck wallet needs, read at once (the 'status' op's `diag`, and
// `leafHostDiag()` in the offscreen document's console, no breakpoint needed): the command running
// with its arguments' shape and who asked it; what waits, by priority and by command; the pass under
// way (since when, its step, its commands, its last); the last pass and how it ended; the reads.
function diag() {
  const now = Date.now();
  const ago = (t) => (t ? now - t : null);
  return {
    at: new Date(now).toISOString(), open: S.open, defaultMode: S.defaultMode,
    running: Q.running(), personWaits: Q.personWaits(), queue: Q.stats(), runCommands: S.running, droppedReads: D.dropped, cappedReads: C.capped,
    pass: ticking ? { since: new Date(P.at).toISOString(), ms: now - P.at, step: P.step, commands: P.commands, last: P.last } : null,
    lastPass: S.lastPass || null, nextPassIn: S.timerAt ? S.timerAt - now : null,
    upkeepHeldMs: Math.max(0, (S.upkeepHoldUntil || 0) - now), sinceAsked: ago(S.lastAsked), sinceMailRead: ago(S.mailReadEnd), mailCostMs: S.mailCostMs ?? null,
    sinceChanRead: ago(S.chanReadAt), sinceSync: ago(S.lastSync && S.lastSync.at), syncing: !!S.syncing, lastError: S.lastError,
    releasing: S.releasing, watchPending: !!S.watchPending,
    moves: { waiting: (bringer && bringer.state.bringWaits) || 0, locks: (bringer && bringer.state.bringLocks.size) || 0,
      jobs: bringer ? bringer.jobs.size : 0, sleeping: sleepers.size, kept: keptTimers.size }, syncAsked: !!S.syncAsked, catchUp: S.catchUp || null,
    requests: ((S.schedule && S.schedule.receive_requests) || []).length,
    // The payment name's stock, kept beside the Bitcoin ark in this document (offscreen-ark.js).
    nameStock: (() => { try { return typeof globalThis.nameStockDiag === 'function' ? globalThis.nameStockDiag() : null; } catch { return null; } })(),
  };
}
globalThis.leafHostDiag = diag;

async function handle(op, args) {
  if (op === 'start') {
    replaceGeneration();
    const epoch = ++startEpoch;
    const run = starting.then(() => {
      if (epoch !== startEpoch) throw workerRefusal();
      return (async () => {
        const r = await chrome.runtime.sendMessage({ scope: 'ui', method: 'wallet.check', params: { tag: args.tag, generation: args.generation } });
        if (!r?.ok || epoch !== startEpoch) throw walletStopped();
        return start(args);
      })();
    });
    // Counted while under way: the composer is told the wallet is opening.
    S.starting++;
    run.then(() => { S.starting--; }, () => { S.starting--; });
    starting = run.catch(() => {});
    return run;
  }
  switch (op) {
    case 'status':
      return { open: S.open, tag: S.tag, generation: S.generation, lastSync: S.lastSync, lastError: S.lastError, schedule: S.schedule, lastCare: S.lastCare, scan: S.scan, releasing: S.releasing,
        bond: S.bond, lastWatch: S.lastWatch, defaultMode: S.defaultMode, lastBoard: S.lastBoard, home: S.open ? homeState() : null,
        channels: S.channels, payable: payableChannels(S.channels), diag: diag() };
    case 'homeQuote':
      if (!S.open) throw { kind: 'refused', message: 'the leaf wallet is not open' };
      noteAsked();
      return await quoteHome();
    case 'takeHome':
      if (!S.open) throw { kind: 'refused', message: 'the leaf wallet is not open' };
      noteAsked();
      return await takeHome(args.quote || {});
    case 'scan':
      if (args.scan) S.scan = Number(args.scan);
      return { scan: S.scan };
    case 'care':
      if (!S.open) throw { kind: 'refused', message: 'the leaf wallet is not open' };
      return await careIfDue(true);
    case 'watchBond':
      if (!S.open) throw { kind: 'refused', message: 'the leaf wallet is not open' };
      return await watchBond();
    case 'run': {
      if (!S.open) throw { kind: 'refused', message: 'the leaf wallet is not open' };
      // A trade's command names the wallet it is for (src/leaves.js runUser `tag`): never run in
      // another wallet's store than the one it was asked for.
      if (args.tag !== undefined && args.tag !== S.tag) throw { kind: 'stopped', code: WALLET_STOPPED_CODE, message: WALLET_STOPPED };
      if (args.generation && args.generation !== S.generation) throw walletStopped();
      const generation = walletGeneration;
      const check = () => { if (generation !== walletGeneration || !S.open) throw walletStopped(); };
      const command = String(args.command);
      // Who in the service worker asked (a file, a line and a function), for the state a capture
      // reads and the slow and dropped lines.
      const from = args.from ? String(args.from).slice(0, 120) : null;
      // A site's command the person has not approved: its origin (src/leaves.js run).
      const site = args.paying && args.site ? String(args.site).slice(0, 200) : null;
      // A read a person waits on (the receive code's): before the upkeep, as the faucet's coin is.
      if (args.prompt && READS.has(command)) return await runCommand(command, args.args || {}, PROMPT, personRead(from));
      // A sync asked by the trade composer, which follows open trades with one: while a person
      // waits on a quote or a confirmation it waits for them, and one asked within SYNC_SHARED_MS
      // of the last sync's end (whoever asked it) is answered by that sync instead of another.
      if (command === 'sync') return await syncForCaller(!!args.paying, !!args.paying && (!!args.person || !!site), !!site);
      // A read the trade composer asks while nobody waits on it (it follows its open trades every
      // few seconds) is the wallet's own work: it goes in line with the upkeep and does not count
      // as a person asking, or the mailbox and channel reads that show a payment to this wallet
      // would wait for as long as a trade is open. While the popup holds the upkeep (a quote, a
      // confirmation) every command counts as the person's.
      // A read is a person's when its caller says so (`person`: a site's or the developer page's
      // read, a quote or a confirmation, a payment being prepared) or while the popup holds the
      // upkeep for one; a read of the composer's background follow is the wallet's own work.
      // Only a command that moves coins, or one asked while the popup holds the upkeep, keeps the
      // mailbox read and the next pass back (lastAsked): a site that polls its orders at a person's
      // priority must not keep a payment to the receive code from showing.
      // A site's command, unapproved, keeps nothing back: it waits its turn at SITE.
      const asks = !site && !!args.paying && (!READS.has(command) || upkeepHeld());
      const person = asks || (!!args.paying && (!!args.person || !!site));
      const level = site ? SITE : PERSON;
      // Upkeep the rest of the wallet asks: after the host's own work; a read shares the answer of
      // the same read waiting, and is refused as busy past OUTSIDE_READ_WAIT_MOST_MS unless its
      // caller acts on it and asks it kept (`keep`).
      const upkeep = READS.has(command) ? { share: true, dropAfterMs: args.keep ? null : OUTSIDE_READ_WAIT_MOST_MS, from } : { from };
      if (args.paying && !person) return await runCommand(command, args.args || {}, UPKEEP, upkeep);
      if (asks) noteAsked();
      if (!args.paying) return await runCommand(command, args.args || {}, UPKEEP, upkeep);
      try {
        return await payThrough(command, args.args || {}, {
        check,
        // A read under the popup's hold (a quote's several reads at once) is neither capped nor shared.
        run: (c, a) => { check(); return runCommand(c, a, level, site ? (READS.has(c) ? siteRead(site, from) : siteWrite(site, from))
          : READS.has(c) ? (asks ? { from } : personRead(from)) : personWrite(from)); },
        sync: () => { check(); return sync('release', level); },
        // The release's polls are the person's payment waiting.
        coins: async () => { check(); const r = await call('run', { command: 'coins' }, level); check(); return r.result || []; },
        channelsHeld: (asset) => { if (asset) check(); else if (generation !== walletGeneration) return; S.channelsHeldUntil = asset ? Date.now() + RELEASE_WAIT_MS : null; },
        waiting: (st) => {
          if (st) check(); else if (generation !== walletGeneration) return;
          const first = !!st && !S.releasing;
          // `finalBy`: when the library said the coins would be through (settle_first's own reading);
          // `minutes`: the operator's usual wait for a round of the wallet's own, before it has said.
          let minutes = null; try { minutes = settleMinutesOf(S.info); } catch { /* the words' default */ }
          S.releasing = st ? { command: st.command, coins: st.coins, asset: st.asset, since: st.since, why: st.why || 'planned', finalBy: st.finalBy ?? null, minutes } : null;
          if (first) console.info(st.why === 'settle' ? `[leaves] ${st.command}: the coins it needs go through the next round first; paid once through`
            : st.why === 'channel' ? `[leaves] ${st.command}: ${st.coins.length} channel(s) closed into the next round; paid once it is final`
            : `[leaves] ${st.command}: the unplanned leaves fall short; ${st.coins.length} planned leaf(s) given up in the next round, the payment asked again once it is final`);
          emit('leafReleasing', S.releasing);
        },
        });
      } finally { if (generation === walletGeneration && asks) noteAsked(); }
    }
    case 'chainFacts':
      return await chainFacts(args);
    case 'bringIn':
      sameWallet(args);
      return await pollBring(args);
    case 'bringStop':
      sameWallet(args);
      return stopBring(args.id);
    case 'release':
      sameWallet(args);
      if (!S.defaultMode) return null;
      noteAsked();
      return bringHost().host.releaseFor(String(args.asset), Array.isArray(args.leaves) ? args.leaves.map(String) : []);
    case 'sync':
      if (!S.open) throw { kind: 'refused', message: 'the leaf wallet is not open' };
      // The developer page's Sync now is a person's (`person`); the service worker's own are upkeep.
      return await sync(args.person ? 'asked by a person' : 'asked', args.person ? PERSON : UPKEEP);
    case 'syncSoon':
      // A sync at the pass's next moment no person waits (a quote that found coins not ready asks
      // for one, then reads the coins at once: a sync started now would hold that read).
      if (!S.open) throw { kind: 'refused', message: 'the leaf wallet is not open' };
      S.syncAsked = true; plan(PERSON_QUIET_MS);
      return { soon: true };
    case 'takeIn':
      if (!S.open) throw { kind: 'refused', message: 'the leaf wallet is not open' };
      return await takeIn(args);
    case 'watch': {
      S.watch = new Set((args.takes || []).map(String));
      if (args.tickMs) S.watchMs = Math.max(1000, Number(args.tickMs));
      // A take just made, or one left from before a restart: sync for it now.
      if (S.open && S.watch.size) { S.watchPending = true; plan(0); }
      return { watching: [...S.watch] };
    }
    case 'defaults':
      setDefaultMode(args.on, args.at);
      if (args.quietUntil) S.quietUntil = Math.max(S.quietUntil, Number(args.quietUntil));
      watchMailbox();
      watchChannels();
      return { defaultMode: S.defaultMode, quietUntil: S.quietUntil };
    case 'inUse':
      S.visible = !!args.on;
      if (S.visible) { S.inUseAt = Date.now(); watchChannels(); }
      return { visible: S.visible };
    case 'holdReads':
      S.holdUntil = Number(args.ms) > 0 ? Date.now() + Number(args.ms) : 0;
      return { holdUntil: S.holdUntil };
    case 'holdUpkeep': {
      const was = upkeepHeld();
      S.upkeepHoldUntil = Number(args.ms) > 0 ? Date.now() + Math.min(Number(args.ms), 180_000) : 0;
      // Let go: the pass held back runs now.
      if (was && !upkeepHeld() && S.open) plan(0);
      return { holdUntil: S.upkeepHoldUntil };
    }
    case 'stop':
      startEpoch++;
      replaceGeneration();
      clearTimeout(S.mailTimer);
      clearTimeout(S.chanTimer);
      if (S.open) console.info('[leaves] the leaf wallet is closed');
      S.open = false;
      S.fp = null;
      S.tag = null;
      S.balance = null; S.info = null;
      clearTimeout(S.timer);
      if (worker) await call('close').catch(() => {});
      return true;
    default:
      throw { kind: 'refused', message: 'no operation ' + op };
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (sender.id === chrome.runtime.id && msg?.scope === 'wallet-lifecycle') { restartWorker(walletStopped()); return false; }
  if (!msg || msg.scope !== 'leaf' || sender.id !== chrome.runtime.id) return;
  handle(msg.op, msg.args || {})
    .then((value) => sendResponse({ ok: true, value }))
    .catch((e) => sendResponse({ ok: false, error: errorOf(e) }));
  return true;
});
