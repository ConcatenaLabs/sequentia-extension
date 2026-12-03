// A site's signPset is read and signed by the kit and nothing else: when the kit refuses, the
// refusal is what the site hears, before any approval, and nothing is signed. No byte reader is left
// for a refusal to fall back to: src/psetbytes.js only takes key origins off a PSET the wallet
// signed, and describes nothing. The refusals themselves, on a private chain through this router
// and the web wallet's page channel alike (a coin's asset written as another among them), are
// test/regtest/signpset-scope.mjs.
//   node --test test/site-pset-no-fallback.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

const src = (f) => readFileSync(new URL('../src/' + f, import.meta.url), 'utf8');

// The router's signPset case, from its `case` to the next one.
function signPsetCase() {
  const s = src('provider-router.js');
  const start = s.indexOf("case 'signPset': {");
  assert.ok(start > 0, 'the router has a signPset case');
  const end = s.indexOf('\n    case ', start + 1);
  return s.slice(start, end);
}

test('the router reads a site\'s PSET only through the kit, and a refusal is not caught', () => {
  const c = signPsetCase();
  const read = c.indexOf('engine.describeSitePset(');
  const ask = c.indexOf('requestApproval(origin, \'signPset\'');
  assert.ok(read > 0 && ask > read, 'the kit reads it before the approval is asked for');
  assert.ok(!/\btry\b/.test(c.slice(0, ask)), 'nothing catches the kit\'s refusal before the approval');
  const engineCalls = [...c.matchAll(/engine\.(\w+)\(/g)].map((m) => m[1]);
  for (const n of engineCalls) assert.ok(['describeSitePset', 'scriptAddress', 'signSitePset'].includes(n), 'engine.' + n + ' in the signPset case');
  assert.ok(engineCalls.includes('signSitePset') && !engineCalls.includes('signPset'), 'signed through the kit\'s scoped signer only');
});

test('the engine throws the kit\'s refusal and has no other reader of a site\'s PSET', () => {
  const s = src('engine.js');
  const f = s.slice(s.indexOf('export function describeSitePset('), s.indexOf('export async function signSitePset('));
  assert.match(f, /wollet\.signingScope\(/);
  assert.match(f, /if \(scope\.refusal\) throw new Error\(refusalWords\(scope\.refusal\)\)/);
  assert.ok(!/\bcatch\b[^{]*\{[^}]*return/.test(f), 'no refusal is turned into a reading');
  assert.ok(!/export (async )?function describePset\b/.test(s), 'the old byte reader is gone');
});

test('no module describes a PSET from its bytes', () => {
  const b = src('psetbytes.js');
  assert.deepEqual([...b.matchAll(/^export (?:async )?(?:function|const) (\w+)/gm)].map((m) => m[1]), ['stripBip32']);
  for (const f of readdirSync(new URL('../src/', import.meta.url)).filter((n) => n.endsWith('.js'))) {
    const s = src(f);
    for (const m of s.matchAll(/import \{([^}]*)\} from '\.\/psetbytes\.js'/g)) {
      assert.deepEqual(m[1].split(',').map((x) => x.trim()).filter(Boolean), ['stripBip32'], f);
    }
  }
});
