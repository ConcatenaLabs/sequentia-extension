// Readability guard, net-outflow summary, and approval display for OpenAMP
// enclave spends (`openampSignSpend` and wallet `prepareTransfer`).
//
// A restricted asset's transfers are disclosed to its issuer by design, so every
// output of an enclave spend is explicit. If any output is confidential or its
// asset or amount cannot be explicitly read, the wallet refuses to offer or
// produce a signature rather than showing an unreadable amount as 0.

import { fmtAtoms } from './util.js';

function addAmt(map, asset, val) {
  const k = String(asset).toLowerCase();
  const prev = map.get(k);
  const v = BigInt(val);
  map.set(k, { asset: prev ? prev.asset : String(asset), value: (prev ? prev.value : 0n) + v });
}

function resolveMeta(assetMeta, asset) {
  let m = assetMeta('oamp:' + asset);
  if (!m || m.ticker === '?') m = assetMeta(asset);
  return m || { ticker: '?', precision: 0 };
}

function formatAssetAmt(assetMeta, asset, value) {
  const m = resolveMeta(assetMeta, asset);
  const label = m.ticker && m.ticker !== '?' ? m.ticker : String(asset).slice(0, 8) + '…';
  return fmtAtoms(BigInt(value), m.precision || 0) + ' ' + label;
}

function assertReadableItems(list, signed = false) {
  const re = signed ? /^-?\d+$/ : /^\d+$/;
  for (const o of list) {
    const raw = signed ? (o && o.delta) : (o && o.value);
    if (!o || !o.asset || raw == null || !re.test(String(raw))) {
      throw new Error('this transaction has an output whose asset or amount cannot be read; refusing to sign');
    }
  }
}

export function assertReadableSpendOutputs(effects) {
  if (!effects || !Array.isArray(effects.outputs)) {
    throw new Error('could not read the outputs of this transaction; refusing to sign');
  }
  if (effects.any_confidential) {
    throw new Error('this transaction has a confidential output whose amount cannot be read; refusing to sign');
  }
  for (const o of effects.outputs) {
    if (!o || !o.asset || o.value == null || !/^\d+$/.test(String(o.value))) {
      throw new Error('this transaction has an output whose asset or amount cannot be read; refusing to sign');
    }
  }
}

// Compute the user's true net delta per asset, explicit fees, and (for clawbacks)
// seized/received/leaving amounts from decoded enclave spend effects.
export function summarizeSpendEffects(effects, { leaf = 'transfer', signedInputs = [], fromScript = null, prevouts = null } = {}) {
  assertReadableSpendOutputs(effects);
  const inputs = Array.isArray(effects.inputs) ? effects.inputs : [];
  const outputs = effects.outputs;
  const signedSet = new Set((signedInputs || []).map((i) => Number(i)));

  // Explicit network fee outputs are never dropped from the review.
  const feeMap = new Map();
  for (const o of outputs) {
    if (o.is_fee) addAmt(feeMap, o.asset, o.value);
  }
  const fees = [...feeMap.values()]
    .filter((x) => x.value > 0n)
    .map((x) => ({ asset: x.asset, value: x.value.toString() }));

  const inputInfo = (inp) => {
    const p = prevouts && prevouts[inp.index];
    if (p && p.asset && p.value != null) return { asset: p.asset, value: BigInt(p.value), script: p.script || '' };
    if (!inp.asset || inp.value == null) {
      throw new Error('could not read an input of this transaction; refusing to sign');
    }
    return { asset: inp.asset, value: BigInt(inp.value), script: '' };
  };

  if (leaf === 'claw') {
    const fromSpk = fromScript ? String(fromScript).toLowerCase() : null;
    const myInSet = new Set((effects.my_inputs_spent || []).map(Number));
    const fromIn = new Map();
    const myIn = new Map();
    for (const inp of inputs) {
      const iv = inputInfo(inp);
      const isMine = !!inp.mine || myInSet.has(inp.index);
      if (isMine) {
        addAmt(myIn, iv.asset, iv.value);
        continue;
      }
      const matchesFrom = !!(fromSpk && iv.script && iv.script.toLowerCase() === fromSpk);
      const isHolder = signedSet.size > 0
        ? signedSet.has(inp.index) && (!fromSpk || !iv.script || matchesFrom)
        : matchesFrom;
      if (isHolder) addAmt(fromIn, iv.asset, iv.value);
    }
    const fromRet = new Map();
    const myOut = new Map();
    const leavingMap = new Map();
    for (const o of outputs) {
      if (o.is_fee) continue;
      const spk = String(o.script || '').toLowerCase();
      if (o.mine) addAmt(myOut, o.asset, o.value);
      else if (fromSpk && spk === fromSpk) addAmt(fromRet, o.asset, o.value);
      else addAmt(leavingMap, o.asset, o.value);
    }
    const seized = [];
    for (const [k, { asset, value }] of fromIn) {
      const ret = fromRet.get(k)?.value || 0n;
      const net = value - ret;
      if (net > 0n) seized.push({ asset, value: net.toString() });
    }
    const allMyAssets = new Set([...myIn.keys(), ...myOut.keys()]);
    const netDeltas = [];
    for (const k of allMyAssets) {
      const inEntry = myIn.get(k);
      const outEntry = myOut.get(k);
      const asset = (inEntry || outEntry).asset;
      const delta = (outEntry ? outEntry.value : 0n) - (inEntry ? inEntry.value : 0n);
      if (delta !== 0n) netDeltas.push({ asset, delta: delta.toString() });
    }
    const received = [...myOut.values()]
      .filter((x) => x.value > 0n)
      .map((x) => ({ asset: x.asset, value: x.value.toString() }));
    const leaving = [...leavingMap.values()]
      .filter((x) => x.value > 0n)
      .map((x) => ({ asset: x.asset, value: x.value.toString() }));
    return { netDeltas, fees, seized, received, leaving };
  }

  // Transfer path: user's true net delta per asset = my_outputs - my_inputs_spent.
  // Explicit/converted fees funded by the user's inputs are included in the user's
  // outflow, while outputs funded by third-party inputs are never attributed as user loss.
  const myInSet = new Set([...(effects.my_inputs_spent || []).map(Number), ...signedSet]);
  const myIn = new Map();
  for (const inp of inputs) {
    if (inp.mine || myInSet.has(inp.index)) {
      const iv = inputInfo(inp);
      addAmt(myIn, iv.asset, iv.value);
    }
  }
  const myOut = new Map();
  const leavingNonFee = [];
  for (const o of outputs) {
    if (o.is_fee) continue;
    if (o.mine) addAmt(myOut, o.asset, o.value);
    else leavingNonFee.push({ asset: o.asset, value: String(o.value) });
  }
  const allAssets = new Set([...myIn.keys(), ...myOut.keys()]);
  const netDeltas = [];
  for (const k of allAssets) {
    const inEntry = myIn.get(k);
    const outEntry = myOut.get(k);
    const asset = (inEntry || outEntry).asset;
    const delta = (outEntry ? outEntry.value : 0n) - (inEntry ? inEntry.value : 0n);
    if (delta !== 0n) netDeltas.push({ asset, delta: delta.toString() });
  }
  return { netDeltas, fees, seized: [], received: [], leaving: leavingNonFee };
}

export function buildOpenampSpendDisplay(origin, review, assetMeta) {
  if (!review || review.anyConfidential) {
    throw new Error('this transaction has a confidential output whose amount cannot be read; refusing to sign');
  }
  const hasNet = Array.isArray(review.netDeltas);
  const hasLeaving = Array.isArray(review.leaving);
  const hasSeized = Array.isArray(review.seized);
  const hasReceived = Array.isArray(review.received);
  const hasFees = Array.isArray(review.fees);
  if (!hasNet && !hasLeaving && !hasSeized) {
    throw new Error('could not read the outputs of this transaction; refusing to sign');
  }
  if (hasNet) assertReadableItems(review.netDeltas, true);
  if (hasLeaving) assertReadableItems(review.leaving, false);
  if (hasSeized) assertReadableItems(review.seized, false);
  if (hasReceived) assertReadableItems(review.received, false);
  if (hasFees) assertReadableItems(review.fees, false);

  const rows = [];
  if (review.recipientAid) {
    rows.push(['Recipient account', review.recipientAid]);
    rows.push(['Recipient checked', review.paysRecipient === true
      ? 'yes — an output pays this account'
      : review.paysRecipient === false
        ? 'NO — no output pays this account'
        : 'could not be checked']);
  }
  rows.push(['Asset', review.ticker || 'restricted asset']);
  rows.push(['Inputs you sign', String(review.inputs)]);
  const claw = review.leaf === 'claw';
  if (claw) rows.unshift(['Swept from', review.fromAid]);

  let deltas = [];
  if (claw) {
    const seizedList = hasSeized && review.seized.length
      ? review.seized
      : [...(hasReceived ? review.received : []), ...(hasLeaving ? review.leaving : [])];
    if (seizedList.length) {
      rows.push(['Seized amount', seizedList.map((o) => formatAssetAmt(assetMeta, o.asset, o.value)).join(', ')]);
    }
    if (hasLeaving && review.leaving.length) {
      rows.push(['Recipient / Third-party outputs', review.leaving.map((o) => formatAssetAmt(assetMeta, o.asset, o.value)).join(', ')]);
    }
    if (hasNet) {
      for (const d of review.netDeltas) {
        if (BigInt(d.delta) === 0n) continue;
        const m = resolveMeta(assetMeta, d.asset);
        deltas.push({ ticker: m.ticker, atoms: String(d.delta), precision: m.precision || 0 });
      }
    } else if (hasReceived) {
      for (const o of review.received) {
        if (BigInt(o.value) === 0n) continue;
        const m = resolveMeta(assetMeta, o.asset);
        deltas.push({ ticker: m.ticker, atoms: String(o.value), precision: m.precision || 0 });
      }
    }
  } else if (hasNet) {
    // True net user balance change per asset (my outputs minus my inputs spent).
    // Includes any explicit or converted fee funded by this wallet's inputs.
    for (const d of review.netDeltas) {
      if (BigInt(d.delta) === 0n) continue;
      const m = resolveMeta(assetMeta, d.asset);
      deltas.push({ ticker: m.ticker, atoms: String(d.delta), precision: m.precision || 0 });
    }
  } else {
    // Fallback when a caller passes leaving + optional fees without netDeltas:
    // include explicit fees so a fee drain can never be omitted.
    const outMap = new Map();
    for (const o of review.leaving) addAmt(outMap, o.asset, o.value);
    if (hasFees) for (const f of review.fees) addAmt(outMap, f.asset, f.value);
    for (const { asset, value } of outMap.values()) {
      if (value === 0n) continue;
      const m = resolveMeta(assetMeta, asset);
      deltas.push({ ticker: m.ticker, atoms: '-' + value.toString(), precision: m.precision || 0 });
    }
  }

  const display = {
    text: claw
      ? origin + ' asks you to authorize a clawback: a disclosed seizure of another holder\u2019s' +
        ' balance in this asset, which you can only do as its issuer.'
      : origin + ' asks you to co-sign a restricted-asset transfer out of your OpenAMP account.',
    rows,
    deltas,
  };
  if (hasFees && review.fees.length) {
    display.fee = review.fees.map((f) => formatAssetAmt(assetMeta, f.asset, f.value)).join(', ');
  }
  if (review.paysRecipient === false) {
    display.warning = 'No output of this transaction pays the account the site named. Do not approve unless you know why.';
  }
  return display;
}
