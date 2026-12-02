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
  for (const k of ['title', 'why', 'ask', 'joinHead', 'joinNote', 'noPools', 'poolLine', 'joinButton', 'takeBackHead',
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
  assert.match(question, /stakeReview\('unbond', \{ txid: t\.txid \}, async \(\) => \{ await answerFor\(\[t\.txid\], 'take-back', \[t\.txid\]\); \}, host\)/,
    'one named stake per take-back; its answer and reminder kept once it is signed');
  assert.match(question, /await answerFor\(\[t\.txid\], 'take-back-later', \[t\.txid\]\);/, 'a reminder for that stake alone');
  // Only "Not now", "Take back when it unlocks" and "in a pool already" keep an answer before a signature.
  assert.deepEqual((question.match(/answer(?:For\([^,]+,)?\(?\s*'[a-z-]+'/g) || []).map((x) => x.replace(/^answerFor\([^,]+,\s*/, 'answerFor ').replace(/^answer\('/, "answer '")).sort(),
    ["answer 'in-pool'", "answer 'join'", "answer 'later'", "answerFor 'take-back'", "answerFor 'take-back-later'"]);
  const q = fn(staking, 'export async function idleQuestion(');
  assert.match(q, /if \(!r\.complete\) return null;/, 'every stake read');
  assert.match(q, /try \{ \(\{ board, delegation \} = await strictDelegation\(ctx\)\); \} catch \{ return null; \}/, 'a failed read asks nothing');
  assert.match(q, /idleStake\.toAsk\(/, 'only stakes not answered before');
  assert.match(q, /idleStake\.poolsToOffer\(board\)/, 'the board\'s own answer: policy in force, a third of all stake at most');
});

test('a stake set to be taken back is never signed by itself: each step is a review, once per opening', () => {
  const o = fn(popup, 'async function offerWithdrawStep(');
  assert.match(o, /rpc\('stakeWithdrawDue'\)/);
  assert.match(o, /remindedThisOpening\.add\(next\.txid \+ ':' \+ next\.step\);[\s\S]*stakeReview\(/);
  const w = fn(staking, 'export async function withdrawDue(');
  assert.match(w, /idleStake\.withdrawDue\(/);
  assert.match(w, /if \(drop\.length\) setStakeFlag\(drop, false\);/, 'dropped silently once in a pool again');
  assert.match(w, /catch \{ return \[\]; \}/, 'a failed read offers nothing');
  assert.doesNotMatch(w, /buildUnbond|buildClaim|broadcast/, 'it signs nothing');
  assert.doesNotMatch(fn(staking, 'export async function upkeep('), /unbond|claim|withdraw/i, 'nothing about a stake runs by itself');
  assert.match(fn(popup, 'async function renderStakes('), /rpc\('stakeSetFlag', \{ txids: \[s\.txid\], withdraw: false \}\)/, 'Keep staked');
});

test('the join in flight is kept per staking key', () => {
  assert.match(fn(staking, 'export function keyedStore('), /key === stakeRecords\.PENDING_JOIN_KEY \? `\$\{key\}\.\$\{pub\}` : key/);
});
