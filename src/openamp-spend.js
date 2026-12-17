// Readability guard and approval display for site-built OpenAMP enclave spends
// (`openampSignSpend`).
//
// A restricted asset's transfers are disclosed to its issuer by design, so every
// output of an enclave spend is explicit. If any output is confidential or its
// asset or amount cannot be explicitly read, the wallet refuses to offer or
// produce a co-signature rather than showing an unreadable amount as 0.

export function assertReadableSpendOutputs(effects) {
  if (!effects || !Array.isArray(effects.outputs)) {
    throw new Error('could not read the outputs of this transaction; refusing to sign');
  }
  if (effects.any_confidential) {
    throw new Error('this transaction has a confidential output whose amount cannot be read; refusing to sign');
  }
  for (const o of effects.outputs) {
    if (!o || !o.asset || o.value == null) {
      throw new Error('this transaction has an output whose asset or amount cannot be read; refusing to sign');
    }
  }
}

export function buildOpenampSpendDisplay(origin, review, assetMeta) {
  if (!review || review.anyConfidential) {
    throw new Error('this transaction has a confidential output whose amount cannot be read; refusing to sign');
  }
  if (!Array.isArray(review.leaving)) {
    throw new Error('could not read the outputs of this transaction; refusing to sign');
  }
  for (const o of review.leaving) {
    if (!o || !o.asset || o.value == null || !/^\d+$/.test(String(o.value))) {
      throw new Error('this transaction has an output whose asset or amount cannot be read; refusing to sign');
    }
  }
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
  const display = {
    text: claw
      ? origin + ' asks you to authorize a clawback: a disclosed seizure of another holder\u2019s' +
        ' balance in this asset, which you can only do as its issuer.'
      : origin + ' asks you to co-sign a restricted-asset transfer out of your OpenAMP account.',
    rows,
    // An enclave spend can carry outputs in another asset (a converted fee),
    // so resolve each one on its own: as a restricted asset first, then as
    // an ordinary Sequentia asset.
    deltas: claw
      ? []
      : review.leaving.map((o) => {
          let m = assetMeta('oamp:' + o.asset);
          if (m.ticker === '?') m = assetMeta(o.asset);
          return { ticker: m.ticker, atoms: '-' + String(o.value), precision: m.precision || 0 };
        }),
  };
  if (review.paysRecipient === false) {
    display.warning = 'No output of this transaction pays the account the site named. Do not approve unless you know why.';
  }
  return display;
}
