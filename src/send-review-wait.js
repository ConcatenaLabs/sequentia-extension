// Review prepares a plan only. A late answer must never open a stale review.
export function reviewWait({ say, busy = async () => false, delay = 1800, timeout = 150000 }) {
  let ended = false, reject;
  const stopped = new Promise((_, no) => { reject = no; });
  stopped.catch(() => {});
  return {
    async run(promise) {
      let settled = false;
      const message = setTimeout(async () => {
        if (ended || settled) return;
        say('Preparing your review. This is taking a little longer…');
        let waiting = false;
        try { waiting = await busy(); } catch {}
        if (!ended && !settled) say(waiting
          ? 'Your wallet is finishing an earlier step; preparing your review as soon as it finishes…'
          : 'Preparing your review. This is taking a little longer…');
      }, delay);
      let limit;
      const timedOut = new Promise((_, no) => {
        limit = setTimeout(() => no(new Error('The review is taking too long. Nothing has been sent. Please try Review again shortly.')), timeout);
      });
      try { return await Promise.race([stopped, promise, timedOut]); }
      finally { settled = true; clearTimeout(message); clearTimeout(limit); }
    },
    cancel() { ended = true; reject(new Error('Review cancelled. Nothing has been sent.')); },
    close(clear = true) { ended = true; if (clear) say(''); },
  };
}
