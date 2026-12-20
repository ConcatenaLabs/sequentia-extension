// Review prepares a plan only. A late answer must never open a stale review.
export function reviewWait({ say, busy = async () => false, delay = 1800, timeout = 150000 }) {
  let ended = false, reject;
  const stopped = new Promise((_, no) => { reject = no; });
  stopped.catch(() => {});
  const message = setTimeout(async () => {
    if (!ended) say('Preparing your review. This is taking a little longer…');
    let waiting = false;
    try { waiting = await busy(); } catch {}
    if (!ended) say(waiting
      ? 'Your wallet is finishing an earlier step; preparing your review as soon as it finishes…'
      : 'Preparing your review. This is taking a little longer…');
  }, delay);
  const limit = setTimeout(() => reject(new Error('The review is taking too long. Nothing has been sent. Please try Review again shortly.')), timeout);
  return {
    run: promise => Promise.race([promise, stopped]),
    cancel() { reject(new Error('Review cancelled. Nothing has been sent.')); },
    close(clear = true) { ended = true; clearTimeout(message); clearTimeout(limit); if (clear) say(''); },
  };
}
