// The one answer a trade's follow-up gets once the wallet it was started for is no longer the one
// open and unlocked: the wallet was locked (by hand or by the auto-lock), another wallet was made or
// opened, the wallet was removed, or it left or changed its operator. Nothing of the command was
// sent. Its words are not one of the library's refusals (no `refused` kind, nothing the trade engine,
// vendor/user-trade.js, reads as one), so a trade's record is never ended for it: the trade goes on
// from its record once its wallet is open again.
export const WALLET_STOPPED = 'Your wallet was locked or changed: this trade goes on once it is open again.';
export const WALLET_STOPPED_CODE = 'wallet-stopped';

export function walletStopped() {
  const e = new Error(WALLET_STOPPED);
  e.kind = 'stopped';
  e.code = WALLET_STOPPED_CODE;
  return e;
}

export function isWalletStopped(e) {
  return !!e && (e.code === WALLET_STOPPED_CODE || String(e.message || '') === WALLET_STOPPED);
}
