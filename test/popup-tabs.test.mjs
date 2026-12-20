import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const read = p => readFileSync(new URL('../' + p, import.meta.url), 'utf8');

test('seven popup tabs share the available width without intrinsic-size overflow', () => {
  const css = read('popup/ui.css');
  const rule = selector => {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const body = css.match(new RegExp('(?:^|\\n)' + escaped + ' \\{([^}]+)\\}'))[1];
    return Object.fromEntries(body.split(';').filter(s => s.includes(':')).map(s => s.trim().split(/:\s*/)));
  };
  const body = rule('body'), wrap = rule('.wrap'), row = rule('.tabs'), tab = rule('.tabs button');
  const labels = [...read('popup/popup.html').matchAll(/<button[^>]*data-tab="[^"]+"[^>]*>([^<]+)<\/button>/g)].map(m => m[1]);
  assert.equal(labels.length, 7);
  assert.equal(row.display, 'flex');
  assert.equal(row.width, '100%');
  assert.equal(tab.flex, '1 1 0');
  assert.equal(tab['min-width'], '0');
  assert.equal(tab.margin, '0');
  const available = parseFloat(body.width) - 2 * parseFloat(wrap.padding);
  const gaps = (labels.length - 1) * parseFloat(row.gap);
  const width = (available - gaps) / labels.length;
  assert.ok(Math.abs(width * labels.length + gaps - available) < 0.001);
  const horizontalPadding = parseFloat(tab.padding.split(' ')[1]);
  assert.ok(width > 44, 'each tab remains a usable click target');
  assert.ok(horizontalPadding <= 2);
  assert.equal(tab['font-size'], '11px');
  assert.ok(width - horizontalPadding * 2 >= 46, 'space for the longest labels in compact type');
  assert.doesNotMatch(row.overflow || '', /hidden|scroll/, 'fit the row rather than hiding tabs');
});
