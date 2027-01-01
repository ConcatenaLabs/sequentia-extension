# The Sequentia website provider protocol

The extension injects `window.sequentia` into HTTPS pages and local development
pages (`http://localhost`, `http://127.0.0.1`, `http://[::1]`) that run in a
secure context with a non-opaque origin; plain HTTP remote pages and sandboxed
`"null"` origins do not receive or reach the provider. Websites (for
example the SeqDEX site at https://sequentiatestnet.com/dex/) use it to
connect to the user's wallet, read balances, and request signatures. There is
no other wallet-to-site channel: sites never see the mnemonic, never sign
anything themselves, and every sensitive operation opens an approval window
the user must confirm.

This document is the contract between the extension
(`src/provider-router.js`) and site authors. Keep the two in sync.

A wallet that is not injected into the page (the web wallet in another tab, a wallet on
a phone) serves this same protocol through a channel or a relay: see `doc/PAIRING.md`.

## Detection

```js
if (window.sequentia?.isSequentia) { /* wallet available */ }
window.addEventListener('sequentia#initialized', () => { /* injected late */ });
```

## Calling convention

Every call goes through `request`:

```js
const result = await window.sequentia.request({ method, params });
```

Errors reject with an `Error` whose `message` explains the failure (`'the user
rejected the request'`, `'the wallet is locked'`, `'this site is not
connected; call connect first'`, …).

All amounts are **strings of atoms** (the asset's smallest unit; BigInt does
not survive JSON). Asset identifiers are 64-hex Sequentia asset ids, the
literal `'BTC'` for parent-chain Bitcoin, or `'oamp:<assetId>'` for OpenAMP
restricted assets.

## Connection model

- `connect` prompts the user once per origin; the grant persists until revoked
  in the wallet's Settings tab.
- Read methods (`getBalances`, `getAddress`) require the origin to be
  connected AND the wallet unlocked; they never prompt.
- Signing / paying methods additionally open an approval window per request.
  A request the person does not decide is refused: when they close its window
  (`the approval window was closed`), when the site's last connection to the
  wallet goes (`the site that asked is gone`: its tabs closed or navigated
  away), or after 5 minutes (`approval timed out`).
- If the wallet is locked when a prompt-worthy request arrives, the approval
  window doubles as an unlock screen.

## Methods

### `getCapabilities()` — silent
Returns provider metadata; safe to call before connecting.
```js
{ provider: 'sequentia-wallet-extension', version, network: 'sequentia-testnet',
  methods: [...], features: [...],
  events: ['accountsChanged', 'disconnect', 'modeChanged', 'leafArrived', 'leafSyncDue', 'leafTake',
           'dexProgress', 'dexJobDone'] }
```

### `getNetwork()` — silent
`{ network: 'sequentia-testnet', genesis: 'ddd11d54…a92e' }`: the network's name
and its genesis block hash, which a contract instance names as its chain.

### `debugState()` — silent, requires connection
`{ lastError, heartbeat }`, the wallet's own diagnostics, for a support page
that has to tell a dead wallet from a slow one. The origin must already be
connected. An origin that is not is refused with
`this site is not connected; call connect first` and learns nothing.
`lastError` is
`{ at, msg, src?, line? }` for the last uncaught error in the service worker
(`null` if none was recorded); `heartbeat` is
`{ at, bootAt, aliveSecs, stage }`, written while the worker runs. Times are
milliseconds since the epoch. Neither carries keys, addresses or balances.

### `connect()` — prompts once per origin
```js
{ network: 'sequentia-testnet',
  address: 'tb1…',        // the shared dual-chain address: receives Sequentia assets AND parent-chain BTC
  openampAid: '…' | null } // the wallet's OpenAMP account id, if registered
```

### `getAccounts()` — silent
Same account object inside `{ accounts: [...] }`, or `{ accounts: [] }` when
not connected or locked. Use it to restore a session without prompting.

### `getBalances()` — silent, requires connection
```js
{ assets: { '<assetHexId>': '<atoms>' },   // Sequentia on-chain, tSEQ included under its id
  btc: '<sats>',                           // parent-chain Bitcoin testnet4
  openamp: { 'oamp:<id>': '<atoms>' },     // restricted assets
  leaves: { '<assetHexId>': '<atoms>' },   // held as leaves and spendable now, in either mode
  total: { '<assetHexId>'|'BTC': '<atoms>' },     // one figure per asset wherever it is held
  arriving: { '<assetHexId>'|'BTC': '<atoms>' },  // of it, received but not spendable yet
  by_place: { '<assetHexId>'|'BTC': { chain, leaves, lightning, ark } },  // developer mode only
  spendable: { '<assetHexId>'|'BTC': '<atoms>' } }  // what a trade can pay from now
```
`total` is the figure the wallet itself shows: for a Sequentia asset its coins on the
chain, its leaves and its Lightning balance; for BTC the chain, the Bitcoin ark and
Lightning. `arriving` is the part of it received and not yet spendable (developer mode's
"<amount> <TICKER> arriving"). `by_place` splits `total` by where it is held and is
answered in developer mode only. `spendable` is what the wallet's own trades can pay from
at this moment (in user mode its leaves that are live and the BTC on its Bitcoin ark), so
a site offers no more than that ("Max", a share of the balance): a coin just received, or
on the chain and not yet moved into the tree, counts in `total` and not yet here, and an
order for it is refused with "Your <TICKER> is not ready to trade yet…", never with "You
have none". A wallet that answers these three lists
`balances-total` in `getCapabilities().features`; a site falls back to `assets`, `btc`
and `leaves` when it does not.
What the wallet can trade of a Sequentia asset is `assets` and `leaves` together: in user
mode the wallet boards its coins into the operator's tree within about a minute, so most of
it is `leaves`. A site shows the sum as one figure and names neither part.

### `getAddress({ confidential? })` — silent, requires connection
`{ address, index }`. Default is the standard `tb1…` form (identical on both
chains); `confidential: true` returns the opt-in blinded `tsqb1…` form.

### `signPset({ pset, allowSighash? })` — approval per request
`pset` is a base64 PSET (Elements partially signed transaction). The wallet
shows what its signatures would commit the user to, signs the inputs that spend
its own coins, and returns `{ pset }`, signed but **not** finalized or
broadcast, so a site can compose partial signatures (resting orders, swaps).

**What the approval shows is what is signed.** The wallet kit reads the PSET
(`Wollet.signingScope`) from two things only: the transaction its signer will
sign, as the signer extracts it, and the wallet's own records. Nothing a site
writes beside the transaction is shown as a fact:

- The wallet signs exactly the inputs that spend coins it holds unspent, found
  by outpoint; each coin's asset and amount are the wallet's records. An input
  whose `PSBT_IN_WITNESS_UTXO` is not the wallet's stored output, or that names a
  coin of the wallet's it does not hold unspent, is refused.
- Each output is read from the transaction as signed, witnesses aside: a
  commitment whenever the PSET carries one, whatever explicit amount sits beside
  it. A payment counts as received only when its script is the wallet's and its
  amount is in the clear. A blinded payment to the wallet is not counted: opening
  it takes its range proof, which no signature covers, so whoever completes the
  transaction could replace it with one the wallet cannot open. The approval
  says so in a note.
- Every fee output (an output with no script) the signatures cover is read; each
  must be in the clear, or nothing is signed; they are totalled per asset.
- A fact about another input or an output is stated only when every one of the
  wallet's signatures commits to it: another coin's issuance is named, with its
  asset and amount, only when the signatures cover every input; a hidden payment
  only when they cover that payment.
- A coin of the wallet's that would issue an asset, or that claims to be a
  peg-in, is refused.

A site builds a PSET knowing which coins it spends but not which keys the wallet
derives. The kit takes every key origin off the PSET, adds the wallet's own for
the coins it signs, and takes them off again before the PSET goes back, so the PSET
a site sends needs nothing beyond `PSBT_IN_WITNESS_UTXO` per input. An input the
site pre-witnessed (a covenant spend, which needs no signature) is left exactly
as it arrived. `getCapabilities().features` carries `pset-site-built` on builds
that do this.

**What each signature covers.** Each of the wallet's coins is signed with the
hash type its `PSBT_IN_SIGHASH_TYPE` names, and the approval counts only what
every one of the wallet's signatures in the request commits to:

| hash type | the signature covers | the wallet |
|---|---|---|
| absent, `all` (0x01) | every input and output | signs |
| `single` (0x03) | every input, the output at the input's index | signs only when declared |
| `all\|anyonecanpay` (0x81) | every output, that input only | signs only when declared |
| `single\|anyonecanpay` (0x83) | that input and the output at its index | signs only when declared |
| `none` (0x02, 0x82), declared or not | no output | refuses |
| `single` on an input with no output at its index | no output | refuses |
| the rangeproof flag (0x40), `default` (0x00) on the wallet's segwit v0 keys, any other value | | refuses |

A site declares the types it needs in `allowSighash`: one name or a list, spelt
as the kit spells them (`"single"`, `"all|anyonecanpay"`,
`"single|anyonecanpay"`). A resting order is signed with
`allowSighash: "single|anyonecanpay"`; its approval says that the signature stays
valid until that coin is spent, so sending all of that asset to yourself, which
spends that coin too, cancels the order. For a declared type the approval shows the
coin the signature spends and the one payment it covers, and says in words what
can still change after signing. **You send** is everything that leaves the
wallet, its part of the fee included, and **You receive** what reaches it:
absolute amounts that count only payments every signature covers. When the
signatures cover every output, each covered payment that does not return to the
wallet (and is not a fee output) is listed as a **Payment** row with its amount,
asset, and destination address — or stating when its amount, asset, or address
cannot be read (zero-value data records are listed as **Data**). Amounts of an
asset the wallet has no name for are shown in smallest units with 3-digit space
grouping. The **Network fee** rows state the fee the signatures cover, one row
per asset, never who pays it: "for the whole transaction" only when the
signatures cover every output (saying whether the wallet's part is in **You
send**, taken out of **You receive**, or leaves the wallet's balance in that
asset unchanged), "in the one payment your signature covers" when one signature
covers only the fee output, "not covered by your signature: whoever completes
the transaction sets it" when they cover no fee output, and "none: this
transaction pays no network fee" when they cover every output and none is a fee. A lock time is named only
when a node enforces it, that is when every signature commits to a sequence that
is not final; a relative lock on a coin the wallet signs is named too (the
transaction cannot confirm until so many blocks, or about so long, after that
coin confirmed). `getCapabilities().features` carries
`pset-sighash` on builds that take `allowSighash`. The approval's words are
`src/psetscope.js`, which the web wallet's page channel uses too, so both say
the same thing for the same transaction.

**Refused with no prompt, with a reason the site can show:** a hash type the
wallet refuses or the request did not declare (the reason names the
`allowSighash` it needs); "this wallet cannot read that transaction, so it signs
nothing" when the PSET gives no transaction; "this wallet holds none of the
inputs in that transaction"; a coin described differently from the coin the
wallet holds; a coin it does not hold unspent; an issuance or a peg-in on its
coin; a fee output whose amount is not in the clear. The kit refuses with a code; the wallet's sentences for them are
`src/psetscope.js` `refusalWords`. A locked wallet asks to be unlocked first, then reads the transaction.

When the user approves, the kit reads the PSET again (`Signer.signScoped`) and
signs nothing unless it gives the same reading the approval showed.

### `signContractSpend({ templateHash | descriptor+sources, instance, drip | request, fund?, broadcast? })` — approval per request
A spend of a contract written with
[`sequentia-contracts`](https://github.com/ConcatenaLabs/sequentia-contracts),
under the five-point rule. The kit's contract engine (SWK `lwk_contracts`)
does every step; the wallet signs only when all five hold:

1. the template is on the wallet's list, which is the nine templates the kit carries
   in SWK's `lwk_contracts/src/known.rs`
   (`sequentia/one-key`, `sequentia/one-key-exit`, `sequentia/faucet-drip`,
   `pignus/vault`, `pignus/offer`, `pignus/vault-threshold`,
   `pignus/offer-threshold`, `sequentia/capped-sale`,
   `sequentia/subscription-escrow`), and so is every template an output opens; a
   site can pass a template it wrote (`descriptor` and `sources`, each source
   with its includes resolved), which is read and checked but never signed for;
2. the engine recomputed the output from the template and the instance, and the
   coin pays it, and recomputed every contract an output opens or returns to;
3. the engine ran the program of every Simplicity input against the final
   transaction;
4. the approval window showed the template (by the registry's name, which the
   wallet looks up itself, else its commitment root), the path, every
   parameter by role, every input by what it is, the wallet's balance change in
   every asset (what its own inputs pay included), the contracts an output
   opens, where the coins go, and the checks;
5. the key is a contract key, the one the path names (`m/8383h/1h/0h/0/0`),
   or none on a path that takes no signature; the wallet's funding keys sign
   only its own inputs. On a capped sale's purchase the buyer's key is a value
   of the request (`spender.BUYER_KEY`), and the wallet signs only when it is
   this wallet's contract key (`getContractKey`): its signature is over the
   program's `sig_all_hash`, so it is the buyer's signature over that purchase
   and no other. A purchase past the key's cap is refused before any window
   opens, and the approval says what is bought, against which cap, and what
   the treasury is paid.

The approval window signs the digest of what it showed; a request changed
after it was shown is another digest, and nothing is signed.

Parameters:

- `templateHash`: a template the kit carries; or `descriptor` (the
  descriptor JSON) and `sources` (`{"<name>.simf": "<text>"}`).
- `instance`: the instance record, `{instance, template_hash, params, slots,
  genesis}`; `genesis` is the chain's (`getNetwork`).
- `drip`: for the faucet drip covenant, `{coin, amount, to?, ratePerKvb?}`:
  the reserve coin (`{txid, vout, script_pubkey, asset, amount}`, asset in
  display hex), the atoms to drip, the address paid (this wallet's by
  default), and the fee rate in atoms of the dripped asset per 1,000 vB
  (1,000 by default). The wallet plans the drip at its real size.
- `request`: for any other spend, the engine's request: `{path, coin,
  inputs?, sequence?, lock_time?, outputs: [{to, address | script, asset,
  amount, open?, input?}], spender?, next_slots?}`.
  - `inputs` lists every input in order: `{is: 'contract'}` (the `coin`,
    exactly once); `{is: 'wallet', txid, vout, asset, amount}`, one of this
    wallet's coins, spent only when the wallet's own record of that coin says
    the same; `{is: 'foreign', txid, vout, script_pubkey, asset, amount,
    witness, sequence?, label?}`, a coin spent through a script leaf with the
    witness given (hex items, the leaf and its control block last), spent only
    when the chain's record of the coin, which the wallet reads itself, agrees
    and the leaf is committed in the coin's output key; `{is: 'sibling', coin,
    instance}`, another coin of the same template spent by the same tapscript
    path (each subscription coin of an escrow's release), with its own
    instance, spent only when the chain's record agrees and its instance names
    the same key and locks, and signed with the same contract key. Without
    `inputs` the contract coin is the only input.
  - Each output says what it does: `contract` (back to the contract, or to its
    next state), `wallet`, `pay`, `fee`, `open` (a new contract, `open` its
    instance record, of a template the kit carries) or `foreign` (foreign
    input `input` recreated).
  - `spender` holds the values the spender chooses: hex of their width, or a
    SimplicityHL literal for a composite type (`Left(Left(()))`).
- `fund`: `true` lets the wallet add its own explicit coins for what the
  request's inputs do not cover, and the change to its own address. Pignus
  uses it for a take, a repayment and a top-up.
- `broadcast`: `false` returns the signed transaction without broadcasting it.

Returns `{ txid, hex }` (or `{ hex }`). A spend the engine refuses is refused
to the site, with the engine's reason, before any window opens: an output that
does not do what the request says, a confidential output, outputs that do not
balance the coin, a relative lock or lock time the chain would refuse now, an
amount or output the program forbids (naming the check that fails), a key
that is not the one the path names, and a template not on the wallet's list.
Approving signs the digest of the summary the window showed, and nothing else.
`getCapabilities().features` carries `contract-spend` on builds that do this.

### `signMessage({ message })` — approval per request
`{ address, signature }`: the shared `tb1` receive address and a classic recoverable
"Bitcoin Signed Message" base64 signature made with its BIP84 address key.
Core `verifymessage` uses the P2PKH form of the same key.
A prior `connect` is required. An origin that is not connected is refused
with `this site is not connected; call connect first` before any approval
opens and before the wallet's lock state is checked. Signing grants no further
permission. The address is returned only after approval. Rejection returns
`the user rejected the request`. The wallet must be initialized and unlocked.

`message` must be a string containing non-whitespace text, at most 1,000 UTF-16
code units. Empty strings, line breaks, controls U+0000–U+001F and U+007F–U+009F,
and marks U+200B–U+200F, U+2028–U+202E, U+2060–U+2069 and U+FEFF are refused
with `message must be one line of text of at most 1000 characters`.

### `getStakerPublicKey()` — silent, requires connection and an unlocked wallet
`{ staker_pubkey }`: the wallet's staking key (derivation `m/2/0`), the key a
stake is bonded to.

### `getDelegationState()` — silent, requires connection and an unlocked wallet
Reads the wallet's current staking delegation state, active bonded stake weight,
and liquid on-chain `tSEQ` balance without prompting:
```js
{
  stakerPubkey: '02…' | null,    // compressed 66-hex staking public key (m/2/0)
  state: 'none' | 'in-pool' | 'waiting' | 'leaving' | 'unknown',
  poolSigner: '02…' | null,      // current or pending pool signer key, if any
  recordAtoms: '<atoms>',        // tSEQ atoms held in the delegation record ('0' when none)
  recordTxid: '<txid>' | null,   // delegation record transaction id, if any
  stakedAtoms: '<atoms>',        // active bonded tSEQ stake weight
  liquidTseqAtoms: '<atoms>',    // liquid on-chain tSEQ balance
  canJoin: true | false,
  canMove: true | false,
  canLeave: true | false,
  pendingNotice: '<text>' | null // plain-words notice for waiting/rejoin/unread states
}
```
All amounts are decimal atom strings. No private keys or seed material are ever
returned.

### `delegateToPool({ signer })` — approval per request
Delegates the wallet's stake weight to the pool identified by `signer`, or
atomically switches from the current pool to `signer` if already delegated to a
different pool. Requires a prior `connect` and an unlocked wallet.

- `signer` must be a 66-hex-character compressed secp256k1 public key (`02…` or
  `03…`). Malformed values are rejected with `INVALID_PARAMS` before any wallet
  work or approval window opens; delegating to the wallet's own staking key is
  rejected with `SELF_DELEGATION`.
- If the wallet is already delegated to `signer`, the request is rejected with
  `ALREADY_DELEGATED`; if another delegation step is still waiting on the
  network, with `PENDING_DELEGATION`; if the staking state cannot be read or
  staking is unsupported, with `STAKING_UNAVAILABLE`; if another staking request
  is already in progress, with `STAKING_BUSY` — all before any approval window
  opens.
- The approval window always shows the requesting site origin, action
  (`Join pool` or `Switch pool`), pool name and target pool key (and current
  pool key when switching), any pool-board warnings (such as an undeclared
  signer, no payout policy, or a signer not on the pool list), pending-step
  replacement warnings when applicable, delegation record atoms, max network
  fee, and — when switching — a warning that unclaimed proportional pot rewards
  in the current pool are forfeited on switch.
- Only after explicit user approval does the wallet sign and broadcast the
  delegation transaction, returning `{ txid, action: 'join' | 'move', poolSigner: signer }`.
  Rejection drops the prepared transaction, broadcasts nothing, and rejects with
  `the user rejected the request`.

### `undelegatePool()` — approval per request
Leaves the wallet's current staking pool, returning the delegation record's
`tSEQ` (less the network fee) to the wallet while leaving staked `tSEQ` intact.
Requires a prior `connect` and an unlocked wallet.

- Rejected cleanly before any approval window opens if the wallet is not
  currently in a pool (`NOT_DELEGATED`), if another delegation step is already
  waiting for confirmation (`PENDING_DELEGATION`), if staking state cannot be
  read or staking is unsupported (`STAKING_UNAVAILABLE`), or if another staking
  request is already in progress (`STAKING_BUSY`).
- The approval window always shows the requesting site origin, current pool key,
  returned record atoms, max network fee, any pending-step replacement warning,
  and a warning that unclaimed proportional pot rewards are forfeited on leave.
- Only after explicit user approval does the wallet sign and broadcast the
  leave transaction, returning `{ txid, action: 'leave' }`. Rejection drops the
  prepared transaction, broadcasts nothing, and rejects with
  `the user rejected the request`.

### `getContractKey()` — silent, requires connection and an unlocked wallet
`{ contract_key, path }`: the wallet's contract key, x-only hex, at
`m/8383h/1h/0h/0/0`. It is the key a project puts on a capped sale's
allocation list for this buyer, and the key an issuer names as a subscription
escrow's release key. Both `signContractSpend` and `signContractStatement`
sign with it, each through user approval.

### `signContractStatement({ tag, statement? , hash?, label? })` — approval per request
`{ signature, xonly }`: a BIP340 signature with the contract key over the
tagged hash `sha256(sha256(tag) || sha256(tag) || message)`, the same form and
the same tag policy as `openampSignTagged` (no `tap…`, `bip340…`, `elements…`,
`sequentia/…` tag, nothing with `sighash`, refused by the kit as well). It
proves the contract key to a platform that names it in a contract, such as an
escrow's release key. A Simplicity spend's signature hash begins with the
chain's genesis hash twice, where a statement's begins with `sha256(tag)`
twice, so a statement's signature cannot stand for a spend.

### `signStakerMessage({ message })` — approval per request
`{ signature, staker_pubkey }`: a signature over the UTF-8 message under the
staking key, in the same base64 form `signMessage` returns. It proves control
of the key a stake is bonded to, which a receive-address-key signature from `signMessage` cannot. It
authorises no payment and cannot move a stake; only a transaction can do
either. `message` is held to the same limits as `signMessage` (`message must be
one line of text of at most 1000 characters`). The approval names the requesting
site and shows the message. The signature is over that message alone.

### `broadcast({ pset? , hex?, chain? })` — silent, requires connection
Relays an already-signed transaction: either a finalized-able `pset` (base64)
or a raw `hex`; `chain: 'bitcoin'` sends `hex` to testnet4 instead of
Sequentia. Returns `{ txid }`. No prompt: signing was the approved step.

### `createInvoice({ amount, asset?, memo? })` — approval per request
Creates a Lightning invoice on the user's own hosted node. `asset` omitted or
`'BTC'` → BTC over Lightning; else a fee-priced Sequentia asset id (OpenAMP
assets cannot travel over Lightning). Returns `{ bolt11 }`.

### `payInvoice({ bolt11, asset? })` — approval per request
Pays a bolt11 invoice from the user's Lightning balance for that asset
(default BTC). The invoice is decoded before any approval opens. An invoice
that is malformed, names no amount, or has expired is refused with an error
and no approval. An invoice paid in another asset is refused the same way.

The approval shows the amount and its asset, the payee public key, the
description (or the description hash, or `(none)` when the invoice carries
neither), when the invoice expires, and the most that will be added as a
routing fee. Approving pays that invoice bound to the decoded payment hash,
amount, final CLTV delta and that fee cap. Returns `{ paid: true, preimage }`.

## Bitcoin (parent chain) methods

The wallet holds Bitcoin beside its Sequentia assets. These methods let a site
that builds a cross-chain contract, such as a loan with Bitcoin collateral,
name the wallet's Bitcoin side and have it fund and sign that side. Amounts
are in satoshis, as strings.

### `getBtcAddress({ index? })` — silent, requires connection and an unlocked wallet
`{ address, index }`: a testnet4 address the wallet owns and watches, at the
next unused receive index or at `index` when given. A contract that pays coins
back to the wallet names this address, never a bare key, so the wallet sees and
can spend what comes back.

### `getBtcPublicKey()` — silent, requires connection and an unlocked wallet
`{ pubkey_x }`: the x-only key the wallet signs a collateral script with
(`signBtcTaproot`). It is derived from the seed for this purpose alone and is
none of the wallet's receive keys, so it holds nothing until a contract puts
coins under it. Every site gets the same key.

### `prepareBtcSend({ address, amount })` — approval per request
Builds and signs a testnet4 transaction paying `amount` satoshis to `address`
from the wallet's Bitcoin coins, and returns it unbroadcast:
`{ txid, vout, hex }`, where `vout` is the output paying `address`. `address`
must be a valid Bitcoin testnet4 address; mainnet, regtest, and malformed
values are refused before any approval window opens. The approval window states
the BTC amount (plus network fee) and destination address on Bitcoin testnet4,
that the site receives the signed transaction and can broadcast it immediately
(on its own or through `broadcast({ hex, chain: 'bitcoin' })`), and that the
wallet performs no off-chain or loan check.

### `signBtcTaproot({ sighash, display? })` — approval per request
`{ signature }`: a BIP340 signature, 64 bytes of hex, with the shared Bitcoin
contract key `getBtcPublicKey` returns (shared across connected sites, distinct
from Sequentia's contract key), over `sighash` (32 bytes of hex, a taproot
signature hash the site computed). The wallet cannot read what a bare signature
hash spends or who it pays, and the signature can move Bitcoin locked to that
key in any site's contract; the approval window always shows that warning
together with `sighash`. An optional `display.detail` string cannot replace or
hide the wallet's warning and is shown only afterwards as a bounded, sanitized,
unverified site note.

## v0.2 methods (added for the SeqDEX site)

### `getUtxos({ asset? })` — silent, requires connection
The wallet's unspent outputs, optionally filtered to one asset:
```js
{ utxos: [{ txid, vout, asset, value, scriptPubkey, address, height }] }
```
`value` is an atoms string. The DEX composes swap PSETs from these and sends
them back through `signPset`, where the user approves the actual spend — so
this read reveals holdings the origin could already infer from
`getBalances`, never spend authority. A coin whose amount is confidential carries
`explicit: false` where the wallet can say so; a site that builds a transparent
transaction (a covenant spend) leaves those out.

### `prepareCoins({ coins: [{ asset, amount }] })` — approval when anything moves
Makes sure the wallet holds at least `amount` atoms of each `asset` as coins on
the chain in the clear, which a transaction the site composes from `getUtxos`
can spend. A wallet that keeps part of what it holds elsewhere (as leaves in its
operator's tree, which is where a wallet in user mode keeps what it receives)
moves what is missing to its own address, and answers once those coins are on
the chain:
```js
{ moved: [{ asset, amount }] }   // empty when the coins were already there
```
When nothing has to move it answers at once, with no approval. Otherwise its
approval shows each amount it moves, the fee for the move and the site, and
nothing moves without it; the coins stay the wallet's own. A wallet in
developer mode, where the person moves coins between rails themselves, may
refuse instead with the amount it is short. Refusals: `coins must be a list of
{ asset, amount }`, `asset must be a 64-hex asset id`, `amount must be a
positive number of atoms`, `the user rejected the request`, and the wallet's
own sentence when the move cannot be made now. A site calls it when a
composition comes up short of an asset the wallet holds, then reads `getUtxos`
again. The web wallet serves it to sites of its own origin (its
`docs/PAGE_API.md`), and lists it in `getCapabilities().methods`.

### `lnChannels()` — silent, requires connection
Per-asset Lightning capacity on the user's own channels — the LNDEX
prerequisite check:
```js
{ deployed: true, channels: [{ kind: 'BTC' | '<assetHex>', scid, state,
                               spendable: '<atoms>', receivable: '<atoms>' | null }] }
```

### `lnRequestInbound({ amount, asset? })` — approval per request
Requests inbound Lightning capacity (JIT liquidity from the LSP) so the
wallet can RECEIVE up to `amount` atoms of `asset` (default BTC) over
Lightning. May provision or extend a channel to the user's hosted node.
Phase one of the channel marketplace.

## DEX taker methods

For both methods the wallet NEVER trusts the site's numbers: the site names
an offer (pair + `offerId` + take size) and the wallet re-fetches that offer
from the order-book relay itself, recomputes the exact amounts with the
daemon's proRata / slice math, and shows those in the approval window.

### `dexFillOnchain({ base, quote, offerId, takeBase, mount? })` — approval per request
Fills a resting same-chain order (maker co-signs over the relay courier; the
wallet signs and broadcasts the atomic swap transaction). `takeBase` is the
take size in base-asset atoms (partial fills settle at the offer's exact
ratio). On the on-chain book the wallet receives at its usual address, every
output of its half in the clear, and pays with coins it holds in the clear: a
balance held only at a blinded address is refused before any approval, saying
so. `mount: 'conf'` fills on the confidential book instead: the wallet
receives to a blinded address and the trade settles as a blinded
transaction. Before signing, the wallet checks the maker's co-signed transaction
against its own half: the same inputs, no other coin of the wallet, signed over
the whole transaction, and every output of its half paying the same script,
asset and amount in the form it asked for. Otherwise it fails, naming what the
maker changed, with nothing signed.
Returns `{ txid, paid: {asset, atoms}, received: {asset, atoms} }`.

### `dexSwapLn({ base, quote, offerId, takeAtoms? })` — approval per request
LNDEX taker swap: both legs travel over the user's OWN hosted Lightning
nodes (device-co-signed; the LSP routes but cannot move funds). `quote` is
`'BTC'` for a cross-chain market or an asset id for asset-to-asset. Omitting
`takeAtoms` lifts the whole offer. After approval the swap runs in the
wallet's persistent engine and the call returns `{ jobId, pending: true }`;
poll `dexJobResult({ jobId })` until it answers
`{ done: true, result: { settled, direction, baseAtoms, quoteAtoms, preimage, paymentHash } }`.
Instant and final on settlement; on a stall nothing moves.

### `dexJobResult({ jobId? })` — silent, requires connection
The outcome of a dispatched DEX job (`dexSwapLn`, `dexMarketOrder`,
`dexPlaceLimit`): `{ done: false }` while it runs, then
`{ done: true, ok: true, result }` with the `result` shape each method
documents, or `{ done: true, ok: false, error }` when it failed. Without a
`jobId` it returns the newest job (plus its `jobId`), so a page that lost the
id to a restart can still recover the outcome; `{ done: false, none: true }`
means no job exists.

### DEX job events

Delivered to connected sites while a DEX job (`dexSwapLn`, `dexMarketOrder`,
`dexPlaceLimit`) runs, as a progress line for a page that shows one; the
outcome is still `dexJobResult`'s:

- `dexProgress` — `{ text, job? }`, a line of progress in words, with the job
  id when the step came from the wallet's engine.
- `dexJobDone` — `{ job }` when that job has finished; read its outcome with
  `dexJobResult({ jobId: job })`.

## SeqDEX Bitcoin fills and perpetuals

Check `getCapabilities()` first. The wallet lists each method only when its
backend is configured. The current extension package has no backend for these
operations. Existing on-chain and Lightning methods keep their usual behavior.

| Feature | Methods |
|---|---|
| `paylock` | `dexFillPayLock` for interactive and covenant fills |
| `confidential-btc` | `dexSwapConfidentialBtc` |
| `fee-credit` | `getFeeCreditStatus` |
| `perp-vault` | `getPerpAccount`, `openPerpAccount`, `placePerpOrder`, `splicePerpAccount`, `pledgePerpBtc`, `exitPerpAccount` together |
| `perp-btc-pairs` | `placePerpOrder` with atomic BTC cross-pairs |

Every call here requires prior `connect` and an unlocked wallet, including
the two silent reads. Use decimal integer strings for amounts, sizes and
prices, without signs or leading zeros. Amounts to move must be positive.
Sequentia asset ids are 64 hex characters. Only the fields listed here are
accepted. The site supplies neither transaction data nor approval text.

Each change requires a separate approval. The wallet independently checks
the offer or current vault and computes the terms before opening the window.
The digest covers the origin, method, normalized request, wallet quote,
commitment to the complete operation and displayed facts. Confirmation
requires the same wallet, connection and digest. The engine must check the
commitment against the operation again before signing.

Errors carry `code` when available. `INVALID_PARAMS` means the request was
malformed. `SEQDEX_UNAVAILABLE` means the wallet lacks a configured backend.
`SEQDEX_MISMATCH` means a quote, wallet or approval differed from the
expected terms. `SEQDEX_FAILED` means verification failed or the wallet
could not confirm the outcome. In the latter case check the wallet before
retrying. Rejecting the approval returns `the user rejected the request`.

### `dexFillPayLock({ base, quote, offerId, side, takeBase, paylock | paylock_covenant })`

Fill a Bitcoin testnet4 order for a Sequentia asset. Use its id as `base`,
`'BTC'` as `quote`, the relay's `offerId` (1 to 128 letters, digits, hyphens
or underscores), `'buy'` or `'sell'` of the base as `side`, and the net base
amount in atoms as `takeBase`. Give exactly one set of expected terms.

- `paylock: { priceSat, feeMode }` names an interactive offer. `priceSat` is
  the total price in satoshis. `PREPAID_CREDIT` burns that many BtcFeeCredit
  atoms from escrow on claim. `SEQ_DRIP` pays stakers from the locked asset.
- `paylock_covenant: { priceSat, feeMode, priceSatNum, priceSatDen, minLot, bond: { asset, atoms } }`
  reserves a resting order to buy the base. The total price is
  `ceil(takeBase * priceSatNum / priceSatDen)`. The minimum lot must be at
  least two atoms and cost at least 546 sats. Claiming returns the Sequentia
  reservation bond. A refund forfeits it to the seller.

The approval shows both payments, network and settlement fees, the bond
when applicable and Bitcoin heights. The cancellation lock time is two
blocks before the target. A later payment can still settle. The emergency
refund opens 288 blocks after the target. Returns `{ swapId, state }` with
state `'pending'` or `'settled'`.

### `dexSwapConfidentialBtc({ base, quote, offerId, side, takeBase, paylock })`

Uses the interactive terms and result above. Requires `PREPAID_CREDIT`.
The wallet must verify the unsupervised asset, confidential amounts and
credit escrow. The approval shows the unblinded amounts and warns that
the Bitcoin payment is public and the credit burn reveals the BTC price.

### `getFeeCreditStatus({ asset })`

Silent. Use a Sequentia asset id for FeeCredit or `'BTC'` for BtcFeeCredit.
Returns `{ asset, creditAsset, availableAtoms, lockedAtoms }` with the credit
asset id and two nonnegative balances in credit atoms.

### `getPerpAccount()`

Silent. Returns the active cross-margin vault for this site in SeqDEX units.

```js
{ settle: { ticker, decimals, balance }, realized_pnl_usd,
  collateral: [{ market_id, balance, init_bps, maint_bps }],
  btc_pledge: { sats, credit_active } | null,
  positions: [{ market_id, size, entry_price, entry_funding }] }
```

Settlement balances use 6 or 8 decimals. Position sizes are signed base
atoms. USD prices and profit or loss use 8 decimals. Funding uses signed
units of 1/2^32 of a USD price atom.

### `openPerpAccount({ asset, amount })`

Deposit settlement collateral into a new cross-margin vault at funding
epoch and state sequence zero. The approval shows the deposit, available
margin, fee and vault id. Returns `{ txid }`.

### `placePerpOrder({ market_id, side, type, size, priced_in, price, price_decimals, rest, reduce_only, leverage })`

Sign one fully quoted state step. For example, buy one ETH priced in BTC.

```js
await window.sequentia.request({ method: 'placePerpOrder', params: {
  market_id: 1, side: 'buy', type: 'market', size: '100000000',
  priced_in: 'BTC', price: '31000000000', price_decimals: 12,
  rest: false, reduce_only: false, leverage: 10,
} });
```

Use the SeqDEX catalog's numeric `market_id` (0 through 24), integer
`leverage`, positive base-atom `size`, and `side` of `'buy'` or `'sell'`.
`price` is the worst acceptable price for `'market'` or the limit for
`'limit'`. Use 8 price decimals for `'USD'` and 12 for `'BTC'`.
`rest` and `reduce_only` are booleans. Only limits may request `rest`.
This method accepts only an immediate full fill, even for a limit that
could rest. It grants no authority for future fills.

For `'BTC'`, use a nonzero market id. One signature covers the underlying
USD leg and the opposite BTC-USD hedge in a single atomic transition.
The hedge rounds to the nearest satoshi, ties away from zero. The approval
shows both prices, changes to both positions, USD and BTC notionals,
leverage, margin and one fee on the larger taker notional. A maker leg
contributes zero. Both legs must reduce their positions for `reduce_only`.
A full reduce-only close may unwind the original BTC position after the
price ratio has changed. The approval calls out that difference.
Returns `{ filled, state_seq }` with the base atoms and new sequence as strings.

### `splicePerpAccount({ direction, asset, amount })`

Use `'deposit'` or `'withdraw'` to change Sequentia collateral. Approval
shows the amount, margin, fee and next funding epoch. The previous epoch
remains enforceable until confirmation. Returns `{ txid }`.

### `pledgePerpBtc({ sats })`

Lock at least 50,000 sats on Bitcoin as collateral. The approval shows
the BTC amount, USD value, fees, margin, credit expiry, seizure cutoff
and reclaim height. Losses can consume the pledge. Without an early
release the wait is 4,320 to 4,608 Bitcoin blocks. Returns `{ txid }`.

### `exitPerpAccount()`

Start a unilateral exit with the latest co-signed state. Returns `{ txid }`
for initiation. The approval shows the exposure, margin, fee and initial
120 Sequentia block wait. A higher state can restart the contest and
settlement can take longer. The payout depends on settlement prices.

## OpenAMP account methods

The wallet holds OpenAMP restricted assets in an enclave account derived at
`m/5/0`: the x-only public key of that derivation is registered with the policy
server, which derives the account id (AID) and the 2-of-2 enclave address the
assets live in from it. These methods let a site work against **that** account —
the one the user can already see in their wallet — instead of asking them to
generate a second identity in a browser tab.

What a site may ask for is deliberately narrow, and the boundary is not a
matter of taste. The enclave key is the user's half of a 2-of-2; a party who
could choose the 32 bytes it signs would hold a signing oracle over transfer
sighashes and could drain the account. So there is no method that signs a digest
the site supplies, and there must never be one. A site gets the public identity,
a **domain-tagged** statement, and a co-signature on a transaction it hands over
in full.

### `openampGetIdentity()` — silent, requires connection and an unlocked wallet
`{ aid, xonly }`: the account id and the x-only enclave public key. Registration
with the policy server is idempotent and is retried here, so this succeeds on a
wallet whose enclave was unreachable at startup.

### `openampSignTagged({ tag, statement? , hash?, label? })` — approval per request
`{ signature, xonly }`: a BIP340 signature over the **tagged** hash
`sha256(sha256(tag) || sha256(tag) || message)`, which is what a verifier
recomputes.

Give exactly one of:

- `statement` — UTF-8 text, up to 4096 characters. The message is its UTF-8
  bytes. This is the form for login challenges, mandates and declarations.
- `hash` — a 64-hex, 32-byte content address. The message is those raw bytes.
  This is the form for an e-signature over a document. Pass `label` to name the
  document in the approval window; it is shown as the site's claim, not as fact.

The tag is the domain separator, and the wallet enforces what it may be: 1–64
printable non-space characters, and never one that names a digest a consensus
rule already computes (anything beginning `tap`, `bip0340`, `bip340`, `bip322`
or `elements`, or containing `sighash`), nor an OpenAMP protocol tag other than
`openamp-challenge-v1` and `openamp-document-v1`: the policy server acts on its
other `openamp-` tags (a holder's request for a co-sign, a trade's expiry), and
the wallet makes those only in its own flows. A statement carrying control characters
is refused too — the approval window has to be able to show the user exactly
what they are signing, because reading it is their defence against a statement
that means more than they assumed.

### `openampSignSpend({ asset, tx, toSign, recipientAid? })` — approval per request
`{ sigs }`, a map of input index to 128-hex signature, for an enclave spend the
**site's backend** built and will complete. Use this where the site is the
transfer agent: the wallet signs and returns, it never submits.

- `asset` — the 64-hex restricted asset id being spent.
- `tx` — the full transaction hex the policy server built.
- `toSign` — the policy server's list, `[{ input, sighash?, pubkey? }]`.
- `recipientAid` — optional; the account the site says is being paid.
- `leaf` — which leaf of the enclave's taproot tree this spend takes:
  `'transfer'` (the default) for a holder moving their own balance, or
  `'claw'` for an issuer sweeping under a disclosed clawback.
- `fromAid` — required for `'claw'`: the account id whose enclave output is
  swept. A clawback spends *that holder's* address, so its leaf and control
  block come from theirs, while the signature comes from the issuer's key.

The wallet does not trust any of it. It decodes `tx`, resolves every prevout
from the explorer, recomputes each sighash itself from its own enclave leaf and
control block, and refuses on any mismatch with a `sighash` the site sent along;
the signature is over its own recomputation regardless. An input whose `pubkey`
is not this wallet's enclave key is refused outright. If `recipientAid` is
given, the wallet asks the policy server for that account's enclave address and
tells the user whether an output actually pays it — shown, not enforced, so a
policy server that derives the output script another way cannot break a
legitimate transfer.

The approval window shows what leaves the account, decoded from the transaction
rather than described by the site. A transaction containing a confidential
output, or any output whose asset or amount cannot be explicitly read, is
refused before an approval is offered.

### `openampSignSupervision({ kind, asset, address?, txid, vout })` — approval per request
`{ signature, xonly }`: the authorization for a supervised asset's freeze, pause
or lift, signed with this wallet's enclave key in its role as the asset's
**operational key**. Use it where the wallet holds the key a supervised asset
committed to at issuance.

- `kind` — `'freeze'`, `'unfreeze'` or `'pause'`.
- `asset` — the 64-hex supervised asset id.
- `address` — the holder's address being frozen or unfrozen. Omitted for a
  pause, which names every script at once.
- `txid` / `vout` — for a freeze or pause, the first input the record's
  transaction will spend, which is what stops a freeze signature being lifted
  off the chain and replayed. For a lift, the freeze record's own outpoint,
  since spending the record is what lifts it.

The site does not choose the bytes. The node's message is a BIP340 tagged hash
over a short, fixed layout, so the wallet rebuilds it from these fields — it
derives the script from the address itself and hashes it — and signs its own
reconstruction, having shown the fields in the approval window. A site that
misdescribes any of them produces a signature the network rejects, rather than a
freeze the issuer did not intend.

For the same reason the node's own tag namespace (`sequentia/…`, which is where
`Sequentia/SupervisionRecord` and `Sequentia/SupervisionUnfreeze` live) is
refused by `openampSignTagged`: a message under one of those is a consensus
instruction rather than a statement, and only the method that can decode and
display it may produce one.

## The wallet's mode

### `getWalletMode()` — silent, no connection needed
`{ mode: 'developer' | 'user' }`. The wallet has one mode setting (Settings →
Mode), kept for each wallet and `'user'` until the user changes it. The words
are the same in every Sequentia wallet:

- **User mode**: One figure per asset, and the wallet chooses how value moves.
- **Developer mode**: Every way the wallet can move value, side by side, each
  with its own balance and controls, and the developer tools.

A site reads the mode and follows it, with an override of its own if it wants
one: a site's developer features (leaves, a rail picker, contract tools) are
shown in developer mode, and in user mode the site shows one figure per asset
and one action. The read needs no connection, so a site can choose its layout
before it asks to connect. While the wallet is locked it answers the mode of the
wallet last opened.

The `modeChanged` event (`{ mode }`) fires on every page that listens when the
user changes the setting.

## Leaves (developer mode)

A leaf is a coin of a Sequentia asset held in an operator's tree off the chain:
paid and received without a transaction, and taken on-chain by the wallet alone
whenever it must be. Leaves are one rail among the wallet's rails (on-chain,
leaves, Lightning), and a developer-mode one: in user mode every method in this
section refuses, and no leaf event reaches a site. A wallet that joined an
operator keeps its leaf wallet open and syncing in either mode all the same,
since its coins have dates to keep, and their value counts in each asset's
figure and in the headline (`getBalances` answers them under `leaves`, in either
mode, as one more part of what the wallet can trade).

What the wallet does by itself, in either mode and with no window: once after
the leaf wallet opens, and after a sync at most every ten minutes, it runs the
library's `care`. That takes up every open claim of a distribution named for one
of the wallet's receive keys (the main wallet's addresses handed out so far, and
20 more), so the asset counts in its figure with no click; cancels each refresh
plan whose coin has moved; signs a refresh plan for every coin of a round at the
first run after the coin is made, so a wallet closed across that coin's expiry
keeps it, whenever it closes; and sends a coin no round made (a board, a coin
received or claimed out of round) into a round's refresh once that refresh could
run within ten days (it costs a fee, so it waits), so that a later run can plan
the new one. A plan's fee is taken from the coin in the coin's own asset, never
another; a coin the operator will not plan stays unplanned and is refreshed by
`sync` while the wallet is open. The popup's developer mode lists the plans with
Cancel and Release, and marks each planned coin; none of this shows in user mode.

A planned coin carries refund halves the wallet signed, so no wallet pays it out
of round. A method below that pays, takes, swaps, places or fills from leaves,
and that the unplanned coins cannot cover while planned ones can, is made
through the next round with no further window: the library refuses it naming
the planned coins whose release covers it, the wallet gives those up in the next
round for leaves of its own that no plan names (`plan_release`), syncs every
15 seconds until that round is final and the new leaves are held, and asks the
same command again (at most three releases, since a released coin comes back
less its refresh fee). The method's answer then comes one round later. A
release costs the refresh fee the asset's schedule asks then (none in the
coin's free window). When the round has not freed the coins within three hours
the method refuses with `refused: the next round did not free the coins this
payment needs in time; nothing was paid, and the payment can be asked again`.

The wallet runs the operator's wallet library, compiled to wasm, in a worker of
its offscreen document (`leaves/`). Every script, record, check, fee and
refusal is the library's; the extension shows what it answers and refuses in its
words. The user joins an operator in Settings (its server, and a node that
validates anchors and keeps a transaction index); the wallet pins the
operator's key and the node's chain when it joins, and refuses any server that
names another.

An asset whose issuer can freeze holdings by a rule of the chain (a supervised
asset; the operator's `info` marks it `supervised`) is held, received and paid
as leaves like any other, but only as landing-1 leaves: each one's way out of the
tree pays one key of the wallet's own, its landing key (the phrase's first
on-chain key), and the library makes and checks that by itself. When the issuer
freezes that key or pauses the asset, the library and the operator refuse every
payment of it (the operator's code `frozen`), a leaf of it leaves the tree only
into the landing key (`exitLeaf`, or the wallet's own sync before the leaf's exit
date), and the coin stays frozen on the chain there until the issuer lifts the
freeze. The operator serves no take, no resting order, no distribution, no plan
and no Lightning payment in such an asset. The popup says what is frozen under
the asset's figure in either mode.

The operator posts an equivocation bond, which two messages its key signed under
one coin's salt burn whole. The wallet reads it and runs the library's
`watch_bond` at the pace of `care`, in either mode, and sends the slash itself
should the operator key sign twice. Once the wallet has seen the bond bonded, the
library refuses `requestLeafReceive` and the swap methods while the bond is
missing or in notice, or when what the wallet would hold out of round is worth
more than it, in words that name the bond (`… bond is missing …`, `… bond is
noticed …`, `… more than the bond's …`).

Every asset is a leaf asset on equal terms; none is a default, so a send names
its asset or pays a request that names one. Native BTC is not a leaf: a tree on
Sequentia holds no BTC, which stays on its own chain and its own rail
(`getBalances().btc`, Lightning).

While the browser runs and the wallet is unlocked, the offscreen document keeps
the leaf wallet open and syncs it on the library's own schedule (when a coin's
refresh window opens, while a receive request waits, while anything is moving),
without the service worker waiting on it. Locking the wallet closes the leaf
wallet; unlocking opens it again and syncs at once if anything fell due.

Errors common to the methods below, besides the connection and lock errors
above:

- `'leaves are a developer-mode rail: turn developer mode on in the wallet\'s Settings'`
- `'this wallet has not joined a leaf operator: join one in the wallet\'s Settings'`
- `'the leaf wallet did not start: …'` with the reason (for example its storage
  held by another browser profile's worker).
- A refusal of the library, as the library words it: its kind, a colon, and its
  reason (`refused: …`, `the server refused …`; examples below).

### `getLeafBalances()` — silent, requires connection and developer mode
What the leaf wallet holds, as the library's `balance` answers it:
```js
{ leaves: { '<assetHexId>': { total: '<atoms>',
                              states: { 'live': '<atoms>', 'operator-confirmed': '<atoms>', 'pending': '<atoms>', … } } },
  onchain: { '<assetHexId>': '<atoms>' },  // the leaf wallet's own on-chain coins (its boarding address)
  value: { value: '<atoms of the reference unit>' | null, unit: 'reference', values: {…}, unvalued?: [...], note },
  schedule: { now, next_sync_at, due } }   // median times, seconds
```
A coin's state is the library's: `live` (in a tree whose round is final),
`operator-confirmed` (received out of round and not yet refreshed, which holds
on the operator's co-signature until then), `pending` (boarded, waiting for its
round), and the transitional `sending`, `given`, `forfeited`, `exiting`. `total`
sums them. `value` is the library's headline: every asset held, leaves and the
leaf wallet's on-chain coins together, valued at the rates of the wallet's own
node, with any asset the node has no rate for listed in `unvalued` and left out.
No asset comes first.

### `getLeafAddress()` — silent, requires connection and developer mode
`{ address, script_pubkey }`: an on-chain address of the leaf wallet on
Sequentia (an unblinded `tb1…`, the same key type as the wallet's own
addresses). Pay it to give the leaf wallet a coin to board, or a coin to pay an
exit's fees with. It is the same address each time it is asked, so a site
cannot grow the wallet's address scan by asking again.

### `boardLeaves({ asset, amount, fee_asset? })` — approval per request
Boards `amount` atoms of `asset` from the leaf wallet's on-chain coins into the
operator's tree: one transaction, which the operator registers before it is
broadcast, so a refused board spends nothing. The coin is a leaf, spendable,
once the transaction is final. The fee is paid in `fee_asset`, or in the asset
boarded when none is named; no other asset is ever chosen for it.

Before the window opens the library quotes the board (`board_quote`): its fee,
its size and the coins it spends, signing and asking nothing. The window shows
the asset, the amount, the fee in the fee asset's own atoms and the size. On
approval the library boards only on the fee shown; if the fee has changed (the
coins or the node's rate moved), nothing is registered or signed and the
request fails with
`refused: the board's fee changed since it was shown; it is now {…}`.
Returns the library's answer:
```js
{ leaf_id, txid, vsize, asset, value: '<atoms>', fee: { asset, amount: '<atoms>' },
  state: 'pending',
  exit_fee?: { fee_coin: 'missing', note } }  // the wallet holds no coin to pay this coin's exit with
```
Refusals before the window, besides the common ones: `asset` or `fee_asset` not
a 64-hex id, `amount` not a positive integer, and the library's quote refusals,
for example `refused: a board of 500 is below the server's smallest leaf in
asset <id>, 1000`, `refused: asset <id> is not accepted for fees by the node
now; …`, `refused: the wallet holds <n> of asset <id> on-chain that it can
spend, and needs <m>`.

### `exitLeaf({ leaf_id, fee_asset? })` — approval per request
Takes one leaf home on-chain by the wallet alone, without the operator: the
transactions of its path still missing, then, once the leaf's transaction is in
a block and its exit delay has run, the claim to one of the wallet's addresses.
After the first run the wallet carries the exit on by itself (each sync takes
it as far as the chain allows) until the claim is final. Fees come from what
each transaction carries for them (a node's reserve, a margin) where that pays
the node's floor, and otherwise from an on-chain coin of the leaf wallet's in
`fee_asset`, or, when none is named, the asset the library chooses among those
the node accepts (the asset moved first).

Before the window opens the library quotes the exit (`exit_quote`), broadcasting
and writing nothing. The window shows the coin, each transaction to broadcast
now with its size, its fee and what pays it, the claim's fee at the node's floor
now, and the exit delay. On approval the library broadcasts the path only on the
fees shown; if they have changed, nothing is broadcast and the request fails
with `refused: the exit's fees changed since they were shown; they are now {…}`.
The claim's fee is the floor when the claim is made. Returns the library's
answer:
```js
{ leaf_id, state: 'unrolling' | 'waiting' | 'claimed',
  broadcast: [{ txid, vsize, fee: [{ asset, amount }] }, …],
  leaf?: '<txid:vout>', next?: '<what happens next>', error?: '<a broadcast refused, in the node's words>',
  claim?: { txid, vsize, pays, to } }
```
Refusals before the window, besides the common ones: `leaf_id` missing,
`fee_asset` not a 64-hex id, and the library's, for example `refused: no coin
<id>`, `refused: coin <id> is spent: there is nothing of the wallet's to exit`,
`refused: the wallet holds no on-chain coin of asset <id> to pay the exit's
fees with`.

### `requestLeafReceive({ asset?, amount? })` — approval per request
A single-use receive request: a fresh key, this wallet's mailbox, and the exit
delay the wallet asks for. `asset` is a 64-hex asset id the operator serves;
`amount` is an atoms string. Both may be left out (the payer then names them).
Returns the library's answer:
```js
{ request: 'request:…',   // the text to hand the payer
  details: { owner, mailbox, exit_delay_units, until, asset?, value?, … } }
```
`until` is the median time at which the request lapses; nobody pays it after
that. The payment arrives in the wallet's mailbox. While a request the wallet
handed out waits, the wallet reads its mailbox about once a minute (every few
seconds in default mode) until the request is paid or lapses; a request with no
lapse date, one handed out before requests carried it, is read so for the
27 days a request lasts. A payment to a request another wallet of the same
phrase handed out is taken in by the library's catch-up between the phrase's
wallets: the wallet keeps waiting for it and runs that catch-up whenever the
library allows one (once every ten minutes of the chain's median time) until it
holds the coin, for at most six catch-ups. Each coin taken in fires
`leafArrived`.

The approval window says the site asks for a receive request for leaves, and
shows the asset and the amount, or "any" for each left out.

Refusals before the window: `asset` not a 64-hex id, `amount` not a positive
integer, user mode, no operator joined. Refusals of the library after approval,
for example an asset the operator does not serve
(`refused: the server does not serve asset <id>`).

### `sendLeaves({ request, asset?, amount? })` — approval per request
Pays a receive request from this wallet's leaves, out of round: no transaction
and no round. `request` is the text a receiver handed out (`request:…`, or any
other prefix the library reads). `asset` and `amount` are needed only when the
request leaves them out; a request that names an asset is paid in that asset
alone.

Before the window opens the wallet reads the request and refuses one it cannot
pay as asked: not a receive request (`the receive request: the text is not
one`), for another chain or operator (`the receive request is for operator
<key>, not this wallet's`), an asset other than the request's (`the request
asks for asset <a>, not <b>`), no asset or no amount from either side. The
window shows the asset and the amount paid, the receiver's key and mailbox, and
when the request lapses; what is approved is what is paid, since the wallet
passes the shown asset and amount to the library, which refuses a mismatch with
the request. Returns the library's answer:
```js
{ sent: { asset, value, to },          // `to`: the receiver's leaf key
  inputs: ['<leaf id>', …],            // this wallet's coins spent
  margins: { asset, checkpoints: ['<atoms>', …], reassignment: '<atoms>' },
  change: '<atoms>' | null,
  transfer: { … } }                    // the operator's co-signed transfer
```
The margins are atoms of the asset moved, left in the tree for the fees of
taking the coins on-chain; nothing is paid to the operator for a payment out of
round. Refusals of the library after approval, in its words, for example:

- `refused: the request lapsed at <t> (a median time; the chain's is <now>): ask the receiver for a new one`
- `refused: <amount> is below the operator's smallest leaf in asset <id>, <min>`
- `refused: the wallet holds <n> of asset <id> in live coins, and paying <amount> takes …`
  (not enough live leaves of the asset, with what the margins need);
- the operator's refusal, with its code and status, for example
  `the server refused cosign_transfer (409 key_reused): …` for a second payment
  of one request.

### Leaf events

Delivered to connected sites only, and only in developer mode:

- `leafArrived` — `{ leaf_id, asset, value, kind }` for each coin a sync
  accepted from the mailbox (`value` in atoms). It fires once per coin, from
  the sync that accepted it, whoever asked for that sync. A coin paid to a
  request another wallet of the phrase handed out fires it once the catch-up
  has taken it in, also when one sync both reads the payment and takes it in;
  the other coins a catch-up takes in (those the phrase's other wallets made
  themselves) do not. A claim of a
  distribution, which the wallet takes up by itself (see below), arrives with
  `kind: 'claim'`, `leaf_id` the coin it was paid on to.
- `leafSyncDue` — `{ now, next_sync_at, why? }` when the library's schedule
  falls due, just before the wallet runs the sync it asks for. `why` is the
  library's reason when something holds the time (a waiting receive request).

`getCapabilities().features` carries `leaves` on builds that serve this
section (`getLeafBalances`, `getLeafAddress`, `requestLeafReceive`,
`sendLeaves`, `boardLeaves`, `exitLeaf`), and `events` lists `modeChanged`, `leafArrived` and `leafSyncDue`.

## On-chain orders filled from leaves and placed from them (developer mode)

A site's on-chain room (the SeqDEX site's leaves room first) uses these to fill an
ordinary on-chain order, a SeqDEX covenant order resting on the chain, with the
wallet's leaves, and to place such an order from leaves. They are leaf methods: in
user mode each refuses with the developer-mode error above, and `leafTake` reaches no
site. Every check, price, fee and refusal is the leaf wallet library's; the wallet
takes nothing on the site's or the relay's word.

### `getLeafOperator()` — silent, requires connection and developer mode
The operator this wallet joined, as a room names it:
```js
{ operator: '<x-only key hex>', server: '<url>', genesis_hash,
  assets: [{ asset, min_leaf, fees: { refresh_ppm, refresh_base, offboard_ppm, offboard_base, … } }],
  fills: { order_margin_seconds, forfeit_window_seconds, block_seconds },
  forfeit_window_seconds }
```
A take pays the operator its offboard fee (`offboard_ppm`, `offboard_base`) in the asset
it pays with. The operator takes an order only while its refund lies more than
`order_margin_seconds` ahead.

### `takeOrder({ order, amount?, max_fee_ppm? })` — approval per request
Fills `amount` atoms of an on-chain order (all of what it holds when left out) from
this wallet's leaves, through the operator's round: the round spends the order, pays
its maker on the chain, and pays this wallet a leaf of what it fills. `order` is the
relay's offer as its order book serves it (the covenant terms with the outpoint
where the order rests). `max_fee_ppm` raises the wallet's bound on the operator's
fee, in millionths of the price (the library's default otherwise).

Before the window opens the library quotes the take (`take_quote`): it rebuilds the
order's script from the terms, finds it on its own node at the outpoint, unspent,
final and holding what the terms sell, and prices the fill by the covenant's own
arithmetic. The window shows what is got (a leaf of the filled amount, once the round
is final), what is given (the price and the operator's fee, in the asset the order is
paid in), the price paid to the maker, the fee, what rests of the order after the
fill, the operator, whether the wallet first pays itself a coin of exactly that much
out of round, and the wallet's part: once the operator builds the round, the wallet
hands over the forfeit of the coin it gives within the operator's forfeit window
(`forfeit_window_seconds`). On approval the library takes only on the fill, price and
fee shown (`refused: the take's fee changed since it was shown: it is now …` otherwise, and the same for its fill and price).
Returns the library's answer:
```js
{ take: '<id>', state: 'pending', order: '<txid:vout>', filled, remainder, price, fee,
  asset_a, asset_b, gives: ['<leaf id>'], wants: [{ nonce, asset, value }], paid_itself?, note }
```
The wallet then carries the take on by itself, with no window open: its offscreen
document syncs every few seconds while the take waits on its forfeits, hands them over
as soon as the round is built, and takes the new leaf once the round is final. The
take, and the record the wallet keeps of it, survive the popup closing and a browser
restart; after a restart the wallet must be unlocked again before the window runs
out (the toolbar badge shows `!` while a take waits on a locked wallet). A take whose
forfeits do not come in time is voided by the operator, and its coins are the
wallet's again.

The fee is paid in the asset the order is paid in, as the operator's schedule for that
asset asks; no other asset is chosen for it.

Refusals before the window, besides the common ones: `order` not an object carrying
covenant terms, `amount` or `max_fee_ppm` not a whole number, and the library's quote
refusals, for example `refused: order <txid:vout> is confirmed: a round takes an order
once its transaction is final`, `refused: order <txid:vout> is spent, in a block or in
the node's mempool: it was filled or refunded`, `refused: … leaves 5000 resting, below
the order's min_lot of 10000: …`, `refused: the operator's fee … is …, above the
wallet's bound of … ppm of the price …`, `refused: order <txid:vout>: the terms do not
make the script on the chain there: …`. After approval, the operator's refusals, for
example `the server refused take_order (409 order_taken): …` for an order another take
holds.

### `getLeafTakes()` — silent, requires connection and developer mode
The takes this site made, each as the wallet knows it now:
```js
{ takes: [{ take, stage, state, round, order, offer_id, pair, asset_a, asset_b,
            filled, price, fee, remainder, leaf: { leaf_id, asset, value, state } | null,
            forfeit_window_seconds, at }] }
```
`state` is the library's participation state; `stage` says it in a room's words:
`submitted` (the operator holds the take; no round fills it yet), `handing-over` (the
round is built; the wallet hands over its forfeits), `forfeits-in` (the round goes out
once every take in it has handed its forfeits over), `released` (the round is final and
the wallet holds the leaf), `void` (the take did not happen; its coins are the
wallet's again). Whether the round is in a block, final or undone is the relay's fill
record of `round` (`GET /v1/market/{base}/{quote}/fills`): a fill is final once its
block is certified and its Bitcoin anchor buried, and a fill whose block leaves the
chain is undone until the round is mined again.

### `placeOrderFromLeaves({ sell, amount, want, rate_num, rate_den, min_lot?, expiry?, max_fee_ppm? })` — approval per request
Places an ordinary on-chain order from this wallet's leaves: it sells `amount` atoms of
`sell` for `want`, `rate_num` atoms of `want` for every `rate_den` atoms sold (each
fill's price rounded up), in fills of at least `min_lot` atoms, refundable once the
chain's median time passes `expiry` (unix seconds; a day ahead when left out). The
operator's round pays exactly `amount` into the address the order's terms make; once
that round is final and the payment unlocked into the address, the order rests there
with its maker offline, and anyone fills it. It cannot be cancelled before `expiry`:
what rests then is taken back by its refund. Its credits are paid to a key of the
wallet's own, never to a leaf.

Before the window opens the library quotes the placement (`order_quote`): the coins
given up, the fee (each coin's refresh fee, the offboard's fee and the margin the
offboard output keeps for its unlock), the change, and the order's full price. The
window shows these, the refund time, and the relay it is listed at. The fee is paid in
the asset sold, from the coins given up. On approval the library places the order only
on the fee and the coins shown (`refused: the order's fee changed since it was shown: it
is now …` otherwise). Returns the library's answer with the offer id the wallet lists it
under:
```js
{ order: '<id>', state, terms, amount, fee, gives, change, offer_id, note }
```
Once the order rests, the wallet lists it on the on-chain relay by itself (after every
sync of the leaf wallet): it reads the output at the order's outpoint from the explorer
and posts the offer only when that output pays the terms' script, in the clear,
holding exactly the order's amount, signed with a key derived for that order alone.
It posts it again before the relay's listing runs out, for as long as the order rests.

Refusals before the window, besides the common ones: an asset that is not a 64-hex id,
the same asset sold and wanted, an amount, rate, lot, expiry or fee bound that is not a
positive whole number, and the library's quote refusals, for example a refund too soon
for the operator's order margin, or too few live leaves of the asset sold.

### `getLeafOrders()` — silent, requires connection and developer mode
The orders this site placed from leaves, as the library reads them from the chain each
time, and where the wallet listed them:
```js
{ orders: [{ order, offer_id, state, rests_at, holds, terms, fills, credits, refund_from, note,
             posted: { at, outpoint, relay_expires, maker_pubkey } | null, post_error }] }
```
`state` is the library's: `waiting` and `in_round` (its round), `unlocking`, `resting`,
`filled`, `refunded`, `spent`, or `not_placed`.

### `leafTake` event
`{ take, stage, state, round, … }` as `getLeafTakes` answers a take, to the site that
made it, each time the take changes; in developer mode only.

`getCapabilities().features` carries `leaf-orders` on builds that serve this section.

## The in-tree swap between two wallets that hold leaves

Two wallets that hold leaves of one operator swap two assets in one reassignment in
the operator's tree: nothing goes on the chain until a round settles it, and neither
wallet can take the other's asset without giving its own. The two wallets pass two
texts between them, which the site carries: the maker's offer, then the taker's
acceptance. These methods are refused in user mode, and to a wallet that has joined no
operator, with the same words as the other leaf methods. BTC is never a leaf: both
assets are Sequentia assets.

### `leafSwapOffer({ give_asset, give, want_asset, want })` — approval per request
Offers `give` atoms of `give_asset` for `want` atoms of `want_asset`. The library makes
the offer first (`swap_offer`): it holds the coins the offer spends and signs nothing.
The window shows what is given, what is got, and what the maker pays: the
reassignment's margin and the margins its coins leave, in the asset given. Rejecting
cancels the offer at once and frees the coins. A site has at most one offer waiting for
the person's approval: a second asked meanwhile is refused at once (`an offer from this
site already waits for your approval: approve or reject it first`), makes no offer and
opens no window. Returns:
```js
{ swap: '<id>', offer: '<text>', gives: { asset, value }, gets: { asset, value },
  pays: { asset, margin, margins } }
```
The site hands `offer` to the other wallet.

### `leafSwapAccept({ offer })` — approval per request
Accepts another wallet's offer. The library reads it first (`swap_read`): it checks the
maker's coins as a receiver checks a coin, that they keep exactly what the offer gives,
its change and its margin, and that the first output is what the maker wants; it signs,
holds and stores nothing. The window shows what is got (a leaf), what is given, what
this wallet pays (the margins its coins leave), what the maker pays, the change, and
the date by which the coins got must be taken on the chain at the latest (every coin a
swap makes rests on every coin it spends). On approval the library signs only on the
terms shown (`refused: the swap's terms changed since they were shown; they are now …`
otherwise). Returns:
```js
{ swap: '<id>', accept: '<text>', gets, gives, pays }
```
The site hands `accept` back to the maker.

### `leafSwapComplete({ accept })` — approval per request
Completes a swap this site offered from this wallet with the other wallet's acceptance.
The window shows the offer it completes as the library answered it when it was made.
On approval the library checks that the acceptance keeps the maker's coins and outputs
exactly as offered, signs the maker's side, and has the operator co-sign; both wallets'
new leaves then wait for them at the operator. Returns `{ swap, done: true }`.

### `getLeafSwaps()` — silent, requires connection and developer mode
The swaps this site started from this wallet, as the library lists them:
```js
{ swaps: [{ swap, role: 'maker' | 'taker', state: 'open' | 'accepted' | 'done' | 'cancelled',
            gives, gets, offer? }] }
```
`offer` is an open offer's text, to hand to a taker again.

### `leafSwapCancel({ swap })` — approval per request
Cancels a swap this site started. An offer frees its coins. An acceptance has the
taker's signatures in it, so the wallet spends the coins it signed to a fresh leaf of
its own, after which the acceptance can never complete; the library's answer says so,
or that the coins are already spent by the maker completing the swap.

`getCapabilities().features` carries `leaf-swaps` on builds that serve this section.

## Orders resting as leaves in the operator's tree (developer mode)

An order can rest as a leaf of the operator's tree: its maker rests it and leaves, and
takers fill it there, each fill one transfer in the tree that the operator co-signs and
the leaf's own program holds to the order's terms: the maker is paid at least its
price, in a leaf under one of four keys of the maker's wallet, and what a part fill
leaves rests again at a new coin under the same terms. The maker cancels it with the
operator. The relay lists such an order (offer member `resting_leaf`) only while the
operator's state view says it rests at the coin the listing names, holding what the
listing says, and follows it from coin to coin. These methods are refused in user mode,
and to a wallet that has joined no operator, with the same words as the other leaf
methods. BTC is never a leaf: both assets are Sequentia assets.

### `restOrder({ sell, amount, want, rate_num, rate_den, min_lot?, expiry?, max_fee_ppm? })` — approval per request
Rests an order selling `amount` atoms of `sell` for `want`, `rate_num` atoms of `want`
for every `rate_den` atoms sold (each fill's price rounded up), in fills of at least
`min_lot` atoms (the whole amount when left out). `amount × rate_num / rate_den` must be
a whole number of atoms: the listing states the order's whole price. `expiry` (unix
seconds, a median time; a week ahead of the chain's when left out) is when the order,
if its leaf is ever taken on the chain and lands as an on-chain order for the same
terms, may be refunded; the operator co-signs no fill within its order margin (six
hours) of it.

Before the window opens the library quotes the rest (`order_rest_quote`): the coins
given up, the fee (their refresh fee, in the asset sold) and the change. The window
shows what is given, what is got if filled whole, the smallest fill, the fee, the
change, the operator and the relay it is listed at; on approval the library rests the
order only on the fee and the coins shown. Returns the library's answer with the offer
id the wallet lists it under:
```js
{ order: '<participation id>', state, terms, amount, fee, gives, change, landed_pays, offer_id, note }
```
The next round makes the order's leaf. While its participation waits, the wallet syncs
every few seconds, so its forfeits go in as soon as the round is built; once the round
is final the library publishes the order to the operator, and the wallet lists it on
the on-chain relay by itself (after every sync), at the coin it rests at and what that
coin holds, signed with a key derived for that order alone, and posts it again before
the listing runs out while it rests. The wallet must stay open, unlocked, until then;
after that it may close, and takers fill the order while it is away. Each fill's credit
is the wallet's at its next sync.

### `fillRestingOrder({ order, amount? })` — approval per request
Fills `amount` atoms (all of what rests when left out) of an order resting in the tree
of the operator this wallet joined. `order` is the relay's offer of it, as served
(its `resting_leaf` member). Before the window opens the library quotes the fill from
the operator's own view of the order (`order_fill_resting_quote`): the coin it rests at
now, what the fill takes and pays, the fee (the fill transaction's margin, in the asset
paid), the coins given up, the change and what rests after. The window shows these,
the order and the operator; on approval the fill is made of the order as the quote
served it, only on what it showed. If another taker filled the order first, it rests at
another coin and the operator refuses the fill (`order_moved`), giving the coins back:
the wallet then asks for a new quote and fills the order where it rests now when that
takes the same amount at the same price for no more fee, and refuses otherwise. Returns:
```js
{ order, filled, paid, fee, change, gives, coin, answer: { transfer_id, coins }, moved_from?, refused_first? }
```
`moved_from` is the coin the order rested at when the window showed it, when it moved.
The leaf got is operator-confirmed, as any coin paid in the tree, and final once the
round the order rests on is final.

Refused before the window, besides the common ones: an offer without a `resting_leaf`
member, an order of another operator, and the library's quote refusals (a fill below the
lot, one leaving less than a lot, an order not resting, too few leaves of the asset paid
that expire no later than the order's coin).

### `cancelRestingOrder({ order })` — approval per request
Cancels an order this site rested from this wallet (`order`: its id). The library quotes
the cancel first (`order_cancel_resting_quote`): the coin it rests at, what that holds,
what comes back as a leaf of the wallet's own and the fee (the transfer's margin, in the
asset sold). The window shows these; on approval the coin is spent into that leaf, only
as quoted, and the wallet withdraws its listing from the relay (which delists the order
from the operator's view in any case). Fills made before stand. Returns
`{ order, state: 'cancelled', coin, transfer }`.

### `getRestingOrders()` — silent, requires connection and developer mode
The orders this site rested from this wallet, as the library and the operator show them:
```js
{ orders: [{ order, rested_by, offer_id, at, amount, state, coin, holds, fills_left, fills, credits,
             listed: { at, coin, relay_expires, maker_pubkey } | null, post_error }] }
```
`state` is the operator's (`resting`, `filled`, `cancelled`, `exhausted`, …), or the
library's while the order has no leaf yet (`participating`, `not_rested`). `credits` are
the leaves the wallet holds of the order's fills.

`getCapabilities().features` carries `resting-orders` on builds that serve this section.

## Events

Subscribe with `window.sequentia.on(event, handler)` and unsubscribe with
`window.sequentia.removeListener(event, handler)`; both return the provider:

- `accountsChanged` — `{ accounts: [] }` fires when the wallet locks (site
  should treat the session as suspended).
- `disconnect` — `{}` fires when the user revokes this site in Settings.
- `modeChanged` — `{ mode }` fires on every page when the user changes the
  wallet's mode (see "The wallet's mode").
- `leafArrived`, `leafSyncDue` — connected sites only (see "Leaf events").
- `leafTake` — the site that made a take, in developer mode (see "On-chain orders
  filled from leaves and placed from them").

The mode and leaf events reach a page through its tab, so a page that
subscribed keeps hearing them after the wallet's service worker has slept.

The provider also carries `isSequentia: true` and `network:
'sequentia-testnet'` as plain properties, readable without a request.

## Market and limit orders the wallet settles its own way

A site names a market, a side and an amount, and the wallet does the rest: it reads
the book itself, chooses which orders to take and how the trade settles, shows one
approval, and keeps the site's resting orders and trades. Nothing in these methods
names a rail, and they work the same in either mode, so a site in user mode needs
nothing else to trade. The wallet takes only orders it can settle in one step:

- **Between two Sequentia assets**: the covenant orders on the on-chain book (both
  ways round: an order selling the quote for the base, listed on the reversed
  market, is a bid). Each order taken is one transaction that pays its maker on the
  chain and this wallet in the same transaction, or does nothing; no maker has to be
  online. What the order holds is read from the chain, not from the relay's listing.
  What a limit order does not fill rests on the book as an order of the same kind,
  funded from this wallet at the limit price and listed on the relay by the wallet
  itself; it fills with the wallet closed, its maker credits count in the asset's
  figure and are moved into the wallet's own coins, and what is left of it can be
  taken back once its time has run out (a day after it is placed, by the chain's
  median time). Every fee is paid in the asset the wallet gives, never in another.
- **In developer mode, with an operator joined**: an order resting as a leaf in that
  operator's tree is one more order of the market. When the best of them prices at least
  as well as every covenant order and holds the whole trade, the trade fills it in the
  tree from the wallet's leaves (as `fillRestingOrder` does, one transfer the operator
  co-signs, its fee in the asset given), and nothing goes on the chain. In user mode the
  wallet does not take such an order, nor in a market of a supervised asset (one its
  issuer can freeze), in which the operator serves no resting order.
- **Against BTC** (`quote: 'BTC'`): the quotes of makers who settle instantly over
  Lightning, through this wallet's own channels. Such a trade does not rest: a limit
  order against BTC trades what the book offers at the price or better, and the rest
  is not placed. A trade the wallet's channels cannot carry is refused before any
  approval, with what they hold.

### `placeOrder({ type, base, quote, side, amount, price?, post_only?, rest?, min_fill?, take_back_after? })` — approval per request

**In user mode**, once the wallet has joined the operator its user mode runs on, the order
is settled the way the popup's Trade tab settles a trade, from the wallet's leaves (the web
wallet's `site-orders.js` over its user composer engine, `user-trade.js`): a market order
is one trade at the best price the single-step book offers (an order resting in the tree,
a maker's in-tree swap, a covenant order taken in a round, or BTC over the wallet's
Lightning), a purchase of a base amount being priced first for what it costs; a limit order
is that trade when its price meets the limit, and otherwise rests whole on the book as an
order placed from the wallet's leaves, listed on the relay once it rests and taken back by
its refund once its time has run out (`cancelOrder`). Against BTC a limit order only
trades. The approval shows what is paid, what is got and the fees, in default mode's
words, and the answer has the same shape (`filled` is 1 for a trade). A trade whose step takes
longer than 20 seconds (a purchase paid in BTC pays the maker's invoice from the Bitcoin ark,
behind the wallet's other work) is answered while it goes on, with `filled: 0`, `under_way: 1`
and its `state` from `getOrders` (`'sending'`), and `gave` and `got` of `'0'`: nothing of it is a
fill, and the site follows it through `getOrders`. Every other wallet
that serves `placeOrder` through a channel or a relay (`doc/PAIRING.md`) settles it the
same way.

**In developer mode**, and in user mode before the wallet has joined an operator:

- `type`: `'market'` or `'limit'`.
- `base`: 32-byte hex asset id. `quote`: 32-byte hex asset id, or `'BTC'`.
- `side`: `'buy'` or `'sell'` of the base asset. `amount`: base atoms (decimal string).
- `price` (limit only): quote atoms per one whole base unit (10^precision base atoms),
  a decimal string; the limit order trades at that price or better and rests the
  rest exactly at it.

Between two Sequentia assets the orders taken are the ones SeqDEX's book lists: the
on-chain book's covenant orders (and, with an operator joined, orders resting in its tree,
above), cheapest first, each in one transaction that pays its maker and the wallet
together, with no maker online. An interactive maker's offer is not listed on the book,
so `placeOrder` does not take it; a site's room takes one with `dexFillOnchain`. The wallet receives at its
usual address, in the clear; a balance held at a blinded address is first moved to it
in one transfer, as part of the trade. A market order goes no further than 5% past the
best order on the book and takes at most six orders; what the book does not reach near the best price is not traded, and
the approval says so. The approval lists what is given, what is got (now, and later
as others fill a resting order), the fees, and the resting order with when it can be
taken back, each amount also in the reference currency. Returns
`{ trade, filled, failed, order, order_error, gave, got }`: `filled` is how many orders
were taken (an order that cannot be taken, say taken by someone else first, is skipped,
its error in `failed`, and nothing of the wallet moves for it; the next orders the book
lists take its place, at the worst price approved or better (a limit order's own price),
for no more than the approval gave for it and in no more orders than it showed), `gave`
and `got` what the orders taken gave and got, `order` the id of the order left resting or
`null`. Refused before any approval: an unknown or unpriced asset, a market with
nothing to take, a limit order with no price, an amount and price too large to rest
together, a balance short of the trade and its fees, and a trade against BTC the
wallet's channels cannot carry.

**Limit order options**, in either mode, each listed in `getCapabilities().features`
when the wallet serves it (a site shows an option only then):

- `post_only: true` (`order-post-only`): the order only rests. One that would take any
  order on the book now is refused before any approval ("This order would trade at
  once. Nothing was placed."), and so is one against BTC, which never rests.
- `rest: false` (`order-no-rest`): the order only trades what meets its price now, and
  nothing of it rests. One the book does not meet is refused before any approval. It
  cannot be asked with `post_only`.
- `min_fill` (`order-min-fill`): base atoms, the smallest part of the resting order one
  fill may take; for a purchase the order holds the quote, so its smallest fill is that
  amount at the price, rounded up. More than the order is refused. Without it, a tenth of
  the order in user mode and a thousandth in developer mode.
- `take_back_after` (`order-take-back-after`): whole seconds from now, from 3600 (an hour)
  to 604800 (a week), after which what is left of the order can be taken back. Without
  it, a day. In user mode the operator takes an order resting from leaves only some hours
  ahead of its refund, so a shorter time becomes the earliest it allows; the approval
  shows the time it is.

A market order refuses all four. `min_fill` and `take_back_after` shape only what rests,
so beside `rest: false` they change nothing.

### `getOrders()` — silent, requires connection

This site's resting orders and trades, and where each stands, read each time: how much
of an order has filled from the chain (the order followed from where it was placed,
through each spend that pays its maker), and whether each fill is final from the
relay's records of the chain:

```js
{ orders: [{ order, market: { base, quote }, side, price, at, amount, filled, holds, sell,
             state,            // 'placing' | 'open' | 'filling' | 'filled' | 'withdrawn'
             settled,          // every fill of it final
             take_back_from, take_back_from_text, can_take_back,
             fills: [{ txid, filled, credit, state, standing }], note }],
  trades: [{ trade, at, market, side, type, kind, order,
             state,            // 'sending' | 'sent' | 'settled' (| 'failed' for a trade against BTC)
             fills: [{ txid, base, quote, state }] }] }
```

`amount` and `filled` are in base atoms. A fill is `'settled'` only once the relay
calls it final (its block certified and its Bitcoin anchor buried); until then it is
`'sent'`, and a fill whose block leaves the chain is `'sent'` again. A trade against BTC
is `'settled'` when its swaps have. The wallet also lists, on each call, any order
whose funding has reached a block.

### `cancelOrder({ order })` — approval per request

Takes back what is left of one of this site's resting orders, once its time has run
out: the order leaves the book and its coins return to the wallet, the fee paid in
the asset it holds. Before then an order cannot be taken back by anyone, since the
chain lets only a taker paying its price spend it: the call is refused with the words
`this order can be taken back from <time> UTC; until then it stays on the book for anyone
to fill at your price`. Returns `{ order, txid }`.

## Design notes for the DEX

- Match rail-blind, settle by rail: the provider deliberately exposes both the
  on-chain surface (`signPset`/`broadcast`) and the Lightning surface
  (`createInvoice`/`payInvoice`), so the DEX site can implement same-chain
  atomic swaps, covenant resting orders, and LN legs against one wallet API.
- The wallet enforces first principles the site must not fight: no privileged
  asset (fee selection is the wallet's), transparent-by-default addresses,
  amounts always in atoms.
- Anything not yet covered here (for example HTLC secret management for
  cross-chain swaps) should be proposed as a protocol extension in this file
  before being built into the site.

## dexMarketOrder

`request({ method: 'dexMarketOrder', params: { room, base, quote, side, baseAtoms } })`

One-approval market order. The wallet re-fetches the room's order book itself,
plans a walk across the opposing resting orders best-first (bounded at 5% past
the best price), and shows a single aggregate approval: total paid, total
received, number of orders walked. After approval the walk executes inside the
wallet's persistent engine; the call returns `{ jobId, pending: true }` and the
site polls `dexJobResult` exactly as for `dexSwapLn`. The finished result is
`{ market: true, baseAtoms, quoteAtoms, slices: [{ ok, offerId, ... }] }` —
a failed slice is skipped, never retried blind, and never fails the whole
order while any slice settled.

- `room`: `'ln'` (pure-Lightning book) — other rooms not yet served.
- `base`: 32-byte hex asset id. `quote`: 32-byte hex or `'BTC'`.
- `side`: `'buy' | 'sell'` of the base asset. `baseAtoms`: decimal string.

## dexPlaceLimit

`request({ method: 'dexPlaceLimit', params: { room, base, quote, side, baseAtoms, limitQuoteAtoms } })`

Limit order, fill-then-rest. `limitQuoteAtoms` is the quote-side total for the
whole `baseAtoms` (the exact integer price). Anything the book already crosses
at your price or better fills immediately (same engine as a market order,
bounded by the limit instead of slippage); the remainder RESTS on the book as
a live offer served by the wallet itself: the wallet answers lifts, registers
holds on its own node, pays the counter-leg, settles — the full maker
choreography, atomically per fill. One approval covers both halves.

Presence is honest: the resting offer lives while the wallet's engine lives
(offers expire within the hour otherwise). Poll `dexJobResult` for state:
`{ resting: true, remaining, filledAtoms, ... }` while resting, then a final
`{ done: true, result: { rested, baseAtoms, quoteAtoms, fills } }` when fully
matched.
