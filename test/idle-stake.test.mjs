// Staking in the extension: the web wallet's rules and words (vendor/stake-records.js,
// vendor/idle-stake.js, vendor/stake-words.js), with the extension's own half: the
// service worker builds, keeps and sends; the popup shows each step's review and asks
// the idle-stake question. The popup, the worker and the staking module are read as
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
const staking = read('src/staking.js');
const bg = read('background.js');
const fn = (src, name) => { const a = src.indexOf(name); assert.ok(a >= 0, name); return src.slice(a, src.indexOf('\n}\n', a)); };
const qStart = popup.indexOf('function showIdleQuestion(');
const question = popup.slice(qStart, popup.indexOf('\n  ask();\n}\n', qStart));

test('the words are the web wallet\'s, unchanged, and plain', () => {
  const all = [...Object.values(IDLE_WORDS).map((v) => (typeof v === 'function' ? v('60 tSEQ', '1.0%', 'Producing its share') : v)), ...allStakeWords()];
  for (const t of all) assert.deepEqual(forbiddenIn(t), [], t);
  assert.match(popup, /import \{ IDLE_WORDS \} from '\.\.\/vendor\/idle-stake\.js';/);
  assert.match(popup, /import \{ STAKE_WORDS, poolName, poolPayout, formatDate \} from '\.\.\/vendor\/stake-words\.js';/);
  assert.doesNotMatch(popup, /toLocaleDateString/, 'every staking date reads "1 Jan 2027" (formatDate)');
  for (const k of ['title', 'why', 'whyMany', 'ask', 'joinHead', 'joinNote', 'noPoolFits', 'noPoolProducing', 'poolLine', 'joinButton', 'takeBackHead',
    'takeBackNow', 'takeBackLater', 'takeBackWhich', 'takeBackButton', 'takeBackLaterButton', 'notNow', 'set', 'checking', 'alreadyInPool', 'readFailed']) {
    assert.match(question, new RegExp(`W\\.${k}\\b`), k);
  }
  assert.doesNotMatch(question, /el\('(?:p|div|h2|h3)', '[^']*', '[A-Z]/, 'no sentence of its own');
  // The steps carry Ambra's names on the stake's line.
  const lines = fn(popup, 'async function renderStakes(');
  for (const k of ['SW.takeBack', 'SW.returnToWallet', 'IDLE_WORDS.takeBackNowButton', 'IDLE_WORDS.keepStaked', 'IDLE_WORDS.reminderDue', 'IDLE_WORDS.reminderSet']) assert.ok(lines.includes(k), k);
  assert.doesNotMatch(lines, /'(?:Unbond|Withdraw)'/);
});

test('the pool card never says a stake of this wallet signs for itself; the buttons have the web wallet\'s names', () => {
  assert.doesNotMatch(popup, /signs for itself/);
  const s = fn(popup, 'function paintStakeStatus(');
  for (const k of ['statusIdle', 'statusNone', 'waitingCoin']) assert.match(s, new RegExp(`IDLE_WORDS\\.${k}`));
  assert.match(popup, /'Move to this pool' : 'Join this pool'/);
  assert.match(html, /<button id="btnDelegate" class="primary">Join this pool<\/button>/);
});

test('joining, moving and leaving are each reviewed before anything is sent', () => {
  assert.doesNotMatch(popup, /\bconfirm\(/, 'no browser dialog stands in for a review');
  assert.doesNotMatch(popup + bg, /stakingDelegate|stakingSpend/, 'no path sends without a review');
  const join = fn(popup, 'async function reviewJoin(');
  assert.match(join, /rpc\('stakeJoinReview'[\s\S]*ok\.onclick = async \(\) => \{[\s\S]*rpc\('stakeRecordConfirm'/);
  const spend = fn(popup, 'async function reviewSpend(');
  assert.match(spend, /rpc\('stakeSpendReview'[\s\S]*ok\.onclick = async \(\) => \{[\s\S]*rpc\('stakeRecordConfirm'/);
  assert.match(fn(staking, 'export async function confirmRecordReview('), /stakeRecords\.commitJoinOnce\(ctx, r\.p\)/,
    'a join is sent only under the join lock, with no other join stored and no delegation live');
  const prep = fn(staking, 'export async function prepareJoinReview(');
  assert.match(prep, /findDelegation\(\{ \.\.\.ctx, hints: \(\) => groups \}, \{ strict: true \}\)/, 'the delegation is read again when Join is pressed');
  assert.match(prep, /stakeRecords\.joinableKeyCoin\(ctx\)/, 'only a coin this wallet paid, and one that leaves the record its next step');
  assert.match(prep, /stakeRecords\.prepareJoin\(ctx, target, \{ keyCoin \}\)/);
  assert.doesNotMatch(staking, /lwk\.buildDelegationCreateTx\(|CREATE_VBYTES|SPEND_VBYTES/, 'never the kit directly, never a fixed size');
  const spendB = fn(staking, 'export async function buildSpend(');
  assert.match(spendB, /stakeRecords\.buildMove\(ctx, deleg, target\)/);
  assert.match(spendB, /stakeRecords\.buildLeave\(ctx, deleg, reclaim\)/);
});

test('asking signs nothing; an answer is kept only once it is carried out', () => {
  const ask = fn(popup, 'async function askIfIdle(');
  assert.doesNotMatch(ask, /stakeRecordConfirm|stakeStepConfirm|stakeJoinReview|stakeUnbondReview/);
  assert.match(question, /join\.onclick = async \(\) => \{[\s\S]*rpc\('stakeDelegationNow'\)[\s\S]*if \(await reviewJoin\(pick, host\)\) await answer\('join'\)/,
    'Join reads the delegation again, then its review in the question; the answer kept once it is sent');
  assert.match(question, /stakeReview\('unbond', \{ txid: t\.txid \}, null, host, \{ txids: \[t\.txid\], answer: 'take-back', withdraw: \[t\.txid\] \}\)/,
    'one named stake per take-back; its answer and reminder go with the confirm, kept by the worker once it is sent');
  assert.match(fn(staking, 'export async function confirmStakeStep('), /if \(remember && Array\.isArray\(remember\.txids\) && remember\.answer\) \{\s*try \{ answerIdle\(remember\); \}/);
  assert.match(question, /await answerFor\(\[t\.txid\], 'take-back-later', \[t\.txid\]\);/, 'a reminder for that stake alone');
  // Only "Not now", "Take back when it unlocks" and "in a pool already" keep an answer before a signature.
  assert.deepEqual((question.match(/answer(?:For\([^,]+,)?\(?\s*'[a-z-]+'/g) || []).map((x) => x.replace(/^answerFor\([^,]+,\s*/, 'answerFor ').replace(/^answer\('/, "answer '")).sort(),
    ["answer 'in-pool'", "answer 'join'", "answer 'later'", "answerFor 'take-back-later'"]);
  const q = fn(staking, 'export async function idleQuestion(');
  assert.match(q, /if \(!r\.complete\) \{ console\.warn\([^\n]*\); return null; \}/, 'every stake read');
  assert.match(q, /try \{ \(\{ board, delegation \} = await strictDelegation\(ctx\)\); \}\n  catch \(e\) \{ console\.warn\([^\n]*\); return null; \}/, 'a failed read asks nothing');
  assert.match(q, /idleStake\.toAsk\(/, 'only stakes not answered before');
  assert.match(q, /idleStake\.poolsToOffer\(board\)/, 'the board\'s own answer: policy in force, a third of all stake at most');
});

test('a stake set to be taken back is never signed by itself: each step is a review, once per opening', () => {
  const o = fn(popup, 'async function offerWithdrawStep(');
  assert.match(o, /rpc\('stakeWithdrawDue'\)/);
  assert.match(o, /remindedThisOpening\.add\(next\.txid \+ ':' \+ next\.step\);\n  showStepNotice\(next\);/);
  // The notice builds and signs nothing: only its button opens the step's review.
  const n = fn(popup, 'function showStepNotice(');
  assert.match(n, /go\.onclick = async \(\) => \{[\s\S]*stakeReview\(unbond \? 'unbond' : 'claim', \{ txid: d\.txid \}\)/);
  assert.equal((n.match(/rpc\('/g) || []).length, 1, 'its one call is Keep staked');
  for (const k of ['dueTitle', 'dueBody', 'returnDueTitle', 'returnDueBody', 'takeBackNowButton', 'keepStaked', 'notNow']) assert.match(n, new RegExp(`W\\.${k}\\b`), k);
  const w = fn(staking, 'export async function withdrawDue(');
  assert.match(w, /idleStake\.withdrawDue\(/);
  assert.match(w, /if \(drop\.length\) setStakeFlag\(drop, false\);/, 'dropped silently once in a pool again');
  assert.match(w, /catch \{ return \[\]; \}/, 'a failed read offers nothing');
  assert.doesNotMatch(w, /buildUnbond|buildClaim|broadcast/, 'it signs nothing');
  assert.doesNotMatch(fn(staking, 'export async function upkeep('), /unbond|claim|withdraw/i, 'nothing about a stake runs by itself');
  assert.match(fn(popup, 'async function renderStakes('), /rpc\('stakeSetFlag', \{ txids: \[s\.txid\], withdraw: false \}\)/, 'Keep staked');
});

test('the join in flight and a retired join are kept per staking key', () => {
  assert.match(staking, /const PER_KEY = new Set\(\[stakeRecords\.PENDING_JOIN_KEY, stakeRecords\.RETIRED_JOIN_KEY\]\);/);
  assert.match(fn(staking, 'export function keyedStore('), /PER_KEY\.has\(key\) \? `\$\{key\}\.\$\{pub\}` : key/);
});

test('a confirm acts only on the review its card showed, for the wallet open now', () => {
  assert.match(staking, /const newReviewId = \(\) => crypto\.randomUUID\(\);/, 'ids never repeat across workers');
  assert.doesNotMatch(staking, /nextRecordReview|nextReview|reviewId\(/, 'no counter');
  const take = fn(staking, 'function takeReview(');
  assert.match(take, /Date\.now\(\) - r\.at > REVIEW_MS/, 'reviews expire');
  assert.match(take, /if \(!pub \|\| !getMnemonic\(\)\) throw new Error\(WALLET_LOCKED\)/, 'never once the wallet locked');
  assert.match(take, /keys\.some\(\(k\) => String\(shown\[k\] \?\? ''\) !== String\(r\.shown\[k\] \?\? ''\)\)/, 'what was shown must match');
  assert.match(fn(staking, 'export async function confirmRecordReview('), /takeReview\(recordReviews, id, shown, \['kind', 'signer', 'txid'\]\)/);
  assert.match(fn(staking, 'export async function confirmStakeStep('), /takeReview\(reviews, id, shown, \['kind', 'txid', 'amount'\]\)/);
  assert.match(bg, /staking\.dropAllReviews\(\);\n  engine\.closeWallet\(\);/, 'a lock drops every review');
  assert.match(popup, /if \(msg\.event === 'locked'\) \{ for \(const x of document\.querySelectorAll\('\.modal'\)\) x\.remove\(\);/);
  assert.match(popup, /rpc\('stakeRecordConfirm', \{ id: rv\.id, shown: \{ kind: 'join', signer: rv\.signer, txid: rv\.txid \} \}\)/);
});

test('a membership is found by the shared finder everywhere, and counted with this wallet\'s coins at the key', () => {
  const f = fn(staking, 'export async function findDelegation(');
  assert.match(f, /stakeRecords\.findDelegation\(\{ \.\.\.ctx, hints: \(\) => groups \}, \{ strict \}\)/);
  assert.doesNotMatch(staking, /recordsFromStakerScript/, 'no finder of the extension\'s own');
  assert.match(fn(staking, 'export async function prepareSpendReview('), /findDelegation\(board, \{ strict: true \}\)/);
  assert.match(bg, /delegation = await staking\.findDelegation\(board, \{ strict: true \}\); \} catch \{ delegationUnread = true; \}/);
  const sum = fn(staking, 'export async function stakedSum(');
  assert.match(sum, /: board, \{ strict: true \}\);/);
  assert.match(sum, /\n    waiting = await waitingAtoms\(\);/, 'key coins counted whether or not a membership is live');
});

test('staking pays tSEQ\'s rate on the node, and the shared floor reads tSEQ\'s rate', () => {
  assert.doesNotMatch(staking, /FEE_RATE_SAT_KVB|feeRate: Number\(/, 'no fixed rate');
  assert.match(staking, /get feeRate\(\) \{ return stakingFeeRate\(\); \}/);
  assert.match(staking, /get policyRate\(\) \{ return stakingPolicyRate\(\); \}/, 'the node\'s minimum and dust at tSEQ\'s rate (shared floorFeeAtoms)');
  assert.match(fn(staking, 'async function signAuthorization('), /\.feeRate\(stakingFeeRate\(\)\)/);
  const fr = fn(staking, 'async function freshRates(');
  assert.match(fr, /await A\.fetchFeeRates\(\);/, 'the rate is read from the node');
  assert.doesNotMatch(fr.slice(fr.indexOf('{')), /freshRates\(/, 'and never by calling itself');
  for (const f of ['export async function prepareJoinReview(', 'export async function prepareSpendReview(', 'export async function prepareUnbond(', 'export async function prepareClaim(']) {
    assert.match(fn(staking, f), /await freshRates\(0\);/, f + ' reads the rate now');
  }
  assert.match(staking, /export function stakingPolicyRate\(\) \{ return Number\(A\.feeRateFor\(getPolicyHex\(\)\)\); \}/);
});

test('a join that was kept says so; a spent review is not offered again; review text wraps between words', () => {
  assert.match(fn(staking, 'export async function confirmRecordReview('), /if \(kept && kept\.createTxid === r\.p\.createTxid\) \{ const k = new Error\(JOIN_KEPT\);/);
  const j = fn(popup, 'async function reviewJoin(');
  assert.doesNotMatch(j, /ok\.disabled = false/, 'Confirm is never offered again on a spent review');
  assert.match(read('popup/ui.css'), /\.stake-review \.kv \.v \{ word-break: normal; overflow-wrap: anywhere; \}/);
});
