import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { sendReviewFee } from '../src/send-review-fee.js';
const popup = readFileSync(new URL('../popup/popup.js', import.meta.url), 'utf8');
const format = new Function(popup.slice(popup.indexOf('function fmtAtoms('), popup.indexOf('// An amount a person reads')) + '; return fmtAtoms;')();
for (const mode of ['user', 'developer']) {
  for (const [asset, precision, ticker, value, expected] of [
    ['BTC', 8, 'BTC', '1234', '0.00001234 BTC'],
    ['policy', 8, 'tSEQ', '250000', '0.0025 tSEQ'],
    ['token', 2, 'USD', '123', '1.23 USD'],
    ['whole', 0, 'WHOLE', '0', '0 WHOLE'],
    ['large', 8, 'BIG', '9007199254740993', '90071992.54740993 BIG'],
  ]) test(`${mode} review fee uses ${ticker} units`, () => {
    const review = { feeAssetHex: asset, feeEst: value, feeMeta: { precision, ticker } };
    const text = sendReviewFee(review, { mode, rows: [] }, format);
    assert.equal(text, expected);
    assert.doesNotMatch(text, /atoms/);
  });
}
test('review uses fee metadata even when the fee asset is absent from the balance', () => {
  assert.equal(sendReviewFee({ feeAssetHex: 'token', feeEst: '120', feeMeta: { precision: 2, ticker: 'USD' } }, { rows: [] }, format), '1.2 USD');
  assert.equal(sendReviewFee({ feeAssetHex: 'BTC', feeEst: '1' }, { rows: [] }, format), '0.00000001 BTC');
  assert.match(popup, /sendReviewFee\(rv, OV, fmtAmount\)/);
  assert.doesNotMatch(popup, /rv\.feeEst \+ ' atoms'/);
});
