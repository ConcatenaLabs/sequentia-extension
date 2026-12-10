// Staking in the extension: the web wallet's rules and words (vendor/stake-records.js,
// vendor/idle-stake.js, vendor/stake-words.js), with the extension's own half: the
// service worker plans, signs once on Confirm and sends, and reads where the wallet stands
// from the chain each time; the popup shows each step's review and asks the idle-stake question. The popup, the worker and the staking module are read as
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

test('the staking screens name the network as the web wallet does, never the parent chain', () => {
  assert.match(stakeScreens, /const NETWORK_ROW = \['Network', 'Sequentia testnet'\];/);
  assert.doesNotMatch(stakeScreens, PROTOCOL);
  assert.doesNotMatch(stakeScreens, /'Sequentia \(testnet\)/);
});

test('the pool card is the rule\'s R4: one row, its words and buttons from the shared words, steps only where the row allows', () => {
  assert.doesNotMatch(popup, /signs for itself/);
  const s = fn(popup, 'function paintStakeStatus(');
  for (const k of ['SW.couldNotRead', 'SW.reload', 'SW.stepHeld', 'SW.stepUnseen', 'SW.stepAgain', 'SW.moveAgain', 'SW.leaveAgain', 'SW.inPoolRow',
    'SW.moveButton', 'SW.leaveButton', 'SW.joinHeld', 'SW[REJOIN_WORDS[row]]', 'SW.joinAgain', 'SW.chooseAnother', 'SW.notInPool', 'SW.joinButton',
    'SW.joinUsed', 'SW.noticeEarlier', 'S.answer']) assert.ok(s.includes(k), k);
  assert.match(popup, /const REJOIN_WORDS = \{ 6: 'joinLate', 7: 'joinPaid', 8: 'joinPayHeld', 9: 'joinUnseen' \};/);
  assert.doesNotMatch(popup, /waitingCoin|cosignedCoin|joinUses|rowReplaces|JOIN_KEPT|unsureStep|droppedBy|otherJoinWaiting|noticeDropped|JOIN_HALF/, 'none of the words the rule removed');
  // The way out, quietly, wherever a join can be made again (rows 6 to 9).
  assert.match(s, /\} else if \(REJOIN_WORDS\[row\]\) \{[\s\S]*next\.appendChild\(sendAllHomeButton\(say\)\);/);
  assert.match(s, /go\.disabled = !ready \|\| !poolStepAllowed\(goLabel === SW\.moveButton \? 'move' : 'join'\);/);
  assert.match(s, /leave\.disabled = !ready \|\| !poolStepAllowed\('leave'\);/);
  // Said once: taken by the worker, then kept for this popup's life, each sentence once with its
  // families; an earlier version's join not while the state cannot be read.
  assert.match(s, /const had = STAKE_NOTICES\.find\(\(x\) => x\.kind === n\.kind\);/);
  assert.match(s, /else STAKE_NOTICES\.push\(\{ kind: n\.kind, txids: n\.txid \? \[n\.txid\] : \[\] \}\);/);
  assert.match(s, /if \(n\.kind === 'earlier' && row === 1\) continue;/);
  assert.match(fn(staking, 'export async function stakedSum('), /if \(st\.record && st\.state === 'in-pool'\) delegation/, 'a membership being left is not counted twice');
  assert.match(staking, /export const STATEMENT_RULE_HEIGHTS = Object\.freeze\(\{ testnet: null \}\);/);
  assert.match(fn(staking, 'export function stakeCtx('), /statementRuleHeight: statementRuleHeight\(\),/);
  const sum = fn(staking, 'export async function stakedSum(');
  assert.match(sum, /const k = keptReading\(last\);/, 'the pool part is the last reading\'s, ten minutes at most');
  assert.match(sum, /if \(st\.state === 'unknown'\) \{\n[\s\S]*atoms: \(stakes \+ del \+ wt\)\.toString\(\), stakes: stakes\.toString\(\),/);
  assert.match(fn(staking, 'export function stakeCtx('), /get feeRate\(\) \{ try \{ return stakingFeeRate\(\); \} catch \{ return undefined; \} \},/);
  assert.match(fn(staking, 'export function stakeCtx('), /get policyRate\(\) \{ try \{ return stakingPolicyRate\(\); \} catch \{ return undefined; \} \},/);
  // What is said once, and what is withdrawn, are taken only by the pool card's reading.
  const now = fn(staking, 'export async function stakingStateNow(');
  assert.match(now, /if \(takeNotices\) \{\n\s*try \{ notices = \(stakeRecords\.takeNotice\(ctx\)/);
  assert.match(now, /try \{ withdrawn = stakeRecords\.takeWithdrawn\(ctx\) \|\| \[\]; \}/);
  assert.match(bg, /staking\.stakingStateNow\(board, \{ notices: true \}\)/);
  assert.equal((staking.match(/stakingStateNow\(board, \{ notices: true \}\)/g) || []).length, 0, 'no other reader takes them');
  // Sent through the wallet's own sends; a refusal reaches the module in the explorer's own words.
  assert.match(fn(staking, 'export function stakeCtx('), /try \{ return \(await broadcastOwnHex\(hex\)\)\.txid; \}\n\s*catch \(e\) \{\n\s*const words = explorerWords\(\(e && e\.message\) \|\| e\);/);
  // A transaction a live note names stays in the replay of the wallet's own sends: no reading forgets it.
  assert.doesNotMatch(fn(staking, 'export async function stakingStateNow('), /forgetOwnTx/);
  assert.match(staking, /export const KEPT_READING_MS = 10 \* 60_000;\nfunction keptReading\(last\) \{ return last && last\.at && Date\.now\(\) - last\.at <= KEPT_READING_MS \? last : null; \}/);
  assert.match(s, /if \(STAKE\.kept && STAKE\.kept\.at\) lines\.push\(SW\.keptReading\(/, 'said with the time it was read at');
  assert.match(bg, /findDelegation\(await staking\.fetchPools\(\)\.catch\(\(\) => null\), \{ strict: true \}\);\n\s*REWARD_DELEGATED/, 'the reward pass reads completely');
  assert.match(html, /<div class="hide" id="stakeNext"/);
});

test('one model: every step is planned unsigned and signed on Confirm, as shown or not at all', () => {
  const j = fn(staking, 'export async function prepareJoinReview(');
  assert.match(j, /stakeRecords\.planJoin\(ctx, target, \{ keyCoin, family \}\)/);
  const code = (t) => t.split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');
  assert.doesNotMatch(code(j), /executeJoin|prepareJoin\(ctx|signPset|commitJoin/, 'a review signs nothing');
  const sp = fn(staking, 'export async function prepareSpendReview(');
  assert.match(sp, /stakeRecords\.planMove\(ctx, asDeleg\(record\), target\) : stakeRecords\.planLeave\(ctx, asDeleg\(record\)\)/);
  assert.doesNotMatch(sp, /execute|buildDelegationSpendTx|send(Move|Leave)/);
  assert.match(j, /if \(!poolStepAllowed\(now, 'join'\)\) \{ const e = new Error\(stakeRecords\.STEP_WAITS\);/, 'a join only in the rows that allow one');
  assert.match(sp, /if \(!poolStepAllowed\(now, 'leave'\)\) \{ const e = new Error\(stakeRecords\.STEP_WAITS\);/);
  assert.match(fn(staking, 'export async function prepareUnbond('), /stakeRecords\.planUnbond\(ctx, state\)/);
  assert.match(fn(staking, 'export async function prepareClaim('), /stakeRecords\.planClaim\(ctx, state\)/);
  const c = fn(staking, 'export async function confirmRecordReview(');
  assert.match(c, /await freshRates\(0\);[\s\S]*stakeRecords\.executeJoin\(ctx, r\.plan\)[\s\S]*stakeRecords\.sendJoin\(ctx, p\)/, 'rates read again, both signed, then sent in this action');
  assert.match(c, /stakeRecords\.executeMove\(ctx, r\.plan, asDeleg\(record\)\)/);
  assert.match(c, /stakeRecords\.executeLeave\(ctx, r\.plan, asDeleg\(record\), reclaimAddress\(\)\)/);
  assert.match(c, /stakeRecords\.sendMove\(ctx, built, r\.plan\) : await stakeRecords\.sendLeave\(ctx, built, r\.plan\)/);
  assert.doesNotMatch(staking, /commitJoin|resumeJoin|keptKeyCoins|joinableKeyCoin|PENDING_JOIN_KEY|RETIRED_JOIN_KEY|replacementFeeAtoms/, 'nothing kept to send later');
  const st = fn(staking, 'export async function confirmStakeStep(');
  assert.match(st, /await freshRates\(0\);[\s\S]*stakeRecords\.executeUnbond\(ctx, r\.plan, state\)[\s\S]*stakeRecords\.executeClaim\(ctx, r\.plan, state, r\.address\)/);
  // The payment is built unsigned and signed only on Confirm, and only on the coins it named.
  const sign = fn(read('src/engine.js'), 'export async function signPlannedPayment(');
  assert.match(sign, /spendableCoins\(\)\.map/, 'checked against the coins the kit signs, those at the staking address included');
  assert.match(sign, /if \(!inputs\.every\(\(i\) => have\.has\(i\.txid \+ ':' \+ i\.vout\)\)\) throw stepChanged\(\);/);
  assert.match(fn(staking, 'async function signPlannedAuthorization('), /const e = new Error\(stakeRecords\.STEP_CHANGED\); e\.code = 'step-changed';/);
  assert.doesNotMatch(staking, /lwk\.buildDelegationCreateTx\(|CREATE_VBYTES|SPEND_VBYTES/, 'never the kit directly, never a fixed size');
  // The popup opens a changed review again, with today's figures.
  for (const f of ['async function reviewJoin(', 'async function reviewSpend(', 'async function stakeReview(']) {
    assert.match(fn(popup, f), /if \(e\.message === STEP_CHANGED\)/, f);
  }
});

test('no staking step before this session\'s first read of today\'s fees, and a failed read is never fresh', () => {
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

test('a failed step says the module\'s sentence; no answer says it cannot tell; a take-back\'s refusal in plain words', () => {
  const c = fn(staking, 'export async function confirmRecordReview(');
  assert.equal((c.match(/catch \(e\) \{ throw stepWords\(e\); \}/g) || []).length, 2, 'a join\'s and a move\'s or leave\'s send');
  const w = fn(staking, 'function stepWords(');
  assert.match(w, /if \(e && e\.code === 'no-answer'\) \{ const n = new Error\(STAKE_WORDS\.noAnswer\);/);
  assert.match(fn(staking, 'function plainRefusal('), /stakeRecords\.refusalWords\(e\)/);
  assert.match(fn(staking, 'export async function confirmStakeStep('), /throw plainRefusal\(e\)/);
  const f = fn(popup, 'function stakeFailure(');
  assert.match(f, /const shared = STEP_TEXTS\.includes\(msg\) \|\| msg\.startsWith\(SW\.joinShort\(/);
  assert.match(f, /msg\.startsWith\(notTaken\)/, 'the network\'s refusal of a step, in its sentence');
  for (const k of ['earlierHeld', 'noteFailed', 'signedDiffers', 'joinNotFamily', 'noAnswer']) assert.match(popup, new RegExp(`STAKE_WORDS\\.${k}[,\\]]`), k);
  assert.match(f, /REVIEW_ENDED\.includes\(msg\) \|\| shared \? msg : 'Failed: ' \+ msg/);
  const j = fn(popup, 'async function reviewJoin(');
  assert.doesNotMatch(j, /ok\.disabled = false/, 'Confirm is never offered again on a spent review');
  assert.match(css, /\.stake-review \.kv \.v \{ word-break: normal; overflow-wrap: anywhere; \}/);
  // The way out refused as a conflict with an earlier step: R5's sentence, in either mode's review.
  assert.match(fn(popup, 'function wayOutWords('), /return answerClass\(new Error\(explorerWords\(\(e && e\.message\) \|\| e\)\)\)\.kind === 'conflict' \? SW\.earlierHeld : null;/);
  assert.match(popup, /st\.textContent = wayOutWords\(e\) \|\| \('Failed: ' \+ refusalShown\(e\)\);/);
  assert.match(popup, /st\.textContent = wayOutWords\(e\) \|\| e\.message;/);
});

test('coins at the staking address are the wallet\'s: the kit counts and spends them; a join takes one that fits', () => {
  const eng = read('src/engine.js');
  assert.equal((eng.match(/new Wollet\(network, signer\.wpkhSlip77Descriptor\(\), signer\.stakerPublicKey\(\)\)/g) || []).length, 2);
  assert.match(eng, /wollet = new Wollet\(network, signer\.wpkhSlip77Descriptor\(\), signer\.stakerPublicKey\(\)\);\n[^\n]*\n[^\n]*\n  wollet\.checkStakingKey\(signer\);/, 'the key checked after the wallet is built');
  assert.match(eng, /w2\.checkStakingKey\(signer\);/);
  const ctxSrc = fn(staking, 'export function stakeCtx(');
  assert.match(ctxSrc, /getWollet\(\)\.stakingKeyCoins\(\)/);
  assert.match(ctxSrc, /c\.asset === policy && !c\.confidential && c\.spendable/);
  assert.match(fn(staking, 'export async function prepareJoinReview('), /await syncFresh\(\);[\s\S]*stakeRecords\.keyCoinFor\(ctx\)/, 'chosen after a fresh scan');
  assert.doesNotMatch(bg, /keptCoins|waitingJoinable|cosigned/, 'never counted again beside the balance');
  // Whatever the kit signs reads the spendable coins (those at the staking address included); what
  // a site or the covenant fill host signs from a coin's derivation reads the descriptor's alone.
  assert.match(fn(eng, 'export function otherConfidentialCoins('), /for \(const u of spendableCoins\(\)\)/);
  assert.match(fn(eng, 'export async function prepareConfidentialSend('), /const coins = spendableCoins\(\);/);
  assert.match(fn(eng, 'export function utxosSerialized('), /utxos = wollet\.utxos\(\);/);
  const dex = read('src/dex.js');
  assert.match(fn(dex, 'function explicitHeld('), /for \(const u of engine\.spendableCoins\(\)\)/);
  assert.match(dex, /const utxos = engine\.getWollet\(\)\.utxos\(\);[\s\S]*for \(const u of engine\.spendableCoins\(\)\) \{/);
});

test('a confirmed coin only; no record sped up; notes per key; failed reads stop; an old kit offers no staking', () => {
  const eng = read('src/engine.js');
  // A join's payment: the shared paymentCoins (confirmed, explicit tSEQ, largest first), the fewest
  // the kit builds it from; where the tSEQ is when they do not cover it, in the shared words.
  const build = fn(staking, 'function buildPayment(');
  assert.match(build, /const coins = \[\.\.\.first, \.\.\.stakeRecords\.paymentCoins\(joinCoins\(\), getPolicyHex\(\)\)\.filter\(\(c\) => !firstKeys\.has\(key\(c\)\)\)\];/, 'a family\'s must coins first');
  assert.match(build, /for \(let k = first\.length \? first\.length : coins\.length \? 1 : 0; k <= coins\.length; k\+\+\)/, 'the must coins alone first, then one more at a time');
  assert.match(build, /const pick = coins\.slice\(0, k\)/, 'the fewest, one more at a time');
  assert.match(build, /throw stakeRecords\.joinShortError\(last, coins\.reduce\(\(t, c\) => t \+ c\.atoms, 0n\)\);/, 'no fixed margin: the kit\'s figure');
  const rv = fn(staking, 'export async function prepareJoinReview(');
  assert.match(rv, /if \(!e \|\| e\.code !== 'join-short' \|\| e\.need == null\) throw e;\n\s*const where = stakeRecords\.joinCoinsShort\(joinCoins\(\), getPolicyHex\(\), e\.need\);/);
  assert.match(rv, /where === 'arriving' \? STAKE_WORDS\.joinCoinsArriving\n\s*: where === 'confidential' \? STAKE_WORDS\.joinCoinsConfidential\n\s*: STAKE_WORDS\.joinShort\(/);
  assert.doesNotMatch(rv, /2n \* stakeRecords\.feeFor/, 'no fixed margin');
  const kept = fn(staking, 'export async function keptReadingNow(');
  assert.match(kept, /const counted = k && \(BigInt\(k\.delegation \|\| '0'\) > 0n \|\| BigInt\(k\.waiting \|\| '0'\) > 0n\);\n  return counted \? \{ at: k\.at \} : null;/, 'said only when something is counted');
  assert.match(fn(staking, 'async function planAuthorization('), /async function planAuthorization\(controller, atoms, \{ must = null, free = null \} = \{\}\) \{\n  return withWollet\(\(\) => withOwnTxsFreed\(free, async \(\) => \{\n    const pset = buildPayment\(controller, atoms, must\);/);
  assert.match(fn(staking, 'async function signAuthorization('), /buildPayment\(controller, atoms\)/);
  assert.doesNotMatch(staking, /confirmedOwnTxids|paymentOutpoints|ownBack/, 'no walk through unconfirmed ancestors, no explorer question');
  assert.match(fn(staking, 'export async function joinCostAtoms('), /await freshRates\(0\);\n[\s\S]*await syncFresh\(\);\n  const ctx = stakeCtx\(\);/, 'what a join costs is read after a scan, as its review is');
  assert.match(bg, /stakeRecordsLib\.forgetStakeNotes\(globalThis\.localStorage, engine\.getSigner\(\)\.stakerPublicKey\(\)\)/, 'notes go with a removed wallet');
  assert.doesNotMatch(fn(staking, 'export function stakeCtx('), /forgetOwnTx/, 'no guard of the earlier rules');
  // R7: own down to a block (the rule Max counts by); a payment not read yet judged after a scan, else
  // "cannot tell yet" (null), never anyone else's.
  const own = fn(staking, 'export function stakeCtx(');
  assert.match(own, /const judge = \(\) => \{ try \{ return walletTxList\(\)\.some\(\(t\) => t\.txid === id\) \? ownUnconfirmed\(\)\(id\) : null; \} catch \{ return null; \} \};/);
  assert.match(own, /if \(own == null\) \{ try \{ await syncFresh\(\); \} catch \{\} own = judge\(\); \}\n      return own;/);
  assert.match(fn(eng, 'async function speedUpSeq('), /if \(isRecordTx\(txid\)\) throw new Error\(RECORD_NOT_SPED\);/);
  assert.match(fn(eng, 'export async function autoSpeedUp('), /const steps = stakeTxIds\(\);[\s\S]*&& !steps\.has\(t\.txid\)\)/);
  // A pool step's own transactions by kind (the shared recordTxids): a record and a payment are never
  // sped up; a waiting leave may be.
  assert.match(fn(eng, 'export function stakeTxKinds('), /return recordTxids\(\{ findDelegationRecords \}, mine, txs, known, _recordTxCache\);/);
  assert.match(fn(eng, 'export function stakeTxIds('), /if \(kind !== 'leave'\) out\.add\(txid\);/);
  assert.match(popup, /if \(!t\.height && t\.stakeStep\) mid\.appendChild\(el\('div', 'sub', STAKE_WORDS\.rowStakeStep\)\);/);
  assert.match(popup, /if \(!t\.height && dev && !kids\[t\.txid\] && !t\.stakeStep\) \{/, 'no Speed up on a pool step\'s row');
  assert.match(fn(popup, 'function paintStakeStatus('), /if \(NOTICES_FOR !== STAKE\.stakerKey\) \{ STAKE_NOTICES\.length = 0; NOTICES_FOR = STAKE\.stakerKey; \}/);
  const j = fn(staking, 'export async function prepareJoinReview(');
  assert.match(j, /try \{ await syncFresh\(\); if \(!family\) keyCoin = await stakeRecords\.keyCoinFor\(ctx\); \}\n  catch \{ const e = new Error\(STAKE_WORDS\.coinsNotRead\);/, 'a failed scan or coin read stops the review');
  assert.doesNotMatch(fn(staking, 'export function stakeCtx('), /catch \{ coins = \[\]; \}/);
  assert.match(fn(staking, 'export function supported('), /return stakeRecords\.delegationSupported\(lwk\)/);
});



test('pools: offered and listed by this key\'s counting stake, a third or more last and said', () => {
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
});

test('nothing is done by itself: no upkeep alarm, and every key\'s stored join dropped at start', () => {
  assert.doesNotMatch(staking, /export async function upkeep\(/);
  assert.match(bg, /chrome\.alarms\.clear\('stakeUpkeep'\)/);
  assert.doesNotMatch(bg, /chrome\.alarms\.create\('stakeUpkeep'/);
  assert.match(bg, /hydrateShim\(\)\.then\(\(\) => \{\n\s*const n = staking\.dropLegacyJoins\(\);/);
});

// A once-sentence goes with its ending: the popup keeps each sentence once with the join families
// it was said for, and withdraws them as the worker hands back `withdrawn`, in any row.
test('a taken "this join did not go through" is withdrawn with its ending, in any row; one said for two stays while either holds', () => {
  const body = fn(popup, 'function withdrawTakenNotices(') + '\n}';
  const make = new Function('STAKE_NOTICES', body + '\nreturn withdrawTakenNotices;');
  const list = [{ kind: 'used', txids: ['a', 'b'] }, { kind: 'earlier', txids: ['e'] }];
  const withdraw = make(list);
  withdraw(['a']);
  assert.deepEqual(list.map((n) => [n.kind, n.txids]), [['used', ['b']], ['earlier', ['e']]]);
  withdraw(['b', 'e']);
  assert.deepEqual(list.map((n) => n.kind), ['earlier'], 'an earlier version\'s join is not an ending a block undoes');
  const paint = fn(popup, 'function paintStakeStatus(');
  assert.ok(paint.indexOf('withdrawTakenNotices(S.withdrawn)') < paint.indexOf('if (row === 1)'), 'before the row is looked at');
});

test('a pool step only in the rows that allow it: a join in rows 6 to 10, a move or a leave in rows 3 and 4', () => {
  for (const [src, name] of [[popup, 'function poolStepAllowed('], [staking, 'export function poolStepAllowed(']]) {
    let body = fn(src, name).replace(/^export /, '') + '\n}';
    const f = src === popup
      ? (st, step) => new Function('STAKE', body + '\nreturn poolStepAllowed;')({ staking: st })(step)
      : (st, step) => new Function('JOIN_ROWS', 'SPEND_ROWS', body + '\nreturn poolStepAllowed;')([6, 7, 8, 9, 10], [3, 4])(st, step);
    for (let r = 1; r <= 10; r++) {
      assert.equal(f({ row: r }, 'join'), r >= 6, `${name} join in row ${r}`);
      assert.equal(f({ row: r }, 'move'), r === 3 || r === 4, `${name} move in row ${r}`);
      assert.equal(f({ row: r }, 'leave'), r === 3 || r === 4, `${name} leave in row ${r}`);
    }
  }
  assert.match(staking, /export const JOIN_ROWS = Object\.freeze\(\[6, 7, 8, 9, 10\]\);\nexport const SPEND_ROWS = Object\.freeze\(\[3, 4\]\);/);
});

test('a join again is planned from the family\'s coins, never from the replay of the wallet\'s own sends', () => {
  const j = fn(staking, 'export async function prepareJoinReview(');
  assert.match(j, /const family = now\.row >= 6 && now\.row <= 9 \? now\.family : null;/);
  assert.doesNotMatch(j, /forgetOwnTx/, 'the family stays in the replay outside its own build');
  // Out of the replay for the build and its signing alone, from a scan, and put back at once.
  const eng = read('src/engine.js');
  const freed = fn(eng, 'export async function withOwnTxsFreed(');
  assert.match(freed, /for \(const t of txids\) forgetOwnTx\(t\);\n  try \{\n    const u = await client\.fullScan\(wollet\);/);
  assert.match(freed, /\} finally \{\n    _ownTxRing\.push\(\.\.\.keep\);\n    try \{ reapplyOwnTxs\(\); \} catch \{\}/);
  assert.match(fn(eng, 'export async function signPlannedPayment('), /return withWollet\(\(\) => withOwnTxsFreed\(free, async \(\) => \{/);
  assert.match(j, /if \(!family\) keyCoin = await stakeRecords\.keyCoinFor\(ctx\);/, 'a coin at the staking address only in row 10');
  assert.match(popup, /button\(SW\.joinAgain, 'stakeJoinAgain'/);
  assert.match(bg, /try \{ A\.policyFeeRate\(\); \} catch \{ throw new Error\(STAKE_WORDS\.sendAllNoFee\); \}/);
  assert.match(popup, /el\('button', 'ghost tiny', SW\.sendAllToSelf\)/, 'the way out says the shared words');
});

test('an own transaction the explorer has lost twice leaves the replay, unless a live staking note names it', () => {
  const eng = read('src/engine.js');
  const prune = fn(eng, 'async function pruneOwnTxs(');
  assert.match(prune, /if \(status === 404\) e\.misses = \(e\.misses \|\| 0\) \+ 1;\n\s*else if \(status === 200\) e\.misses = 0;/, 'one miss is not enough');
  assert.match(prune, /if \(\(e\.misses \|\| 0\) >= 2 && !kept\.includes\(txid\)\) gone \+= forgetOwnTx\(txid\);/);
  assert.match(fn(eng, 'export async function sync('), /if \(await pruneOwnTxs\(\)\) \{\n\s*const again = await withWollet\(\(\) => client\.fullScan\(wollet\)\);/, 'read again without them at once');
  assert.match(prune, /const replayed = _ownTxRing\.map/, 'every replayed send, at every scan');
  assert.match(staking, /setKeptTxids\(\(\) => \{ try \{ return stakeRecords\.liveNoteTxids\(stakeCtx\(\)\); \} catch \{ return \[\]; \} \}\);/);
});

test('a send of the Send screen joins the replay of the wallet\'s own sends, as its transaction', () => {
  const eng = read('src/engine.js');
  const note = fn(eng, 'function noteOwnTx(');
  assert.match(note, /const tx = finalized && typeof finalized\.extractTx === 'function' \? finalized\.extractTx\(\) : finalized;/, 'a finalized PSET is kept as its transaction');
  // Held at once and kept, as the transaction: the kit takes a transaction, not the PSET finalize answers.
  assert.match(fn(eng, 'export async function confirmSend('), /const tx = finalized\.extractTx\(\);\n\s*try \{ wollet\.applyTransaction\(tx\); \} catch \{\}\n\s*noteOwnTx\(tx\);/);
  assert.doesNotMatch(eng + read('src/dex.js'), /applyTransaction\(finalized\)/, 'no send hands the kit the PSET');
});
