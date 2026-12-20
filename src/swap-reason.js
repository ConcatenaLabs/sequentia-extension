// What a failed Lightning swap says about itself (#155).
//
// The service answers a failed swap with `error` (a summary) and `detail` (the settlement
// binary's output: a long trace of what it did, "taking pure-LN offer …", ending with why it
// stopped). The cause is the END of that output. Cutting the answer to its first few hundred
// characters kept the trace and dropped the cause, leaving a site a mid-word snippet of the
// trace. These helpers keep the reason apart from the trace, and when a text must be bounded
// they cut the middle or the start of the trace, never the end.

export const REASON_MAX = 300;     // the reason, as a person reads it
export const ERROR_MAX = 600;      // the one-line error stored on the job
export const TRACE_MAX = 800;      // the trace kept for a report, newest lines last

// Cut at a word, never in one.
function wordStart(s, from) {
  // from: index of the first kept character; move forward to the next word start.
  if (from <= 0) return 0;
  if (/\s/.test(s[from - 1]) || /\s/.test(s[from])) { while (from < s.length && /\s/.test(s[from])) from++; return from; }
  while (from < s.length && !/\s/.test(s[from])) from++;
  while (from < s.length && /\s/.test(s[from])) from++;
  return from;
}
function wordEnd(s, to) {
  // to: index just past the last kept character; move back to a word end.
  if (to >= s.length) return s.length;
  if (/\s/.test(s[to]) || /\s/.test(s[to - 1])) { while (to > 0 && /\s/.test(s[to - 1])) to--; return to; }
  while (to > 0 && !/\s/.test(s[to - 1])) to--;
  while (to > 0 && /\s/.test(s[to - 1])) to--;
  return to;
}

// A text no longer than `max`, keeping its END whole: a short head for orientation, then the tail.
export function boundKeepingTail(text, max = ERROR_MAX, headMax = 80) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (s.length <= max) return s;
  const head = headMax > 0 ? s.slice(0, wordEnd(s, Math.min(headMax, max >> 2))) : '';
  const room = max - head.length - 3;
  const tail = s.slice(wordStart(s, s.length - Math.max(room, 8)));
  return (head ? head + ' … ' : '… ') + tail;
}

// The reason alone, tail-first: the last line of a trace, or the text after the last separator
// the vendored client puts between its summary and the service's detail.
export function reasonOf(detail) {
  const lines = String(detail ?? '').split('\n').map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return '';
  return boundKeepingTail(lines[lines.length - 1], REASON_MAX, 0);
}

// Everything but the reason: the trace, newest lines kept.
export function traceOf(detail) {
  const lines = String(detail ?? '').split('\n').map((l) => l.trim()).filter(Boolean);
  if (lines.length < 2) return '';
  const t = lines.slice(0, -1).join('\n');
  if (t.length <= TRACE_MAX) return t;
  const cut = t.slice(t.length - TRACE_MAX);
  return '…' + cut.slice(cut.indexOf('\n') + 1 || 0);
}

// A thrown swap failure -> the job record's fields: `error` (one bounded line, cause last),
// `reason` (the cause alone) and `trace` (what led to it, when the service sent one).
export function swapFailure(e) {
  const msg = String((e && e.message) ?? e ?? '');
  const body = e && typeof e === 'object' ? e.body : null;
  const detail = body && typeof body.detail === 'string' ? body.detail : '';
  if (detail.trim()) {
    const reason = reasonOf(detail);
    const summary = String(body.error || '').trim();
    const out = { error: boundKeepingTail(summary && !reason.includes(summary) ? summary + ' — ' + reason : reason || summary || msg, ERROR_MAX), reason };
    const trace = traceOf(detail);
    if (trace) out.trace = trace;
    return out;
  }
  const error = boundKeepingTail(msg, ERROR_MAX);
  // The vendored client joins its summary and the detail's last lines with " — ": the reason is after it.
  const i = msg.lastIndexOf(' — ');
  return { error, reason: boundKeepingTail(i >= 0 ? msg.slice(i + 3) : msg, REASON_MAX, 0) };
}

// A stored job record as a site should read it: a failure carries its reason, and an error
// written before this was kept is bounded from the front, so its end survives.
export function withReason(rec) {
  if (!rec || typeof rec !== 'object' || !rec.error || rec.reason) return rec;
  const f = swapFailure(String(rec.error));
  return { ...rec, error: f.error, reason: f.reason };
}
