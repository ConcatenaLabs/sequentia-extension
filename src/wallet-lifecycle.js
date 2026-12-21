import { walletStopped } from './wallet-stopped.js';
const GENERATION_KEY = 'ext.walletGeneration';
let generation = crypto.randomUUID();
let changing = 0;
let revision = 0;
let writes = Promise.resolve();
function persist() {
  const value = generation;
  writes = writes.catch(() => {}).then(() => chrome.storage.session.set({ [GENERATION_KEY]: value }));
  return writes;
}
export const walletReady = (async () => {
  if (!globalThis.chrome?.storage?.session) return;
  const initial = revision;
  const stored = await chrome.storage.session.get([GENERATION_KEY, 'ext.session.mnemonic']);
  if (revision !== initial) return;
  if (stored['ext.session.mnemonic'] && stored[GENERATION_KEY]) generation = stored[GENERATION_KEY];
  else await persist();
})();
export const walletGeneration = () => generation;
export function invalidateWallet() {
  revision++;
  generation = crypto.randomUUID();
  const saved = persist();
  saved.catch(() => {});
  try { chrome.runtime.sendMessage({ scope: 'wallet-lifecycle', event: 'stopped' }).catch(() => {}); } catch {}
  return saved;
}
export function beginWalletChange() { changing++; invalidateWallet(); }
export function endWalletChange() { changing--; return invalidateWallet(); }
export function walletGuard(expected, guard = () => true) {
  return () => !changing && expected === generation && guard();
}
export function checkWallet(expected, guard) {
  if (!walletGuard(expected, guard)()) throw walletStopped();
}
