import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, rmSync, writeFileSync, mkdirSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { missingImports, relativeImports, checkAgainstDir } from '../scripts/vendor-check.mjs';

// Every module under vendor/ can load: each file a vendored module imports is
// vendored too. A sync copies only the files already here, so a web wallet module
// that gained an import (stake-records.js importing explorer-script-hash.js) would
// arrive without it and stop the service worker at load.
test('every relative import of a vendored module is vendored', () => {
  assert.deepEqual(missingImports().map((m) => `${m.local} (imported by ${m.by})`), []);
});

test('the specifiers a module imports', () => {
  assert.deepEqual(relativeImports(`import { a } from './a.js';\nexport * from "../b.js";\nimport './c.js';\nconst d = await import('./d.js');\nimport x from 'pkg';`).sort(),
    ['../b.js', './a.js', './c.js', './d.js']);
});

// A sync from a web wallet checkout copies a module's new import with it
// (isolated in temp directories so parallel test files never observe mutations).
test('a sync brings the files a copied module now imports', () => {
  const web = mkdtempSync(join(tmpdir(), 'web-'));
  const ext = mkdtempSync(join(tmpdir(), 'ext-'));
  try {
    mkdirSync(join(ext, 'vendor'), { recursive: true });
    mkdirSync(join(ext, 'btc-ark'), { recursive: true });
    mkdirSync(join(web, 'btc-ark'), { recursive: true });
    writeFileSync(join(ext, 'vendor', 'stake-records.js'), 'export const old = 1;\n');
    writeFileSync(join(web, 'stake-records.js'), "import { probe } from './vendor-sync-probe.js';\nexport const old = probe;\n");
    writeFileSync(join(web, 'vendor-sync-probe.js'), 'export const probe = 1;\n');
    writeFileSync(join(ext, 'btc-ark', 'worker.js'), 'export const w = 1;\n');
    writeFileSync(join(web, 'btc-ark', 'worker.js'), "import { helper } from './worker-helper.js';\nexport const w = helper;\n");
    writeFileSync(join(web, 'btc-ark', 'worker-helper.js'), 'export const helper = 2;\n');
    checkAgainstDir(web, { sync: true, dest: ext });
    assert.ok(existsSync(join(ext, 'vendor', 'vendor-sync-probe.js')), 'the new vendor import was copied');
    assert.ok(existsSync(join(ext, 'btc-ark', 'worker-helper.js')), 'the new btc-ark import was copied');
    assert.deepEqual(missingImports(ext), []);
  } finally {
    rmSync(web, { recursive: true, force: true });
    rmSync(ext, { recursive: true, force: true });
  }
});
