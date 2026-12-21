// Use the fee asset's precision, including when it has no balance row.
export function sendReviewFee(review, overview, format) {
  const asset = review.feeAssetHex;
  const meta = review.feeMeta || (overview.rows || []).find(row => row.key === asset)
    || (asset === 'BTC' ? { ticker: 'BTC', precision: 8 }
      : asset === overview.policyHex ? { ticker: 'tSEQ', precision: 8 } : null);
  if (!meta || !Number.isInteger(meta.precision)) return 'Fee amount unavailable';
  return format(review.feeEst, meta.precision) + ' ' + meta.ticker;
}
