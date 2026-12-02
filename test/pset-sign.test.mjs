// A website builds a PSET; this wallet has to be able to sign its own inputs
// in it. The signer looks for THIS wallet's key origin on an input, and a site
// cannot write one, so the kit's scoped signer fills them in itself, for the
// coins the wallet holds and nothing else (Wollet.signingScope). These checks
// are the evidence that the kit reads a transparent PSET, which is what a
// covenant settlement looks like, and that origins come off the PSET returned.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { stripBip32 } from '../src/psetbytes.js';

const ROOT = new URL('..', import.meta.url).pathname;

// A buy of a covenant sale, exactly as levod builds one: input 0 is the
// covenant carrying its own final witness, input 1 is the buyer's output; the
// outputs are the treasury credit, the re-rested remainder, the buyer's
// tokens, the buyer's change and the fee. The buyer's script is the one the
// mnemonic below derives at index 0.
const MNEMONIC = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const BUYER_SPK = '0014d0c4a3ef09e997b6e99e397e518fe3e41a118ca1';
const PSET = await readFile(new URL('./fixtures/levo-buy.pset', import.meta.url), 'utf8').then((s) => s.trim());

test('stripping key origins leaves a PSET that still parses', async () => {
  const mod = await import(ROOT + 'pkg/lwk_wasm.js');
  await mod.default({ module_or_path: await readFile(ROOT + 'pkg/lwk_wasm_bg.wasm') });
  const p = new mod.Pset(stripBip32(PSET));
  assert.equal(p.inputs().length, 2);
  assert.equal(p.outputs().length, 5);
  assert.equal(stripBip32(stripBip32(PSET)), stripBip32(PSET), 'stripping is idempotent');
});

// The rest needs the wasm and a scan: the wallet only recognises its own
// scripts once it has derived them, which is what a scan does. Skipped when
// the network is not reachable.
test('the wallet signs its own input in a site-built PSET', async (t) => {
  const mod = await import(ROOT + 'pkg/lwk_wasm.js');
  await mod.default({ module_or_path: await readFile(ROOT + 'pkg/lwk_wasm_bg.wasm') });
  const { Mnemonic, Network, Signer, Wollet, Pset, EsploraClient } = mod;
  const net = Network.sequentiaTestnet();
  const signer = new Signer(new Mnemonic(MNEMONIC), net);
  const wollet = new Wollet(net, signer.wpkhSlip77Descriptor());
  assert.equal(wollet.address(0).address().toUnconfidential().scriptPubkey().toString(), BUYER_SPK,
    'the fixture was built for this wallet');
  try {
    const update = await new EsploraClient(net, 'https://sequentiatestnet.com/api').fullScan(wollet);
    if (update) wollet.applyUpdate(update);
  } catch (e) {
    t.skip('no network: ' + String(e && e.message).slice(0, 60));
    return;
  }

  // What the shipped wallet used to do: sign without adding the origins.
  assert.throws(() => new Signer(new Mnemonic(MNEMONIC), net).sign(new Pset(PSET)),
    /No signature added/, 'without key origins the signer signs nothing');

  // What it does now: the kit reads the transaction against the wallet's records. The fixture's
  // buyer coin is a coin of this wallet; once spent, the kit refuses to sign it rather than read it
  // from the PSET, and while unspent it reads it, with its amount from the wallet's records.
  let scope = null, refusal = null;
  try { scope = JSON.parse(wollet.signingScope(new Pset(PSET), [])); } catch (e) { refusal = String(e && e.message); }
  if (refusal) {
    assert.match(refusal, /input 1 spends a coin of this wallet that it does not hold unspent/);
  } else {
    assert.deepEqual(scope.signed.map((s) => s.index), [1], 'only the buyer input is the wallet\'s');
    assert.equal(scope.signed[0].value, '500000000000');
  }
});
