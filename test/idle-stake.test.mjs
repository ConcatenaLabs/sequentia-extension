// Staking in the extension: the web wallet's rules and words (vendor/stake-records.js,
// vendor/idle-stake.js, vendor/stake-words.js), with the extension's own half: the
// service worker plans, keeps, signs and sends; the popup shows each step's review and
// asks the idle-stake question. The popup, the worker and the staking module are read as
// source here: they need a browser and the kit's wasm to run, and
// test/regtest/stake-records.mjs and test/regtest/idle-drive.mjs drive them for real.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { IDLE_WORDS } from '../vendor/idle-stake.js';
import { allStakeWords } from '../vendor/stake-words.js';
import { forbiddenIn } from '../vendor/user-trade.js';

const read = (p) => readFileSync(new URL('../' + p, import.meta.url), 'utf8');
const popup = read('popup/popup.js');
const html = read('popup/popup.html');
const css = read('popup/ui.css');
const staking = read('src/staking.js');
const bg = read('background.js');
const fn = (src, name) => { const a = src.indexOf(name); assert.ok(a >= 0, name); return src.slice(a, src.indexOf('\n}\n', a)); };
const qStart = popup.indexOf('function showIdleQuestion(');
const question = popup.slice(qStart, popup.indexOf('\n  ask();\n}\n', qStart));
// The staking screens' code in the popup: the stake line, every review, the pool card, the question.
const stakeScreens = popup.slice(popup.indexOf('// ---- the stakes of this wallet\'s key'), popup.indexOf('// --- staking rewards'));
// The extension's own check is stricter than the vendored one: it also catches the hyphenated form.
const PROTOCOL = /parent[- ]chain/i;

test('the words are the web wallet\'s, unchanged, and plain', () => {
  const all = [...Object.values(IDLE_WORDS).map((v) => (typeof v === 'function' ? v('60 tSEQ', '1.0%', 'Producing its share') : v)), ...allStakeWords()];
  for (const t of all) { assert.deepEqual(forbiddenIn(t), [], t); assert.doesNotMatch(t, PROTOCOL, t); }
  assert.match(popup, /import \{ IDLE_WORDS \} from '\.\.\/vendor\/idle-stake\.js';/);
  assert.match(popup, /import \{ STAKE_WORDS, poolName, poolPayout, formatDate \} from '\.\.\/vendor\/stake-words\.js';/);
  assert.doesNotMatch(stakeScreens, /toLocaleDateString/, 'every staking date reads "1 Jan 2027" (formatDate)');
  for (const k of ['title', 'why', 'whyMany', 'ask', 'joinHead', 'joinNote', 'noPoolFits', 'noPoolProducing', 'poolLine', 'joinButton', 'takeBackHead',
    'takeBackNow', 'takeBackLater', 'takeBackWhich', 'takeBackButton', 'takeBackLaterButton', 'notNow', 'set', 'checking', 'alreadyInPool', 'readFailed']) {
    assert.match(question, new RegExp(`W\\.${k}\\b`), k);
  }
  assert.doesNotMatch(question, /el\('(?:p|div|h2|h3)', '[^']*', '[A-Z]/, 'no sentence of its own');
  const lines = fn(popup, 'async function renderStakes(');
  for (const k of ['SW.takeBack', 'SW.returnToWallet', 'IDLE_WORDS.takeBackNowButton', 'IDLE_WORDS.keepStaked', 'IDLE_WORDS.reminderDue', 'IDLE_WORDS.reminderSet']) assert.ok(lines.includes(k), k);
});

test('the staking screens name the network as the web wallet does, never the parent chain (N4)', () => {
  assert.match(stakeScreens, /const NETWORK_ROW = \['Network', 'Sequentia testnet'\];/);
  assert.doesNotMatch(stakeScreens, PROTOCOL);
  assert.doesNotMatch(stakeScreens, /'Sequentia \(testnet\)/);
});

test('the pool card never says a stake of this wallet signs for itself; a failed read is never "not in a pool"', () => {
  assert.doesNotMatch(popup, /signs for itself/);
  const s = fn(popup, 'function paintStakeStatus(');
  for (const k of ['statusIdle', 'statusNone', 'waitingCoin', 'waitingCoinKept', 'cosignedCoin', 'readFailed']) assert.match(s, new RegExp(`IDLE_WORDS\\.${k}`), k);
  assert.match(s, /if \(unread\) \{[\s\S]*\$\('btnDelegate'\)\.disabled = true;\s*\$\('btnLeavePool'\)\.classList\.add\('hide'\);/, 'neither Join nor Leave while unread');
  assert.match(fn(staking, 'export async function stakedSum('), /catch \{\n[^\n]*\n[^\n]*\n\s*return last \|\| null;/, 'the balance keeps what was read, or says nothing');
  assert.match(bg, /findDelegation\(await staking\.fetchPools\(\)\.catch\(\(\) => null\), \{ strict: true \}\);\n\s*REWARD_DELEGATED/, 'the reward pass reads completely');
  assert.match(popup, /'Move to this pool' : 'Join this pool'/);
  assert.match(html, /<button id="btnDelegate" class="primary">Join this pool<\/button>/);
});

test('one model: every step is planned unsigned and signed on Confirm, as shown or not at all', () => {
  const j = fn(staking, 'export async function prepareJoinReview(');
  assert.match(j, /stakeRecords\.planJoin\(ctx, target, \{ keyCoin \}\)/);
  const code = (t) => t.split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');
  assert.doesNotMatch(code(j), /executeJoin|prepareJoin\(ctx|signPset|commitJoin/, 'a review signs nothing');
  const sp = fn(staking, 'export async function prepareSpendReview(');
  assert.match(sp, /stakeRecords\.planMove\(ctx, asDeleg\(record\), target\) : stakeRecords\.planLeave\(ctx, asDeleg\(record\)\)/);
  assert.doesNotMatch(sp, /execute|buildDelegationSpendTx|sendStep/);
  assert.match(fn(staking, 'export async function prepareUnbond('), /stakeRecords\.planUnbond\(ctx, state\)/);
  assert.match(fn(staking, 'export async function prepareClaim('), /stakeRecords\.planClaim\(ctx, state\)/);
  const c = fn(staking, 'export async function confirmRecordReview(');
  assert.match(c, /await freshRates\(0\);[\s\S]*stakeRecords\.executeJoin\(ctx, r\.plan\)[\s\S]*stakeRecords\.commitJoinOnce\(ctx, p\)/, 'rates read again, signed as planned, sent under the join lock');
  assert.match(c, /stakeRecords\.executeMove\(ctx, r\.plan, asDeleg\(record\)\)/);
  assert.match(c, /stakeRecords\.executeLeave\(ctx, r\.plan, asDeleg\(record\), reclaimAddress\(\)\)/);
  const st = fn(staking, 'export async function confirmStakeStep(');
  assert.match(st, /await freshRates\(0\);[\s\S]*stakeRecords\.executeUnbond\(ctx, r\.plan, state\)[\s\S]*stakeRecords\.executeClaim\(ctx, r\.plan, state, r\.address\)/);
  // The payment is built unsigned and signed only on Confirm, and only on the coins it named.
  const sign = fn(staking, 'async function signPlannedAuthorization(');
  assert.match(sign, /if \(!plan\.inputs\.every\(\(i\) => have\.has\(i\.txid \+ ':' \+ i\.vout\)\)\) \{\s*const e = new Error\(stakeRecords\.STEP_CHANGED\);/);
  assert.doesNotMatch(staking, /lwk\.buildDelegationCreateTx\(|CREATE_VBYTES|SPEND_VBYTES/, 'never the kit directly, never a fixed size');
  // The popup opens a changed review again, with today's figures.
  for (const f of ['async function reviewJoin(', 'async function reviewSpend(', 'async function stakeReview(']) {
    assert.match(fn(popup, f), /if \(e\.message === STEP_CHANGED\)/, f);
  }
});

test('no staking step before this session\'s first read of today\'s fees, and a failed read is never fresh (N2)', () => {
  const fr = fn(staking, 'export async function freshRates(');
  assert.match(fr, /const ok = await A\.fetchFeeRates\(\);\n  if \(ok\) \{ RATES\.read = true; RATES\.failed = false; RATES\.at = Date\.now\(\); \}/);
  assert.doesNotMatch(fr.slice(fr.indexOf('{')), /freshRates\(/, 'never by calling itself');
  assert.match(staking, /get ratesRead\(\) \{ return RATES\.read; \},/);
  const assets = read('src/assets.js');
  assert.match(fn(assets, 'export async function fetchFeeRates('), /setTimeout\(\(\) => abort\.abort\(\), FEERATES_TIMEOUT_MS\)[\s\S]*return true;[\s\S]*catch \{\n    return false;/);
  for (const f of ['export async function prepareJoinReview(', 'export async function prepareSpendReview(', 'export async function prepareUnbond(', 'export async function prepareClaim(']) {
    assert.match(fn(staking, f), /await freshRates\(0\);/, f + ' reads the rate now');
  }
  assert.match(fn(popup, 'function paintStakeStatus('), /STAKE\.rates && STAKE\.rates\.failed \? SW\.ratesFailed : SW\.ratesReading/);
  // Every step's button waits too: the stakes' Take back and Return, the question, a due notice.
  assert.match(bg, /await staking\.freshRates\(\);\n\s*return \{ \.\.\.\(await staking\.listStakes\(\)\), rates: staking\.ratesState\(\) \};/);
  const list = fn(popup, 'async function renderStakes(');
  assert.equal((list.match(/b\.disabled = !ready;/g) || []).length, 2);
  assert.match(question, /join\.disabled = on \|\| !q\.pools\.length \|\| noRates; wd\.disabled = on \|\| \(t\.unlocked && noRates\)/);
  assert.match(fn(popup, 'async function offerWithdrawStep('), /\|\| !ratesReady\(\)\) return;/);
  assert.match(fn(popup, 'async function askIfIdle('), /if \(!ratesReady\(\)\) \{ try \{ STAKE = await rpc\('stakingOverview'\); \} catch \{\} \}/);
});

test('a confirm acts only on the review its card showed, for the wallet open now', () => {
  assert.match(staking, /const newReviewId = \(\) => crypto\.randomUUID\(\);/);
  const take = fn(staking, 'function takeReview(');
  assert.match(take, /Date\.now\(\) - r\.at > REVIEW_MS/);
  assert.match(take, /if \(!pub \|\| !getMnemonic\(\)\) throw new Error\(WALLET_LOCKED\)/);
  assert.match(take, /r\.pub !== pub/);
  assert.match(staking, /function shownKeys\(r\) \{ return r && r\.kind === 'join' \? \['kept', 'fee', 'coin'\] : \['record', 'fee'\]; \}/);
  assert.match(fn(staking, 'export async function confirmStakeStep('), /takeReview\(reviews, id, shown, \['kind', 'txid', 'fee'\]\)/);
  assert.match(bg, /staking\.dropAllReviews\(\);\n  engine\.closeWallet\(\);/);
  assert.match(popup, /rpc\('stakeRecordConfirm', \{ id: rv\.id, shown: \{ kind: 'join', signer: rv\.signer, kept: rv\.kept, fee: rv\.fee, coin: rv\.coin \} \}\)/);
  assert.match(popup, /rpc\('stakeRecordConfirm', \{ id: rv\.id, shown: \{ kind: rv\.kind, signer: rv\.signer, record: rv\.record, fee: rv\.fee \} \}\)/);
});

test('what a failed join says is true of it: kept only while kept (N1); a refusal in plain words (decision 8)', () => {
  const c = fn(staking, 'export async function confirmRecordReview(');
  assert.match(c, /const kept = pendingJoin\(ctx\);\n\s*if \(kept && kept\.createTxid === p\.createTxid\) \{ const k = new Error\(JOIN_KEPT\);/);
  assert.match(c, /const plain = plainRefusal\(e\);\n\s*if \(plain !== e\) throw plain;/);
  assert.match(fn(staking, 'function plainRefusal('), /stakeRecords\.refusalWords\(e\)/);
  assert.match(fn(staking, 'async function sendStep('), /throw plainRefusal\(e\)/);
  const f = fn(popup, 'function stakeFailure(');
  assert.match(f, /msg === JOIN_KEPT \|\| REVIEW_ENDED\.includes\(msg\) \|\| STEP_TEXTS\.includes\(msg\)/);
  const j = fn(popup, 'async function reviewJoin(');
  assert.doesNotMatch(j, /ok\.disabled = false/, 'Confirm is never offered again on a spent review');
  assert.match(css, /\.stake-review \.kv \.v \{ word-break: normal; overflow-wrap: anywhere; \}/);
});

test('a join\'s coin: only from a payment all of whose inputs were this wallet\'s (decision 3)', () => {
  assert.match(staking, /allInputsMine = ins\.length > 0 && ins\.every\(\(o\) => o\.get\(\) != null\);/);
  assert.match(fn(staking, 'export async function keptCoins('), /if \(c\.cosigned\) \{ cosigned \+= BigInt\(c\.atoms\); continue; \}/);
});

test('pools: offered and listed by this key\'s counting stake, a third or more last and said (decision 4)', () => {
  assert.match(fn(staking, 'export async function idleQuestion('), /idleStake\.poolsToOffer\(board, 3, \{ stake: BigInt\(r\.counting \|\| '0'\) \}\)/);
  assert.match(fn(popup, 'function drawPools('), /rankPools\(board, poolShareArgs\(\)\)/);
  assert.match(fn(popup, 'function drawPools('), /SW\.poolLargeNow\(size\.pct\) : SW\.poolLarge\(size\.pct\)/);
  assert.match(fn(popup, 'function poolSizeRow('), /share\.overThird \? \[SW\.rowPoolSize, SW\.poolLarge\(share\.pct\)\] : null/);
  for (const f of ['async function reviewJoin(', 'async function reviewSpend(']) assert.match(fn(popup, f), /poolSizeRow\(rv\.signer\)/, f);
  assert.match(fn(popup, 'async function renderStakes('), /if \(STAKE && STAKE\.supported\) drawPools\(\);/, 'drawn again once the stakes are read');
});

test('the question\'s actions do not scroll: a column with a fixed footer', () => {
  assert.match(question, /c\.className = 'card idle-q';[\s\S]*const body = el\('div', 'idle-body'\), foot = el\('div', 'idle-foot'\);/);
  assert.match(question, /act\.appendChild\(join\); act\.appendChild\(wd\); act\.appendChild\(later\); foot\.appendChild\(act\);/);
  assert.match(css, /\.idle-q \.idle-body \{ flex: 1 1 auto; min-height: 0; overflow-y: auto;/);
  assert.match(css, /\.idle-q \.idle-foot \{ flex: none;/);
});

test('a stake set to be taken back is never signed by itself: a notice, at most once per opening', () => {
  const o = fn(popup, 'async function offerWithdrawStep(');
  assert.match(o, /remindedThisOpening\.add\(next\.txid \+ ':' \+ next\.step\);\n  showStepNotice\(next\);/);
  const n = fn(popup, 'function showStepNotice(');
  assert.match(n, /go\.onclick = async \(\) => \{[\s\S]*stakeReview\(unbond \? 'unbond' : 'claim', \{ txid: d\.txid \}\)/);
  assert.equal((n.match(/rpc\('/g) || []).length, 1);
  assert.doesNotMatch(fn(staking, 'export async function upkeep('), /unbond|claim|withdraw/i);
});

test('the join in flight and a retired join are kept per staking key', () => {
  assert.match(staking, /const PER_KEY = new Set\(\[stakeRecords\.PENDING_JOIN_KEY, stakeRecords\.RETIRED_JOIN_KEY\]\);/);
});
