# Architecture and developer invariants

Ambra browser (`sequentia-extension`) is a Chromium Manifest V3 extension
wallet for Sequentia and Bitcoin testnet4, built on SWK's `lwk_wasm`. This
document describes the design principles, runtime invariants, vendoring rules,
endpoint configuration, and known limitations that govern changes to the
codebase.

## Design principles

1. **Dual-chain, one address.** BTC (testnet4) is a first-class asset; the
   default unblinded Sequentia address is the Bitcoin address (`tb1…`). Do not
   add a Sequentia-only mode.
2. **No privileged asset.** tSEQ is one row among equals: no "native asset"
   labels, the headline is the portfolio total in the reference currency, and a
   fresh wallet shows only a 0 BTC row (zero-balance assets are hidden, BTC
   excepted).
3. **Fee rates are in the fee asset's own units.** Fees are payable in any
   priced asset; rate units are the fee asset's own units per vByte, never
   "sat/vB" (BTC sends excepted). There is no 1:1 fallback for unpriced assets:
   `feeRateFor` throwing is the intended design, not a bug.
4. **Transparent by default.** Confidential addresses (`tsqb1…`) are opt-in per
   call.
5. **Never blind-sign.** OpenAMP transfers recompute sighashes locally and
   abort on mismatch. A site's PSET is read and signed by the kit
   (`Wollet.signingScope`, `Signer.signScoped`) from the transaction being
   signed and the wallet's own records, and the approval counts only what every
   signature covers (`src/psetscope.js` only renders the wording). Contract
   checks and signatures belong to the kit's contract engine (`src/contracts.js`
   hands it the request): never decide contract rules in JavaScript, and sign
   only the digest the approval page showed. Interactive maker swaps verify the
   maker's co-signed transaction against the wallet's own half
   (`Wollet.seqdexVerifyAccept`) before signing; never sign a maker's answer
   unchecked.

## Architecture invariants

### Service worker, wasm concurrency, and runtime environment

- **No bundler, no framework, plain ES modules** (matching
  `sequentia-web-wallet`). Content scripts are split: `content/inpage.js` runs
  in the `MAIN` world and `content/content.js` relays messages from the
  isolated world.
- **`localStorage` shim in the service worker**: service workers have no
  `localStorage`, which `vendor/seqln.js` requires. `src/shim.js` installs a
  synchronous write-through shim backed by `chrome.storage.local`; import
  `src/shim.js` first and call `hydrateShim()` before any Lightning code runs.
- **BigInt never crosses the message boundary**: extension RPC messages are
  JSON, so all provider RPC amounts are strings. Internal messages between the
  service worker and offscreen documents serialize `BigInt` values as
  `{ $big }` via `src/wire.js`.
- **`withWollet` serialization (`src/engine.js`)**: `wasm-bindgen` forbids
  re-entrant `&mut` access, so every scan and build-to-broadcast sequence must
  run through the `withWollet` queue. The message-driven service worker has
  more concurrency than a web wallet page, making this serialization
  load-bearing.
- **Offscreen build stamp (`OFFSCREEN_BUILD`)**: the `OFFSCREEN_BUILD` literal
  on the first line of `offscreen.js` is returned in response to the service
  worker's `hello`. The worker reuses an existing offscreen document only when
  its stamp equals `manifest.json`'s `version`; otherwise it replaces the
  document and waits for a matching one. Bump both together on every version
  change, or offscreen jobs fail with "the wallet engine did not come up". Both
  `test/offscreen-stamp.test.mjs` and `scripts/sw-console-check.mjs` verify
  this invariant.

### Own-transaction ring, replay guard, and scan cache

- **Own-tx ring**: every Sequentia broadcast that spends a coin of the open
  wallet (PSET or raw hex) extracts the `Transaction` safely, applies it to the
  live wollet directly (logging failures rather than swallowing them), and
  records it in the own-tx ring. Foreign raw broadcasts spending no wallet coin
  are relayed without touching the wollet or ring. After every `applyUpdate`
  (on both the main and maker-credit wollets), recent own broadcasts not yet
  returned by the scan are re-applied in one pass (`replayPlan` in
  `vendor/own-txs.js`): never one the wollet already holds, and never one whose
  coin another held transaction spends. After a scan with no update,
  unconfirmed spenders of unapplied sends are checked at `/tx/<id>` (with a
  bounded timeout) and a 404 triggers one rebuild from empty; double-counted
  coins also trigger one rebuild from empty (`src/replay-guard.js`, with
  bounded exponential backoff on rebuild failure). Rebuilds and post-broadcast
  holds check the wallet generation so a lock or wallet switch mid-flight
  discards stale state, and a completed rebuild saves its from-empty update
  directly as the scan-cache base.
- **Scan cache**: IndexedDB persists exactly one kind of `Update` — one
  computed against an empty wollet (from a throwaway scan), aged out weekly.
  Never persist a mid-session incremental update.

### Lightning, staking, and market orders

- **Cross-device channel close scripts**: every device signer, whether built in
  the service worker (`src/ln.js`) or in the offscreen document (`offscreen.js`,
  which requests them from the worker), is given the scripts of the wallet's
  own receive addresses (`engine.ownCloseScripts`, passed via
  `vendor/seqln.js` `setOwnCloseScripts`), so a channel close initiated by
  another device of the same wallet does not stop the node.
- **Staking**: every decision about a stake (where the chain holds one, its
  state, and the unbond and withdrawal transactions) belongs to
  `vendor/stake-records.js`; `src/staking.js` supplies the extension context
  (`stakeCtx`). The regtest staking scripts rewrite `src/config.js` and the
  engine's network solely through `test/regtest/loader.mjs`, which fails if a
  source text it replaces has changed.
- **Market and limit orders (`src/market.js`, `src/market-plan.js`,
  `src/market-orders.js`)**: orders take only what SeqDEX's book lists
  (covenant orders and orders resting in the joined operator's tree), never an
  interactive maker's offer, and replace a failed take with the next listed
  order inside the approval (`fallThrough` in `src/market-plan.js`). Covenant
  order holdings are read from the chain rather than trusted from the relay's
  listing, and every spend is built after a scan started after the wallet's own
  last broadcast (`engine.syncFresh`). Maker credits arrive at BIP86 payouts
  the main wollet does not track: a second wollet over
  `covenantMakerDescriptor` watches them once the wallet has placed an order,
  counts them in each asset's figure, and the minute alarm sweeps them into the
  wallet's own coins.

### Leaf wallet, offscreen host, and mode

- **Offscreen leaf wallet**: the leaf wallet runs in the offscreen document
  (`offscreen-leaves.js`, worker `leaves/worker.js`), never in the service
  worker: the library blocks on synchronous requests, which only a dedicated
  worker may make. Its store (SQLite on the extension's private file system)
  admits one worker at a time. The worker opens it only while the wallet is
  unlocked and has joined an operator, in either mode (its coins have dates to
  keep); locking closes it. Any custom node RPC password for the leaf wallet is
  encrypted inside `ext.vault` alongside the mnemonic (never written in clear
  to `chrome.storage.local`) and held only in `chrome.storage.session` while
  unlocked. Removing a wallet closes both the leaf and Bitcoin
  ark wallets before deleting the vault.
- **Mode and unified balances**: user mode hides leaf internals and blocks leaf
  provider methods and events from sites, while the host still reports
  `leafBalance` so each asset's figure and the headline count leaves in both
  modes. Each asset's figure is on-chain + leaves + Lightning (`ln.balanceFor`:
  `balance_units`, else `spendable_units`) + staked (the Sequence token only,
  `staking.stakedSum`), in both modes (`src/balance-view.js`). User mode shows
  it with no rail controls, its parts a tap away in plain words carrying none
  of `DEVELOPER_WORDS`. Mode and joined operator are stored per wallet keyed by
  the descriptor's tag (`src/mode.js`, matching the web wallet's tag). Mode
  wording is shared across the extension, the web wallet, and Ambra; change it
  in all three together.
- **Background leaf operations and events**: a take of an on-chain order and an
  order placed from leaves (`src/leaf-trade.js`, records in
  `src/leaf-orders.js`) continue with no window open: the host syncs every few
  seconds while a take waits on its forfeits, and the service worker lists an
  order on the relay once the library says it rests. Orders resting in the
  operator's tree (`src/leaf-resting.js`) follow the same pattern. Both run in
  either mode once started; only what a site sees follows the mode. An in-tree
  swap (`src/leaf-swap.js`) records only which site started which swap and the
  library's answer; the host tracks a coin held for a swap (`offered`) until
  the other wallet completes it so its mailbox is read. Mode and leaf events
  reach pages via `chrome.tabs.sendMessage` to the content script rather than
  service-worker ports, which die when the worker sleeps.
- **Popup trades in the background (#94)**: a trade started in the Trade tab
  is followed while the popup is closed by the popup's own engine
  (`vendor/user-trade.js`) over the popup's own records (`swk.usertrade.<tag>`
  in the extension's `localStorage`), run in the offscreen document
  (`offscreen-trades.js`, `src/trade-follow.js`), since a service worker has no
  `localStorage`. The service worker (`src/bg-trades.js`) schedules the passes:
  at once after an unlock, after it starts while the wallet is unlocked, when
  the popup closes and when a trade is confirmed, on the `userTrades` alarm
  every half minute, and at the composer's pace while a trade is open. Exactly
  one follower per wallet moves trades on, by the Web Lock `ambra.userTrades.<tag>`:
  the popup holds it while its composer is open for that wallet, and a pass
  takes it only when free and lets go between two trades once the popup asks
  for it. Each pass is bound to `{ tag, token }`; the token is new for every
  unlocked session of a wallet and operator, and a lock, the auto-lock, a
  wallet made or removed, or an operator joined ends it at once
  (`bgTrades.stop`, before anything awaits). Every command and every POST to a
  maker of a pass is answered only while its wallet is open, unlocked and
  joined to the same operator, checked again synchronously just before the
  command goes (`guard`); the leaf and ark hosts refuse a command whose `tag` is
  not the wallet they hold open. The refusal (`src/wallet-stopped.js`) is never
  one the engine reads as the library's, so a trade is never ended for it. The
  popup's composer is bound to the wallet it was opened for (its records, its
  `default.leaf` and `default.ark` calls carry the tag) and is let go of on a
  lock or another wallet; it redraws on the `storage` event and the
  `trades-changed` event when the background moves a trade of its wallet on.

### Default mode, payment names, and Bitcoin ark

- **Default-mode contract**: user mode follows the web wallet's
  `docs/DEFAULT_MODE.md`. Its wording and route rules live in the vendored
  modules (never rewritten here), and every default-mode screen is tested
  against `forbiddenIn` (`vendor/user-trade.js`).
- **Routing and joining (`src/default-mode.js`)**: in user mode the service
  worker joins the operator pinned in `src/config.js` (`ARCA`) automatically
  after both the server and the wallet's own answer confirm the pinned key. It
  builds receive codes (`vendor/receive-index.js` for New code, the
  Confidential switch's confidential address, `lightning_receive` invoices for
  asset amounts, and LNURL-pay for payment names); claims faucet payouts via a
  mailbox read (`takeIn`) rather than a full sync; and routes sends (code →
  tree, address → chain else `offboard`, invoice → Lightning, BTC → ark first;
  confidential address → chain with amount hidden beside a blinded change
  output to the wallet's own confidential address, moving a round amount out of
  the tree first if needed via `vendor/confidential-pay.js` and
  `src/confidential-send.js`).
- **Mailbox reads and catch-up**: the leaf host boards on-chain assets and
  reads the mailbox every 10 s in default mode (`defaults`), or twice as long
  as the previous read took when longer so a slow operator never saturates the
  library with reads. In either mode it reads every tick while an issued
  receive request waits (`requestWaits`; requests without an expiry wait for
  the 27 days every request lasts). A coin paid to a code issued by another
  store of the same phrase is refused by the mailbox and picked up only by the
  library's catch-up step in `sync` (at most once every 10 minutes of median
  time): the host tracks each refused coin and syncs once catch-up is open by
  the library's clock, at least a minute apart regardless of errors, until it
  holds the coin, for at most six catch-ups or a day (`catchUpWait`,
  `catchUpSyncIn` in `src/leaf-schedule.js`, mirroring the web wallet's
  `leaves.js`); a refusal only brings the next tick forward.
- **Payment names (`vendor/lnaddr.js`, `vendor/name-stock.js`)**: the payment
  name's link with the name service (`mountLnAddress`) runs in
  `offscreen-ark.js` beside the Bitcoin ark that issues its invoices, each
  committed to the served LNURL-pay metadata (`invoiceCommitted` over
  `metadataHash`). It stocks signed receive codes with the service and tops them
  up, each code produced by the service worker at the stock's chosen index
  (`default.nameCode` from `default.nameIndices`). Every wallet in default mode
  ensures a name automatically (`nameEnsure` from the popup and the
  once-a-minute alarm: the name its key holds, else its word name, never
  re-created once removed). Receive shows the name as the QR code only while
  the service confirms this key holds it and answers (`nameShown`,
  `receiveCode` `isName`, wording in `src/receive-view.js`); changing or
  removing it lives in Settings. Send verifies a name's code against the name's
  key and any previously pinned key (`namePins`).
- **Bitcoin ark and Lightning-to-ark migration**: BTC runs in
  `offscreen-ark.js` (scope `ark`), open in both modes so its BTC counts in
  BTC's figure. In default mode it boards confirmed `tb1` coins signed with the
  phrase's own keys within the ark server's published limits (`info`) and the
  web wallet's band (`vendor/ark-limits.js`, applied by `src/ark-band.js` and
  the service worker's `boardBtcSoon`, `moveDownSoon`, and `receiveCode`):
  refilled only below a quarter of its resting level, excess above the resting
  level moved back to the wallet's address once the ceiling is reached, and
  payments at or above the band's `direct` threshold routed directly to the
  address. Single Lightning payments are capped at the operator's published
  `max_payment` (`vendor/asset-lightning.js` `lnMaxPayment`), or 1,500 USD when
  omitted; these limits come from the web wallet and are never decided here
  (tests may override them via `ext.arkLimits` in local storage). The popup's
  composer reaches the leaf library (`default.leaf`) and ark Lightning
  (`default.ark`) through the service worker. Balances in the wallet's own
  Lightning channels migrate automatically to the ark and tree in default mode
  (`src/ln-to-ark.js`, on the `leafHost` alarm, over the vendored move) while
  remaining counted in the overview (`moving`).

### Operator outage, channels, and paying through rounds

- **Taking coins home without the operator**: the host tracks reachability from
  each sync's `unreachable` flag; while unreachable, `status` carries `home`
  (`{ unreachable, offer, onWay }`) and Balance displays the take-home card and
  review in both modes (`leaves.home`, `leaves.homeQuote`, `leaves.takeHome`).
  Quoting and broadcasting run through `homeQuote`/`homeTake` in
  `vendor/default-arca.js` on the library, broadcasting each exit only at its
  quoted fees. Developer mode's Exit drill operates per leaf
  (`leaves.exitQuote`, `leaves.exit`).
- **Leaf channels**: in developer mode `care` runs with `channels`
  (`careArgs`), so the library opens a channel leaf in each supported asset,
  reads it, and folds its credit. Default mode keeps funds in coins: `care`
  opens and folds no channels there, and the host closes each live channel coin
  into a coin at the next round (`closeChannels`, `channelsToClose`) because
  trades, swaps, and tree payments do not spend a channel's side. The host
  polls remaining channels (`channel_sync`) every 300 ms while the popup is
  open (`seq-ui` port, op `inUse`) and the wallet was used, opened, or paid
  within three minutes, otherwise every 5 s — never while another command runs
  or while a send review is open (`holdReads`). A paid channel reports the
  updated balance immediately. When payable channels change, it emits
  `channelsChanged` and developer mode regenerates its receive code to list
  them (`codeNamesChannels`). Default mode's receive codes and payment-name
  stock codes name no channels (`receiveArgs`: `{ channels: false }`), and any
  older code that named one is regenerated. Channel selection and refusals
  belong entirely to the library.
- **Payments through the next round (`payThrough`)**: every user-initiated leaf
  command goes through `payThrough` (`src/leaf-schedule.js`, matching the web
  wallet's `paying`). A `planned` refusal releases the planned coins,
  `settle_first` sends the named coins through the next round (retried until
  ready), and `in_channel` closes the named channels into the next round; each
  waits for that round and retries the command up to three times before
  reporting in plain words that the payment could not go yet. A refusal of
  `settle_first` itself stands (matching `waitSettled`). While waiting, the
  host's `releasing` state carries `finalBy`, `nextFinalBy`, and the operator's
  usual wait (`settleMinutesOf`); default mode renders `releasingWords` and
  developer mode's Leaves card renders `developerReleasingLine`.

### Leaf command queue, scheduling, and diagnostics

- **Priority and fairness (`src/leaf-queue.js`)**: the host executes one
  command in the leaf worker at a time and queues the rest by priority:
  1. `PERSON` — user-initiated commands (developer page commands, user-approved
     site commands via `leaves.run`, commands that move coins, `homeQuote` /
     `takeHome`, a payment's release sync/polls, user-requested syncs, and
     reads where a user is waiting such as `runUser` with `person` inside a
     hold).
  2. `PROMPT` — follow-ups a user action waits on (faucet `takeIn` and its
     balance report, reads requested via `leaves.ask`).
  3. `SITE` — unapproved site commands (`leaves.run` or `leaves.runUser` with
     `origin`, including provider calls, resting-order preparation in
     `src/market.js`, and site-trade quotes/reviews in `src/site-trade.js`).
  4. `PASS` — the host's scheduled pass, syncs, and mailbox/channel reads.
  5. `UPKEEP` — background reads and maintenance requested by the rest of the
     wallet (`runAny`, unheld trade follow-ups).

  Fairness (`FAIR_TURN`): any lower priority with queued work is served after
  three commands of higher priorities have gone past, so user commands wait at
  most for the running command plus one due command per lower priority (at most
  four), while background passes, mailbox reads, and upkeep are never starved.
- **Stepping aside and post-move read rounds**: user commands that move coins
  and the popup's hold cause background work to step aside for at most 30 s at
  a stretch (`STEP_ASIDE_MOST_MS`; up to 3 minutes for the popup's hold,
  released when the user's step finishes); user reads do not trigger step-aside
  because priority ordering already serves them first. Reads after a
  coin-moving command (coins, participations, balance) execute in numbered
  rounds, one at a time, so callers wait only for the current round and the
  first round started after their command without blocking subsequent callers
  or counting against pass bounds.
- **Per-site isolation and caps (`src/site-context.js`)**: because vendored
  trade modules do not name their caller, each site has its own trade engine
  and review over records keyed by wallet tag and site origin (plus one legacy
  engine for pre-origin records while any remain). Requests run under the
  site's context while unapproved (`SITE`), the user's context once approved
  (including the engine's confirmation hold, where approved always wins), and
  the wallet's context otherwise. Reviews read only library orders not recorded
  by another review (`reviewLeaves`), preventing a lost placement response from
  claiming another site's order. Each site is capped at 16 queued commands (with
  identical waiting reads deduplicated); each wallet line is capped at 16
  waiting reads and 16 other commands, refusing excess immediately as busy.
- **Sync coalescing and kept reads**: only one sync runs at a time; callers
  joining an in-progress sync elevate its priority to the highest caller for
  its remaining steps (including queued commands). Unapproved background reads
  (`runAny`) share identical queued reads and fail as busy after waiting two
  minutes (logged once per minute with caller `from` metadata); callers that
  act on the answer pass `keep` (for example the Lightning-to-ark move). Inside
  `drawing` (`channelPart` and `moving`), `src/kept-read.js` returns the last
  reading or none without issuing per-figure commands or throwing; during its
  pass it requests a fresh read whose refusal leaves moving state intact.
- **Pass bounds, timeouts, and diagnostics**: every scheduled pass terminates
  within 200 commands or 3 minutes (checked between steps, between whole boards
  so a board's quotes/board/reads stay together, between keys handed to the
  library, and after interleaved mailbox/channel reads), logs where it stopped,
  and resumes on the next pass. The scheduled pass yields between commands
  while a user waits, starts no sooner than 15 s after the user's last command
  (deferred at most 30 s by a stream of commands, 90 s overall, never while a
  take waits), and defers bond watching when a user is waiting. While pricing
  or confirming a trade, the popup holds upkeep (`default.holdUpkeep`, up to
  2 minutes). Syncs requested within 10 s of the last sync's completion reuse
  that sync; a quote finding unready coins schedules `syncSoon`. Every command
  taking over 10 s logs its wait time, slow syncs report `cost_by_step`, and a
  command still running after 10 minutes terminates the worker (failing queued
  commands immediately and reopening the leaf wallet on the next request).
  Live diagnostics are exposed on `status.diag` and via `leafHostDiag()` and
  `nameStockDiag()` in the offscreen document console.

### Automated care, vesting, freezes, bonds, and issuer-operated assets

- **Care and vesting**: the offscreen host runs `care` once after opening the
  leaf wallet and after a sync at most every 10 minutes (`careDue` in
  `src/leaf-schedule.js`), in either mode, with `scan` set to the kit wallet's
  next receive index + 20 (`claimScan`, passed via `ensureRunning`) and
  `careArgs` (planning a round's leaf once its refresh could run within 10
  days). All claim, planning, fee, and refusal decisions belong to the leaf
  library — never re-implement them in JavaScript. Every user- or
  site-initiated leaf command goes through the single `leaves.run` → `paying` →
  `payThrough` path (the host carries the wait so it survives service-worker
  sleep); `runAny` does not use it. After each `care` and at most every 2
  minutes, the host reads `claims` (the only source of a vesting claim's asset
  and value) and reports `vesting` (`vestingLots` in `vendor/default-arca.js`),
  cached under `ext.leaves.sum` so the overview shows vesting lines while
  opening or offline. Vesting amounts are never spendable: the composer's
  `held` and the Send form exclude them, and `refuseIfVesting`
  (`src/default-mode.js`) refuses sends or pool joins that require them.
- **Supervised asset freezes (`src/leaf-profiles.js`)**: with each
  `leafBalance`, the host reports any issuer-frozen or paused leaves and
  on-chain coins the library counts frozen, polling coins every tick while
  holding such a leaf. The popup displays the freeze under the asset's figure
  in both modes, and user mode renders frozen refusals in the shared plain
  wording. Freeze classification and landing rules belong to the library.
- **Operator bond watching**: after each `care`, in either mode, the host runs
  `watchBond`: `bond` engages the library's ratchet (once seen bonded, a bond
  is required thereafter) and `watch_bond` burns it if the operator key signs
  twice. Receive and swap gating belong to the library; user mode renders bond
  refusals with `BOND_WORDS` (`src/leaf-profiles.js`), shared with the web
  wallet and Ambra.
- **Issuer-operated assets**: shown in developer mode only — each leaf's
  `batch_profile` under Leaves and their dates, and Supply (the library's
  `supply`, re-reading every listed mint and burn on the wallet's node) for
  each asset marked `issuer` in the operator's `info`.

## Vendored modules and build artifacts

- **Web wallet modules (`vendor/`, `btc-ark/`, `leaves/`)**: everything under
  `vendor/` (`vendor/` mirrors the root of `sequentia-web-wallet`, so relative
  imports such as `vendor/vendor/lightweight-charts/` resolve identically),
  `btc-ark/` (`btc-ark/worker.js` and `btc-ark/pkg/`), and `leaves/`
  (`leaves/worker.js`, `leaves/hold.js`, and `leaves/pkg/`) is copied verbatim
  from `sequentia-web-wallet`'s `main` branch. Fix bugs in
  `sequentia-web-wallet` and re-copy rather than forking locally. Run
  `node scripts/vendor-check.mjs --sync` to pull upstream updates;
  `test/vendor-drift.test.mjs` fails while any copied file differs, so sync
  before every release. Note that `vendor/restricted-engine.js`,
  `vendor/restricted-composed.js`, and `vendor/restricted-trade.js` are
  imported by the trade engine, while the popup passes no `restricted` option
  so it trades without them.
- **Extracted UI/pair helpers**: `popup/picker.css` is extracted from the web
  wallet's `index.html`, and `src/pair.js` (`canonicalPair`, `displayPair`) is
  extracted from its `swap.js`. Every asset `<select>` in the popup uses the
  shared chooser (`attachChooser`, `ASSET_SELECTS` in `popup/popup.js`, where
  the `<select>` stays hidden as the value and its button is `<id>Chooser`);
  register any new asset menu in `ASSET_SELECTS`.
- **Leaf worker and wasm (`leaves/`)**: `leaves/worker.js` and `leaves/hold.js`
  are copied from `sequentia-web-wallet/leaves/`. The host passes
  `LEAF_PAUSE_URL` (`src/config.js`, matching the web wallet's `SEQ_PAUSE_URL`)
  to the worker as `'pause'`. `leaves/pkg/` is the `arca` repository's
  `wallet-wasm/` CI build (`leaf-wallet-pkg` artifact from a commit on
  `master`), fetched with `scripts/fetch-leaf-wallet.sh <arca commit>` along
  with `BUILT_FROM` and `SHA256SUMS` (verified by
  `test/leaf-pkg-built-from.test.mjs`). Never commit a local build;
  `scripts/build-leaf-wallet.sh` is only for testing unmerged `arca` changes.
- **SWK wasm (`pkg/`)**: size-optimized `lwk_wasm` build, committed so the
  extension loads unpacked without a Rust toolchain. See the rebuild recipe in
  [README.md](../README.md#development), and run
  `node --test test/modules-parse.test.mjs` after rebuilding to verify all
  module imports resolve against the new exports.
- **Provider protocol contract**: [doc/PROVIDER.md](PROVIDER.md) is the
  contract with websites (including SeqDEX). `src/provider-router.js` and
  `doc/PROVIDER.md` must change together.

## Endpoints

All backends live behind `https://sequentiatestnet.com` and are declared in
`src/config.js` (the only place origins may appear) alongside
`manifest.json`'s `host_permissions`. The LSP bearer token in `src/config.js`
is the shared public testnet-demo token (also public in `sequentia-web-wallet`),
not a secret.

## Known limitations

- **Receiving Lightning payments requires the device signer online**: create
  the invoice from the popup and keep it open until paid (the same constraint
  as the web wallet page, surfaced differently because the service worker is
  ephemeral).
- **No camera QR scanning**: paste or file input only. Developer mode's QR
  payloads are bare addresses (deliberately not `Address.QRCodeUri()`, which
  emits a wrong-network `liquidnetwork:` URI); default mode's QR payload is the
  payment name or receive code.
- **RBF bump and replace**: not yet ported from the web wallet. CPFP speed-up
  is supported in developer mode on waiting transactions of both chains, and
  runs automatically in default mode (`engine.autoSpeedUp`,
  `vendor/speed-up.js`).
