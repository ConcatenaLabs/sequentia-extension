import { walletGeneration, walletGuard, checkWallet, invalidateWallet } from './wallet-lifecycle.js';
// The service worker's side of the leaf wallet.
//
// The leaf wallet itself runs in the offscreen document (offscreen-leaves.js), which
// holds the operator wallet library's store and syncs it on the library's schedule.
// This module keeps the operator each wallet joined, starts the offscreen host when the
// wallet unlocks, closes it when the wallet locks, and asks it for what the provider and
// the popup need. Nothing about a leaf is decided here: every answer and every refusal
// is the library's.
//
// Leaves are a developer-mode rail: in user mode nothing of them is shown and no
// provider method reaches them. A wallet that joined an operator keeps its leaf wallet
// open and syncing in either mode all the same, since its coins must be refreshed or
// taken home on their dates, and their value counts in each asset's figure and the
// headline (the host reports it after every change, see `leafBalance`).

import { ensureOffscreen, offscreenUp } from './offscreen-doc.js';
import { stGet, stSet, stDel } from './util.js';
import {
  sessionMnemonic, leafNodePassword, setLeafNodePassword,
  deleteLeafNodePassword, commitLeafJoin, commitLeafUnjoin,
  migrateLegacyLeafEntry, promoteLegacyLeafConfig,
} from './vault.js';
import { mode, setMode, walletTag, modeStamp } from './mode.js';
import { claimScan } from './leaf-schedule.js';
import { leafPerAsset } from './balance-view.js';
import { arrivingAtoms, keptSafeAtoms, onchainLessBoards } from '../vendor/default-arca.js';
import { walletStopped } from './wallet-stopped.js';

export { mode, setMode, modeStamp };

const LEGACY_CONFIG_KEY = 'ext.leaves';
const CONFIGS_KEY = 'ext.leaves.byWallet';   // { [walletTag]: the operator joined }
const ADDRESS_KEY = 'ext.leaves.address';     // { [walletTag]: { address, script_pubkey } }
const SUM_KEY = 'ext.leaves.sum';             // { [walletTag]: { at, perAsset: { asset: atoms }, frozen: { asset: atoms } } }

export const NOT_DEVELOPER = 'leaves are a developer-mode rail: turn developer mode on in the wallet’s Settings';
export const NOT_JOINED = 'this wallet has not joined a leaf operator: join one in the wallet’s Settings';

// A refusal from the library (or the host), in its own words.
export class LeafError extends Error {
  constructor(e) {
    super((e && e.message) ? e.message : String(e));
    this.kind = (e && e.kind) || 'error';
    if (e && e.code) this.code = e.code;
    if (e && e.status) this.status = e.status;
    // A payment the planned coins would cover: their asset, and which to give up.
    if (e && e.asset) this.asset = e.asset;
    if (e && Array.isArray(e.release)) this.release = e.release;
    if (e && e.most != null) this.most = String(e.most);
    if (e && e.fee != null) this.fee = String(e.fee);
  }
}

function hasLeafSecret(cfg) {
  return !!(cfg && typeof cfg === 'object' && (
    Object.prototype.hasOwnProperty.call(cfg, 'node_password') ||
    Object.prototype.hasOwnProperty.call(cfg, 'nodePass')
  ));
}
function stripLeafSecret(cfg) {
  if (!cfg || typeof cfg !== 'object') return cfg;
  const { node_password: _p1, nodePass: _p2, ...clean } = cfg;
  return clean;
}

// ---- the operator joined, for each wallet: its server, the node, the exit delays ----
// `tag` and `guard`: the wallet a caller captured, and whether it is still the one open, asked
// before anything is moved. Never returns or persists `node_password` in chrome.storage.local.
export async function config({ tag: captured = null, guard = null } = {}) {
  const tag = captured || await walletTag();
  if (!tag) return null;
  const all = (await stGet('local', CONFIGS_KEY)) || {};
  if (all[tag]) {
    const entry = all[tag];
    const clean = hasLeafSecret(entry) ? stripLeafSecret(entry) : entry;
    if (hasLeafSecret(entry) && await sessionMnemonic()) {
      if (guard && !guard()) throw walletStopped();
      const fresh = await migrateLegacyLeafEntry(tag, { guard }).catch(() => clean);
      if (guard && !guard()) throw walletStopped();
      return fresh;
    }
    const legacy = await stGet('local', LEGACY_CONFIG_KEY);
    if (legacy && !hasLeafSecret(legacy) && legacy.server === clean.server && legacy.node_url === clean.node_url) {
      if (!guard || guard()) await stDel('local', LEGACY_CONFIG_KEY).catch(() => {});
    }
    return clean;
  }
  // The one operator kept before it was kept for each wallet is this wallet's, once.
  const legacy = await stGet('local', LEGACY_CONFIG_KEY);
  if (legacy) {
    return await promoteLegacyLeafConfig(tag, { guard });
  }
  return null;
}

// Whether the unlocked wallet has a leaf node password stored in the vault.
export async function hasNodePassword() {
  const tag = await walletTag();
  if (!tag) return false;
  return !!(await leafNodePassword(tag));
}

// The leaf wallet's value per asset, as the host last reported it (its leaves as the
// library counts them, `leafPerAsset`), for the popup's figures and headline; and what of each asset
// its issuer has frozen for this wallet (`frozen`), which both modes say under the figure.
export async function leafSum() {
  const tag = await walletTag();
  const all = (await stGet('local', SUM_KEY)) || {};
  return (tag && all[tag]) || null;
}
export async function rememberLeafSum(balance, frozen, redoing, boards, vesting) {
  const tag = await walletTag();
  if (!tag) return;
  const perAsset = leafPerAsset(balance);
  const all = (await stGet('local', SUM_KEY)) || {};
  const fz = {};
  for (const [a, v] of Object.entries(frozen || {})) if (BigInt(v) > 0n) fz[a] = String(v);
  const onchainFrozen = {};
  for (const [a, v] of Object.entries((balance && balance.sequentia_onchain_frozen) || {})) if (BigInt(v) > 0n) onchainFrozen[a] = String(v);
  // What is held but cannot be spent yet (a board not final, a payment not completed), which
  // default mode shows under the figure as arriving.
  const arriving = {};
  for (const a of Object.keys((balance && balance.arca) || {})) { const n = arrivingAtoms(balance, a); if (n > 0n) arriving[a] = n.toString(); }
  // Of what is arriving, the coins a Bitcoin reorganisation took back out of the chain.
  const rd = {};
  for (const [a, v] of Object.entries(redoing || {})) if (BigInt(v) > 0n) rd[a] = String(v);
  // What was moved out to keep it safe while the wallet was away, until it is put back.
  const kept = {};
  for (const a of Object.keys((balance && balance.arca) || {})) { const n = keptSafeAtoms(balance, a); if (n > 0n) kept[a] = n.toString(); }
  // What boards just made spent on the chain (the host reports each once), kept until the
  // wallet's own reading of the chain shows it (onchainLess).
  const prev = (all[tag] && all[tag].boards) || {};
  // What vests later (vendor/default-arca.js vestingLots), as the host last read it: kept until a
  // new reading, so the figure shows it while the wallet opens, syncs or is offline.
  const vest = Array.isArray(vesting) ? vesting : ((all[tag] && all[tag].vesting) || []);
  all[tag] = { at: Date.now(), perAsset, frozen: fz, onchainFrozen, arriving, redoing: rd, keptSafe: kept, vesting: vest, boards: { ...prev, ...(boards || {}) } };
  await stSet('local', SUM_KEY, all);
}

// `atoms` of `asset` as the wallet's own reading of the chain shows them, less what a board the
// leaf wallet just made spent that the reading does not hold yet: the board's leaf counts as
// arriving from the moment it is made, so the coins would count twice. `holds(txid)` says whether
// that reading holds a transaction (undefined when it cannot tell): the board is seen once the
// reading holds it, and a coin that reached the address meanwhile is never taken off for it
// (vendor/default-arca.js onchainLessBoards). A board seen, or half an hour old, is forgotten.
// `tag` and `guard`: the wallet the reading is of, and whether it is still the one open. Another
// wallet's records are never read with this reading, and nothing is forgotten once it changed.
export async function onchainLess(asset, atoms, holds, { tag: captured = null, guard = null } = {}) {
  const check = () => { if (guard && !guard()) throw walletStopped(); };
  check();
  const tag = captured || await walletTag();
  const all = (await stGet('local', SUM_KEY)) || {};
  check();
  const rec = tag && all[tag] && all[tag].boards && all[tag].boards[asset];
  if (!rec) return BigInt(atoms || 0);
  const r = onchainLessBoards(rec, atoms, Date.now(), holds);
  check();
  if (r.seen) { delete all[tag].boards[asset]; await stSet('local', SUM_KEY, all); check(); }
  return r.atoms;
}

// One on-chain address of the leaf wallet, the same each time it is asked: the address
// a site shows for funding a board or an exit's fee coin. Taking a new one on every ask
// would let a site grow the wallet's scan without end.
export async function address() {
  await requireLeaves();
  const tag = await walletTag();
  const all = (await stGet('local', ADDRESS_KEY)) || {};
  if (all[tag] && all[tag].address) return all[tag];
  const a = await run('address');
  all[tag] = { address: a.address, script_pubkey: a.script_pubkey };
  await stSet('local', ADDRESS_KEY, all);
  return all[tag];
}

// Where in the service worker a command was asked from (`file:line function`, the first frame
// outside this module): the host keeps it with the command, so a capture of a wallet whose library
// is held up names who keeps asking (sequentia-extension#219).
function callerOf() {
  const lines = String(new Error().stack || '').split('\n').slice(1);
  for (const l of lines) {
    if (/\/src\/leaves\.js:/.test(l)) continue;
    const m = l.match(/at (?:async )?(?:([^\s(]+) \()?(?:[^()]*\/)?([^/()\s]+\.m?js)(?:\?[^:()]*)?:(\d+)/);
    if (m) return `${m[2]}:${m[3]}${m[1] ? ' ' + m[1] : ''}`;
  }
  return null;
}

// The host's answers come back as messages; the service worker never blocks on one.
// `guard`, when given, is asked last, synchronously, just before the command goes: a trade's follow-up
// in the background (src/bg-trades.js) is never sent once its wallet was locked or changed.
async function host(op, args = {}, guard = null) {
  await ensureOffscreen();
  if (guard && !guard()) throw new LeafError(walletStopped());
  const r = await chrome.runtime.sendMessage({ scope: 'leaf', op, args });
  if (!r) throw new LeafError({ kind: 'worker', message: 'the leaf wallet did not answer' });
  if (!r.ok) throw new LeafError(r.error);
  return r.value;
}

// Joins an operator: creates the leaf wallet of this mnemonic against `cfg`, which pins
// the operator's key and the node's chain (the library's `create`). Answers its `info`.
export async function join(cfg) {
  const captured = await captureWallet();
  const { mnemonic } = captured;
  const live = walletGuard(captured.generation);
  if (!cfg || !cfg.server || !cfg.node_url) throw new Error('name the operator’s server and the node');
  const clean = {};
  for (const k of ['server', 'node_url', 'node_user', 'node_password', 'exit_delay_units', 'min_exit_delay_units', 'max_exit_delay_units', 'tick_ms', 'care_ms']) {
    if (cfg[k] !== undefined && cfg[k] !== null && cfg[k] !== '') clean[k] = cfg[k];
  }
  const { node_password: nodePassword, ...storedCfg } = clean;
  const st = await modeStamp();
  const v = await host('start', { ...captured, mnemonic, config: clean, nodePassword, tickMs: clean.tick_ms, careMs: clean.care_ms, scan: scanNow(), defaultMode: st.mode === 'user', defaultModeAt: st.at }, live);
  // A wallet created now answers its `info` as every command answers, { result, start }.
  const info = (v.info && v.info.result) || (await host('run', { command: 'info' }, live)).result;
  checkWallet(captured.generation);
  const tag = captured.tag || await walletTag();
  if (!tag) throw new Error('open the wallet first');
  try {
    await commitLeafJoin(tag, { ...storedCfg, operator: info && info.operator, joinedAt: Date.now() }, nodePassword || '', { generation: captured.generation });
  } catch (e) {
    await stop().catch(() => {});
    throw e;
  }
  return info;
}

// Updates or clears the joined operator's encrypted node RPC password in the
// vault, then restarts the leaf host if active so the open wallet uses the new password.
export async function setNodePassword(password) {
  const captured = await captureWallet();
  const live = walletGuard(captured.generation);
  const tag = captured.tag || await walletTag();
  if (!tag) throw new Error('open the wallet first');
  const cfg = await config({ tag, guard: live });
  checkWallet(captured.generation);
  if (!cfg) throw new Error(NOT_JOINED);
  const next = password == null ? '' : String(password);
  try {
    if (next) {
      await setLeafNodePassword(tag, next, { generation: captured.generation });
    } else {
      await deleteLeafNodePassword(tag, { generation: captured.generation });
    }
  } catch (e) {
    // If durable vault persistence already committed before a session-cache error,
    // stop the active host so it never keeps running with the previous credential.
    if (((await leafNodePassword(tag).catch(() => null)) || '') === next && await offscreenUp().catch(() => false)) {
      await stop().catch(() => {});
    }
    throw e;
  }
  let isUp = false;
  if (typeof chrome.runtime?.getContexts === 'function') {
    try {
      isUp = !!(await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] })).length;
    } catch (e) {
      await invalidateWallet();
      try { await chrome.runtime.sendMessage({ scope: 'leaf', op: 'stop', args: {} }); } catch {}
      throw e;
    }
  }
  checkWallet(captured.generation);
  if (isUp) {
    await invalidateWallet();
    const stopped = await chrome.runtime.sendMessage({ scope: 'leaf', op: 'stop', args: {} });
    if (!stopped || !stopped.ok) {
      throw new LeafError((stopped && stopped.error) || { kind: 'worker', message: 'saved node password, but could not restart the leaf wallet' });
    }
    const nextCaptured = await captureWallet();
    if (nextCaptured.tag !== tag) throw walletStopped();
    await ensureRunning(nextCaptured);
  }
  return { hasNodePassword: !!next };
}

// The kit wallet's next receive index, which the service worker knows and the host does
// not: `care` looks for claims under it and 20 more keys (`claimScan`).
let receiveIndex = () => null;
export function setReceiveIndexSource(fn) { receiveIndex = fn; }
// Whether the popup is open, which the service worker knows: the host is told when it starts, as
// well as whenever the popup opens or closes (`tellInUse`).
let popupOpen = () => false;
export function setInUseSource(fn) { popupOpen = fn; }
const scanNow = () => { try { return claimScan(receiveIndex()); } catch { return claimScan(null); } };

// Opens the leaf wallet in the offscreen host when this wallet joined an operator and is
// unlocked, in either mode; when it is already open, tells it the receive keys `care`
// scans. Answers whether it is open.
// A host open under another wallet's tag than the one open now (started in the moment a wallet was
// made, before its tag was kept) is started again: the same phrase keeps its store and takes the
// tag, another phrase's store is closed and this one's opened. A trade's command names its wallet
// (`runUser` `tag`), and the host runs it only under that tag.
async function captureWallet(guard = () => true) {
  const generation = walletGeneration();
  checkWallet(generation, guard);
  const [mnemonic, tag] = await Promise.all([sessionMnemonic(), walletTag()]);
  checkWallet(generation, guard);
  if (!mnemonic) throw walletStopped();
  return Object.freeze({ mnemonic, tag, generation });
}
export async function ensureRunning(captured = null, guard = () => true) {
  const w = captured || await captureWallet(guard);
  const live = walletGuard(w.generation, guard);
  checkWallet(w.generation, guard);
  const cfg = await config({ tag: w.tag, guard: live });
  checkWallet(w.generation, guard);
  if (!cfg) return false;
  const st = await host('status', {}, live);
  checkWallet(w.generation, guard);
  if (st.open && st.tag === w.tag && (st.generation === undefined || st.generation === w.generation)) {
    const scan = scanNow();
    if (st.scan !== scan) await host('scan', { scan }, live);
    checkWallet(w.generation, guard);
    return true;
  }
  const [ms, nodePassword] = await Promise.all([modeStamp(), leafNodePassword(w.tag)]);
  checkWallet(w.generation, guard);
  await host('start', { ...w, nodePassword: nodePassword || undefined, tickMs: cfg.tick_ms, careMs: cfg.care_ms, scan: scanNow(), defaultMode: ms.mode === 'user', defaultModeAt: ms.at,
    inUse: (() => { try { return !!popupOpen(); } catch { return false; } })() }, live);
  checkWallet(w.generation, guard);
  return true;
}

// Closes the leaf wallet (on lock). Never brings the offscreen document up just to
// close it.
export async function stop() {
  invalidateWallet();
  if (!(await offscreenUp())) return;
  try { await chrome.runtime.sendMessage({ scope: 'leaf', op: 'stop', args: {} }); } catch {}
}

// What a provider method needs before it may touch leaves.
export async function requireLeaves() {
  if ((await mode()) !== 'developer') throw new Error(NOT_DEVELOPER);
  if (!(await config())) throw new Error(NOT_JOINED);
  if (!(await sessionMnemonic())) throw new Error('the wallet is locked');
  try { await ensureRunning(); } catch (e) {
    throw new LeafError({ kind: e.kind || 'worker', message: 'the leaf wallet did not start: ' + e.message });
  }
}

// One command of the library that a person or a site starts: its `result` (the `start`
// part is the library's own witness and re-check, which it acts on itself). A command the
// unplanned coins cannot cover and planned ones can is made through the next round, by
// itself: the host gives the planned coins up in that round and asks again once it is
// final (`payThrough`, src/leaf-schedule.js), so the answer can take one round.
// A person or a site waits on every command asked this way, reads included: the host runs it at a
// person's priority (`person`), never shared with the wallet's own reads and never dropped as busy.
// `origin`: a site asked it, with no approval of the person's behind it (a site's read, a quote, an
// offer to approve): the host runs it after the person's own commands, and counts what each site has
// waiting. A command the person approved is theirs, and is asked without it.
export async function run(command, args = {}, { origin = null } = {}) {
  await requireLeaves();
  return (await host('run', { command, args, paying: true, person: true, site: origin || undefined, from: callerOf() })).result;
}
// One command a person asks for in default mode (a receive code, a payment to a code or an
// address, a trade): the same path as `run`, through the next round when the planned coins
// cover it, without the developer-mode gate. Its refusals reach the person only in default
// mode's words (src/default-mode.js userRefusal).
// A read asked this way is a person's when `person` says so (a quote or a confirmation the person
// waits on, the reads of a payment being prepared); without it, a read is the wallet's own work (a
// trade's background follow) and goes in line with the upkeep. Every other command is a person's.
// `origin`: a site asked it with nothing approved yet (a site's quote through the trade engine), as
// `run`'s: after the person's own commands, counted against that site.
// `tag`: the wallet a trade's command is for (the popup's composer, a background pass): refused,
// unsent, when another wallet is open, and the host refuses it too should it hold another wallet open.
// `guard`: asked just before the command goes (src/bg-trades.js): false refuses it, unsent.
export async function runUser(command, args = {}, { person = false, origin = null, tag, guard = null } = {}) {
  const w = await captureWallet(guard || (() => true));
  const live = walletGuard(w.generation, guard || (() => true));
  if (tag != null && tag !== w.tag) throw walletStopped();
  if (!(await ensureRunning(w, live))) throw new Error(NOT_JOINED);
  checkWallet(w.generation, live);
  return (await host('run', { command, args, paying: true, person: !!person || undefined, site: origin || undefined, from: callerOf(), tag: w.tag, generation: w.generation }, live)).result;
}
// A read a person waits on in either mode (the receive code's `schedule`, the assets Receive offers):
// the host runs it before the wallet's upkeep, as it does the faucet's coin taken in, so it waits
// at most for the one command running. Reads only: anything else asked this way takes its usual way.
export async function ask(command, args = {}) {
  if (!(await config())) throw new Error(NOT_JOINED);
  if (!(await sessionMnemonic())) throw new Error('the wallet is locked');
  await ensureRunning();
  return (await host('run', { command, args, prompt: true, from: callerOf() })).result;
}
// Forgets the operator this wallet joined (a join whose wallet named another key than the one
// pinned), and closes the leaf wallet.
export async function unjoin() {
  const captured = await captureWallet();
  const tag = captured.tag || await walletTag();
  if (!tag) throw new Error('open the wallet first');
  try {
    await commitLeafUnjoin(tag, { generation: captured.generation });
  } catch (e) {
    // If durable unjoin already committed before a session-cache error, stop the host too.
    const all = (await stGet('local', CONFIGS_KEY).catch(() => null)) || {};
    if (!all[tag]) await stop().catch(() => {});
    throw e;
  }
  await stop();
}
// One command of the library in either mode, for the work the wallet carries on by
// itself (a take's forfeits, an order's listing): what was started in developer mode
// must finish whatever the mode is now. Nothing reaches a site through it.
// `keep`: the caller acts on the answer and cannot take a refusal for being busy (the read is never
// dropped from the host's line; a read without it, asked again by its caller anyway, may be).
export async function runAny(command, args = {}, { keep = false } = {}) {
  if (!(await config())) throw new Error(NOT_JOINED);
  if (!(await sessionMnemonic())) throw new Error('the wallet is locked');
  await ensureRunning();
  return (await host('run', { command, args, keep: !!keep || undefined, from: callerOf() })).result;
}

// Tells the offscreen host default mode's upkeep is on or off, with when the mode was set, whether
// or not the leaf wallet is open yet (a start under way keeps what it is told here).
export async function tellDefaults(on, at) {
  return await host('defaults', { on: !!on, at });
}

// An operation of the offscreen host itself (`watch`: the takes to sync for).
export async function hostOp(op, args = {}, guard = () => true) {
  const w = await captureWallet(guard);
  const live = walletGuard(w.generation, guard);
  if (!(await ensureRunning(w, live))) return null;
  return await host(op, { ...args, generation: w.generation, tag: w.tag }, live);
}

// The trade composer's own operations of the host (its facts, a move in, a release), for the wallet
// it was opened for: `tag` and `generation` must name the wallet open now, or nothing is sent.
async function composerWallet(tag, generation) {
  const w = await captureWallet();
  if (!tag || tag !== w.tag || generation !== w.generation) throw walletStopped();
  return { w, live: walletGuard(w.generation) };
}
export async function composerOp(op, args, { tag, generation } = {}) {
  const { w, live } = await composerWallet(tag, generation);
  if (!(await ensureRunning(w, live))) throw new Error(NOT_JOINED);
  return await host(op, { ...args, tag: w.tag, generation: w.generation }, live);
}
// The leaf wallet's facts for the composer. It never waits for the wallet to open (the composer says
// that it is opening, and asks again): one not open yet is started meanwhile.
export async function chainFacts({ tag, generation } = {}) {
  const { w, live } = await composerWallet(tag, generation);
  const joined = await config({ tag: w.tag, guard: live });
  checkWallet(w.generation);
  if (!joined) return { joined: false, open: false, restoring: false };
  const st = await host('status', {}, live);
  checkWallet(w.generation);
  if (st.open && st.tag === w.tag && st.generation === w.generation) {
    const facts = await host('chainFacts', { tag: w.tag, generation: w.generation }, live);
    checkWallet(w.generation);
    return { joined: true, ...facts };
  }
  ensureRunning(w, live).catch((e) => console.warn('[leaves] could not start:', e && e.message));
  return { joined: true, open: false, restoring: false };
}

// Whether the popup is open (its 'seq-ui' port): while it is, the host reads the wallet's channels
// fast. Never brings the offscreen document up for it.
export async function tellInUse(on) {
  if (!(await offscreenUp())) return null;
  try { return await host('inUse', { on: !!on }); } catch { return null; }
}
// No upkeep pass started for `ms` (0 lets it go on): while a person waits on a trade's price or
// its confirmation.
export async function holdUpkeep(ms) {
  if (!(await offscreenUp())) return null;
  try { return await host('holdUpkeep', { ms: Number(ms) || 0 }); } catch { return null; }
}
// No channel read for `ms` (0 lets them go on): while a person reviews a payment.
export async function holdReads(ms) {
  if (!(await offscreenUp())) return null;
  try { return await host('holdReads', { ms: Number(ms) || 0 }); } catch { return null; }
}

export async function status() {
  if (!(await offscreenUp())) return { open: false };
  return await host('status');
}
// `care` now, whenever it last ran (developer mode's Run now).
export async function careNow() {
  await requireLeaves();
  return await host('care');
}
// The bond read and watched now (developer mode's Watch now).
export async function watchBondNow() {
  await requireLeaves();
  return await host('watchBond');
}
// Developer mode's Sync now: a person waits on it.
export async function syncNow() {
  await requireLeaves();
  return (await host('sync', { person: true })).result;
}
