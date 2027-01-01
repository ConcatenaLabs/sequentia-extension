// Optional engine.seqdex hooks, keyed by provider method. A read takes
// { origin, method, params }. A signing hook's prepare takes the same and
// returns { params, review, commitment } from the wallet's independent
// reading, without signing, reserving coins or changing the vault.
// confirm receives all five fields and the approval digest. It must rebuild
// the operation, check the wallet commitment and consume the quote once.
// The provider digest is a receipt for the review, never a signing request.
import { sha256 } from '../vendor/btc.js';
import { bytesToHex } from './util.js';
import { makeCodedError } from './staking-provider.js';
import { normalize, hex, approvalDisplay, creditResult, accountResult } from './seqdex-terms.js';

const GROUPS = {
  'paylock': ['dexFillPayLock'],
  'confidential-btc': ['dexSwapConfidentialBtc'],
  'fee-credit': ['getFeeCreditStatus'],
  'perp-vault': ['getPerpAccount', 'openPerpAccount', 'placePerpOrder', 'splicePerpAccount', 'pledgePerpBtc', 'exitPerpAccount'],
  'perp-btc-pairs': ['placePerpOrder'],
};
const READS = new Set(['getPerpAccount', 'getFeeCreditStatus']);

function mismatch(why) {
  throw makeCodedError('SEQDEX_MISMATCH', why + '. Nothing was signed.');
}

function digest(payload, display) {
  const bytes = new TextEncoder().encode(JSON.stringify([payload, display]));
  return bytesToHex(sha256(bytes));
}

// A wallet error can contain private transaction data. Only fixed messages
// and validated result fields go back through the website channel.
async function walletCall(run, project = (r) => r, confirming = false) {
  try {
    const result = await run();
    if (!result || result.ok === false || result.error) throw new Error();
    return project(result);
  } catch (e) {
    if (e?.code === 'SEQDEX_UNAVAILABLE') throw makeCodedError('SEQDEX_UNAVAILABLE', 'This operation is unavailable in this wallet.');
    if (e?.code === 'SEQDEX_MISMATCH') mismatch('The wallet refused a change to the terms');
    throw makeCodedError('SEQDEX_FAILED', confirming
      ? 'The wallet could not confirm the outcome. Check your wallet before trying again.'
      : 'The wallet could not verify the request.');
  }
}

function receipt(method, params, review, result) {
  if (method === 'placePerpOrder') {
    if (result.filled !== params.size || result.state_seq !== String(BigInt(review.state_seq) + 1n)) throw new Error();
    return { filled: result.filled, state_seq: result.state_seq };
  }
  if (params.paylock || params.paylock_covenant) {
    if (!['pending', 'settled'].includes(result.state)) throw new Error();
    return { swapId: hex(result.swapId, 'swap id'), state: result.state };
  }
  return { txid: hex(result.txid, 'transaction id') };
}

export function createSeqdexProvider({ backend, requireConnected, unlocked, ensureOpen, walletGen, requestApproval }) {
  const supported = (name) => {
    const hook = backend?.[name];
    return READS.has(name) ? typeof hook === 'function'
      : typeof hook?.prepare === 'function' && typeof hook.confirm === 'function';
  };
  const names = new Set(Object.values(GROUPS).flat());
  const methods = [...names].filter(supported);
  const features = Object.keys(GROUPS).filter((key) => GROUPS[key].every(supported));

  async function request(origin, method, raw) {
    await requireConnected(origin);
    const params = normalize(method, raw);
    if (!(await unlocked())) throw new Error('the wallet is locked');
    if (!supported(method)) throw makeCodedError('SEQDEX_UNAVAILABLE', method + ' is unavailable in this wallet.');
    await ensureOpen();
    const generation = walletGen();
    const checkWallet = async () => {
      await requireConnected(origin);
      if (!(await unlocked())) throw new Error('the wallet is locked');
      if (walletGen() !== generation) mismatch('The wallet changed');
    };
    const hook = backend[method];
    const intent = { origin, method, params };
    if (READS.has(method)) {
      const result = await walletCall(() => hook(structuredClone(intent)),
        method === 'getFeeCreditStatus' ? (r) => creditResult(params, r) : accountResult);
      await checkWallet();
      return result;
    }

    const plan = await walletCall(() => hook.prepare(structuredClone(intent)));
    let display, payload;
    try {
      const terms = normalize(method, plan.params);
      if (JSON.stringify(terms) !== JSON.stringify(params)) mismatch('The wallet quote differs from the request');
      const commitment = hex(plan.commitment, 'wallet commitment');
      const review = structuredClone(plan.review);
      display = approvalDisplay(origin, method, params, review);
      payload = { ...intent, review, commitment };
    } catch (e) {
      if (e?.code === 'SEQDEX_MISMATCH') throw e;
      mismatch(e?.code === 'INVALID_PARAMS' ? e.message.slice('INVALID_PARAMS: '.length) : 'Unreadable wallet quote');
    }
    await checkWallet();
    const expected = digest(payload, display);
    display.digest = expected;
    return requestApproval(origin, method, display, async (shown) => {
      await checkWallet();
      const { digest: current, ...visible } = display;
      if (shown !== expected || current !== expected || digest(payload, visible) !== expected) mismatch('The approval differs from the terms shown');
      return walletCall(() => hook.confirm({ ...structuredClone(payload), digest: shown }),
        (r) => receipt(method, params, payload.review, r), true);
    });
  }
  return { methods, features, request };
}
