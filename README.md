# Ambra browser: the Sequentia browser extension wallet

A non-custodial Chromium (Manifest V3) extension wallet for the Sequentia
network and Bitcoin testnet4, built on [SWK](https://github.com/ConcatenaLabs/SWK)
(the Sequentia Wallet Kit).

Like every Sequentia wallet it is **dual-chain**: one BIP39 seed drives a full
Bitcoin testnet4 wallet and the Sequentia wallet side by side, and both chains
share the **same `tb1…` address** (Sequentia is transparent by default;
confidential `tsqb1…` addresses are an explicit opt-in).

## Features

- **Balances**: BTC (parent chain, always shown) plus every held Sequentia
  asset and OpenAMP restricted asset, one uniform row each, with a portfolio
  headline in a user-chosen reference currency. No asset is privileged; the
  Sequence token (tSEQ) is one row among equals. Each asset's figure counts
  everything of it the wallet holds, in both modes: on-chain, leaves, Lightning
  (the wallet's share of its own channels, reserve included), for BTC what it
  holds on the Bitcoin ark and, for tSEQ,
  what is staked (each stake of the wallet's key under either lock, each
  unbonding output not yet withdrawn, and the delegation record); the headline
  is the sum of every figure. User mode shows that one figure per asset, and
  nothing under it about what is still on its way (developer mode says
  "<amount> <TICKER> arriving" there), and a tap on
  a row opens what is staked of it and "Hide asset from list". What the wallet holds
  that cannot move before a date (a vesting allocation, such as tokens bought in a
  sale that vests) is part of the figure, with "<amount> <TICKER> vests on <date>"
  under it for each date, in both modes; nothing that spends counts it, and Send,
  Trade and joining a pool refuse an amount that needs it, saying from when it can
  be used. From that date the wallet takes it by itself. Developer mode names
  every rail under the row, with the controls that move an asset to and from
  Lightning. A hidden asset leaves the list for a folded "Hidden assets (N)" at its
  foot (with Unhide), still counts in the total, and is left out of the trade
  pickers' first rows, which still find it by search; hiding is kept for each wallet.
- **Default mode on the operator's tree and the Bitcoin ark**: user mode follows
  the default-mode contract of Concatena's wallets (the web wallet's
  `docs/DEFAULT_MODE.md`; its words and route rules are the web wallet's own
  modules, in `vendor/`). A wallet in user mode joins the operator pinned in
  `src/config.js` (`ARCA`) by itself, only while its server shows the pinned key,
  and tries again every two minutes when it cannot. Its coins are deposited, sealed,
  with the watchtowers the operator names and those other operators run for its
  users (`ARCA.watchtowers`), so any one of them takes a coin on the chain under its
  owner's key should its batch be released, or a sender take back an earlier coin,
  while the wallet is away. BTC is held on the Bitcoin ark
  (`BTC_ARK`, Bark's wallet in `btc-ark/`, opened in both modes), within the web wallet's
  band in USD (`vendor/ark-limits.js`, applied by `src/ark-band.js`): it rests at 1,500 USD,
  refilled from the wallet's address only while it holds less than a quarter of that, in one
  move back up to it; once it holds 3,000 USD everything above 1,500 moves to the wallet's own
  address in one move; and one payment of 1,500 USD or more goes to the address, never into
  the ark (a receive code for such an amount carries neither the ark's address nor an
  invoice, and a payment of it here pays the code's address). An address is paid from the
  wallet's own BTC there first, out of the ark only when that does not cover it. Within the
  band, every limit of that ark is its server's own, read from its `info`: a board carries at
  most the server's largest coin and none is made below its least board or before the server
  has answered; a move
  from the wallet's own Lightning channel is held to the largest coin too; renewals are
  made in groups that fit in it, and a coin larger than the server takes now is
  offboarded to the wallet's own address and boarded again from there. Before it schedules
  the server's renewals it asks the library's Bitcoin ark watchtower plan, so a coin a
  tower holds is never also renewed; it deposits coins with `BTC_ARK.towers` only when
  `tower_deposits` is true. When the ark's
  server refuses the wallet or stops answering and a coin worth its exit is within a
  day of expiry, the wallet takes it to the chain alone (the web wallet's
  `btc-ark.js` rule, `exit_auto`): the fees come from the wallet's own Bitcoin
  address, the coin is claimed to it, and BTC's row says what happened and what it
  cost. Developer mode adds **Exit…** under BTC, which prices each coin and refuses
  one not worth its exit. When the operator of the Sequentia tree stops answering,
  the coins there are still the wallet's: Balance says so in plain words, in either
  mode, and offers **Take my coins home**, which sends every coin to the wallet's own
  address from what the wallet holds and the chain alone, each coin's fees quoted by
  the library and shown first (the web wallet's `default-arca.js` `homeQuote` and
  `homeTake`, and its docs/DEFAULT_MODE.md words). Receive is one card
  of three things: the QR code, one line ("Scan or share to get paid in BTC or any asset.") and
  **Copy**, with a payment coming in said under the line ("Payment arriving…", then "Received
  <amount> <TICKER>.", read from the figures Balance shows by `vendor/receive-watch.js`: only value
  the wallet did not hold counts, so a move of its own or a trade says nothing). Every wallet holds
  a payment name, made with nothing asked (the name its key holds at the name service, else its word
  name; never again by itself once the person removed it), and the QR code holds only
  `name@sequentiatestnet.com`, about 30 characters, shown once the service has said this wallet's
  key holds it. While the name service does not answer, the QR code is the full receive code,
  `BITCOIN:<TB1>?ark=<ARK ADDRESS>&sequentia=<SQR1…>` (the web wallet's `pay-code.js`, kept in
  `vendor/`), and the name takes its place when the service answers, with no reload. Everything else
  is under **More options** (**Fewer options** while open): where the name is changed (Settings),
  an amount and a menu of what it is in (in BTC the full code adds `amount=` and an ark
  invoice as `lightning=`, in an asset the operator receives over Lightning that asset's
  invoice from the operator's node (`lightning_receive`), each only up to the most the
  operator takes in one Lightning payment: the `max_payment` its `info` publishes, 1,500
  USD when it publishes none), **New code**, **Show full code** (with a name: the full code in the
  QR code and written out, which carries the name's LNURL-pay as `lightning=`; **Show name** goes
  back), the **Confidential** switch and **Receive a restricted asset**. **New code** moves to an
  address not shown before, within the twenty past the last one paid that a restore reads
  (`vendor/receive-index.js`). **Confidential** makes the code the wallet's confidential address
  alone, saying what stays public. Leaving Receive closes More options and turns Show full code,
  Confidential and Receive a restricted asset off. The payment name, `name@sequentiatestnet.com`
  held by a key of the phrase (`vendor/lnaddr.js`, the web wallet's), is changed or removed in
  **Settings** (**Copy**, **Change name**, **Use a word name instead** for a name of the wallet's
  own choosing, **Remove name**; a word name is two words from a list, shown with a capital for
  each, `AmberFalcon@…`, derived from the name's key so a restore gets it back, lower case in the QR
  code, Copy and every lookup, `vendor/word-name.js`); developer mode keeps it under the address. The offscreen document keeps the name's link with the name service while the
  wallet is unlocked: a Lightning wallet paying it gets an invoice of the wallet's ark for
  the amount it chose, and a Sequentia wallet, open or closed, one of the signed receive
  codes the link leaves with the service and tops up while the wallet is unlocked
  (`vendor/name-stock.js`: each at an address of its own within what a restore reads). The testnet faucet pays the
  code, and the wallet reads its mailbox for the coin at once (the offscreen host's
  `takeIn`, every 2 s for up to 45 s), so the popup says Received within seconds. The wallet keeps its money in coins: it opens no channel leaf by
  itself, its receive codes name none, and it closes any it holds into a coin at the next round, since a trade or a payment
  in the tree cannot spend a channel's side (developer mode opens one in each asset the
  operator makes them of, with `care` and `channels`). A payment whose coins need a round
  first (a channel to close, coins not yet settled) waits for that round and goes, rather
  than being declined, and says meanwhile "Goes through within about N minutes". Coins that arrive at the address
  are moved into the tree (assets) or onto the ark (BTC) by themselves, and so is
  what the wallet's own Lightning channels hold (a wallet made before default mode
  held its coins this way, `src/ln-to-ark.js` over the web wallet's
  `lightning-to-ark.js`): the BTC channel pays an invoice of the wallet's ark, each
  asset channel a Lightning receive of its leaf wallet, within the Lightning signer's
  daily limit and the operator's published limit on one payment, while the figure stays whole and reads "Moving <amount> <TICKER> so it
  can be sent in seconds."; an emptied channel is then closed to the wallet's
  address when that is cheap and safe. Send takes a
  receive code, a payment name, an address or an invoice: a name is paid as what it stands
  for (one of this domain at a receive code its wallet signed, checked against the name's key
  and the key this wallet paid the name at before; another service's in BTC at the invoice it
  makes for the amount), a code is paid in the tree in seconds,
  an address from the chain or else out of the tree, an invoice over Lightning, BTC
  from the ark first. A confidential address (`tsqb1…`) is paid on the chain so that its amount
  is hidden: beside the payment, a blinded output to the wallet's own confidential address takes
  the rest of what the inputs hold (`vendor/confidential-pay.js`, the web wallet's). When the
  chain holds too little, a round amount (all of the asset in the tree, or the next power of ten
  above the need, whichever is smaller) moves to the wallet's own address first while Send says
  "Moving <amount> <TICKER> out of the Ark so it can be sent confidentially…", and the review
  opens once it is there (a closed popup loses nothing: the move goes on, and Review waits for
  it). The review says what can still be seen. Trade is the web wallet's composer: the pair's market (last
  price, a 1D/1W/1M chart, the best bid and ask, recent trades) above You pay and
  You receive, each a searchable asset chooser with your assets first, and an amount
  on either side that shows the other. A trade goes on whether the popup is open or not:
  closed, the offscreen document follows it (a maker's invoice renewed, a handover,
  Settled or Returned) for as long as the wallet that started it is open and unlocked.
  A restricted asset the policy server co-signs trades there too, against the account's holding at
  its enclave (`vendor/restricted-engine.js`, `vendor/restricted-trade.js`, the web wallet's): the
  service worker checks the trade, holds the enclave to the contract the asset's issuance commits
  to, and signs; the popup sends it the maker's signed offer and never holds a key.
  Every asset menu (Send's asset, the fee asset,
  Lightning's, restricted assets', the reward conversion's) is the same chooser. While the wallet has not joined yet,
  Receive shows the address, and the code takes its place on the open screen once
  it can. Settings → Remove wallet closes the wallet's leaf and ark wallets
  before it removes the vault, so a wallet made next shows none of their coins.
- **Send / receive**: on-chain sends on both chains with any-asset fees
  (fee rates in the fee asset's own units per vByte), OpenAMP transfers with
  local sighash verification (never blind-signs), QR receive with the bare
  address as payload. **Max** fills the amount with everything that can be sent
  from the chain after the fee: of tSEQ, its fee paid in tSEQ, to an address in the
  clear, it spends every tSEQ coin in a block and the change of the wallet's own
  sends (a transaction every input of which is the wallet's, down to a block),
  and sends all of it, less the fee, with no change; a payment not in a block yet
  with anyone else's input is left out: its sender can still replace it. When such a drain spends a confidential coin
  whose blinding does not cancel, the kit adds one output of no value beside the
  payment (a bare OP_RETURN whose value is confidential and commits to zero); the
  wallet accepts exactly that one, never counts it as a payment and never shows it
  (`src/drain-shape.js`). Of an asset other than the fee's, Max is its
  balance. A payment the wallet sends counts at once, before a scan shows it; one
  the explorer has not had at two reads a minute apart is no longer counted, and its
  coins read as the explorer shows them again from the next scan that brings anything
  new, except a pool step that a staking note still names, which a node may still mine. A node that still holds such a
  payment refuses a later send of the same coins as a conflict, unless that send
  pays enough more to replace it. Send's figure for an asset counts on the chain what Max counts, so the
  two cannot differ; someone else's payment not in a block yet is said under it
  as arriving. Default mode offers Max for an asset the wallet holds on the chain, to an
  address in the clear or to a receive code that carries one.
- **Transaction history** — Sequentia, Bitcoin, and restricted-asset transfers. A
  transaction that waits for a block is sped up by a child that pays for both (child pays for
  parent): by itself in default mode once it has waited two blocks, and with a **Speed up**
  button in developer mode. A step with a staking pool (a join's or a move's transaction,
  and the payment a waiting join spends) is never sped up, and its row says so: it goes
  through, or the network drops it. A waiting leave can be sped up like any payment. A coin received out of round is refreshed at the next round by
  itself in default mode, wherever the operator can fund it; it still pays meanwhile.
  A Sequentia transaction the wallet sends counts at once, before a scan shows it: the coins
  it spent leave the balance and its change joins it. A send replaced by another transaction
  spending the same coins (another device with the same phrase) stops counting at the scan that
  shows the replacement, and History says it was replaced. One the explorer has not had at two
  reads a minute apart is said in History as dropped by the network, and its coins count again
  from the next scan that brings anything new.
- **Lightning** — send and receive BTC and fee-priced Sequentia assets over
  the hosted SeqLN rail (Tier-2: keyless hosted nodes, this device co-signs
  everything; the LSP can route but never move funds), plus non-custodial
  move-to-Lightning / move-to-chain channel management.
- **Website connections**: injects `window.sequentia` so sites (the SeqDEX
  site at https://sequentiatestnet.com/dex/ among them) can connect, read
  balances, request signatures, and trade: a market or limit order the wallet
  settles its own way (`placeOrder`, with the site's resting orders and trades in
  `getOrders` and a resting order taken back by `cancelOrder`), or an order of one
  room taken by hand (`dexFillOnchain`, `dexSwapLn`, `dexMarketOrder`, `dexPlaceLimit`), behind
  per-origin permissions and per-request approval windows. A site can also work
  against the wallet's own OpenAMP account (`openampGetIdentity`,
  `openampSignTagged`, `openampSignSpend`, `openampSignSupervision`), so an
  issuance or transfer-agent platform uses the account the user already holds
  restricted assets in rather than a second identity generated in a browser tab.
  A site can ask for a spend of a contract (`signContractSpend`), with the
  wallet's own coins and a foreign coin beside the contract's (a Pignus take,
  repayment or top-up, which the wallet funds), a capped sale's purchase signed
  with the wallet's contract key as the buyer's, or an escrow's release of many
  coins signed with it as the issuer's (`getContractKey` names the key, and
  `signContractStatement` proves it to a platform): the kit's contract engine
  builds and checks it, the approval window shows the template, the path, the
  parameters, every input and the wallet's balance change, and the wallet
  signs only what it showed.
  In user mode a site's orders (`placeOrder`) are settled as the Trade tab
  settles a trade, from the wallet's leaves, and `getBalances` counts the leaves.
  Protocol spec: [doc/PROVIDER.md](doc/PROVIDER.md); how a wallet that is not
  injected into the page (the web wallet in another tab, a wallet on a phone)
  serves the same protocol: [doc/PAIRING.md](doc/PAIRING.md).
- **Report a problem**: at the top of Settings: what happened, an optional
  Emissio account code to be credited, and the address only when ticked. The
  report carries the extension's version, the mode and the recent errors of the
  popup and the service worker (scrubbed of addresses, keys and invoices),
  shows exactly what will be sent, and goes to Emissio's intake. The service
  worker refuses a description that carries words of the phrase. The module and
  its words are the web wallet's (`vendor/problem-report.js`).
- **Mode, and leaves**: one setting (Settings → Mode), kept for each wallet.
  User mode: one figure per asset, and the wallet chooses how value moves.
  Developer mode: every rail by name, side by side (on-chain, leaves and
  Lightning), each with its balance and its manual controls, and the developer
  tools. Sites read it (`getWalletMode`, the `modeChanged` event) and follow it.
  In developer mode the wallet can join an operator (joining restores what the
  operator holds of this phrase's leaves, wherever they were made) and hold Sequentia assets as
  leaves of the operator's tree, paid and received off the chain: a site reads
  the leaf balances (`getLeafBalances`) and the leaf wallet's address
  (`getLeafAddress`), asks for a receive request (`requestLeafReceive`), a
  payment to one (`sendLeaves`), a board (`boardLeaves`) or an exit
  (`exitLeaf`), each behind the approval window, the board's and the exit's fees
  shown before anything is signed, and hears `leafArrived` and `leafSyncDue`.
  A site's on-chain room fills an on-chain order from leaves through the
  operator's round (`takeOrder`) and places an order on the chain from leaves
  (`placeOrderFromLeaves`); the wallet hands a take's forfeits over and lists an
  order on the relay by itself, with no window open, and reports where each
  stands (`getLeafTakes`, `getLeafOrders`, `leafTake`). Two wallets that hold
  leaves swap two assets in one reassignment in the tree: one offers
  (`leafSwapOffer`), the other accepts (`leafSwapAccept`) and the first completes
  (`leafSwapComplete`), each window showing what is given, got and paid before
  anything is signed (`getLeafSwaps`, `leafSwapCancel`). An order rests as a leaf
  in the operator's tree (`restOrder`): the wallet hands its forfeits over, lists it on
  the relay once the operator holds it, and may then close while takers fill it in the
  tree (`fillRestingOrder`, or the default view's `placeOrder`, which takes such an
  order in developer mode when it holds the best price); its maker cancels it
  (`cancelRestingOrder`) and reads it back with its credits (`getRestingOrders`). The leaf wallet runs in the offscreen document and syncs on its own schedule
  while the browser runs and the wallet is unlocked, in either mode once an
  operator is joined; leaves count in each asset's figure and in the headline in
  both modes. BTC is never a leaf: it stays on its own chain and on Lightning.
- **Supervised assets**: an asset whose issuer can freeze holdings by a rule of
  the chain is held, received and paid like any other and counted in its one
  figure. The leaf wallet holds it only as leaves whose way out of the tree pays
  the wallet's own landing key (the phrase's first on-chain key), which the
  library makes and checks by itself. When the issuer freezes that key or pauses
  the asset, the frozen part shows under the asset's figure in either mode, as one
  sentence ("… is frozen by its issuer: it can't be sent until the issuer lifts
  the freeze"), never hidden; a send of it is refused, in user mode in plain
  words ("This asset is frozen by its issuer for this wallet: nothing was sent.").
  Developer mode shows each leaf's landing and whether it is frozen, with the
  library's note; such a leaf leaves the tree only into the landing key, where the
  coin stays frozen on the chain until the issuer lifts the freeze. The operator
  serves no take, resting order or Lightning payment in such an asset, so a market
  of one is never filled from the operator's tree.
- **A payment the operator declines**: the operator's signer refuses what it
  asks, and would refuse it again however often it were asked (the server's code
  `declined`): the payment is refused for good. The library puts the coins back at
  once and sends nothing again; user mode reads "This payment was declined; nothing
  was sent.", or, when the operator declines because the wallet needs updating,
  "This wallet is out of date for this: update it, then try again. Nothing was
  taken.", and developer mode shows the operator's own words, which name the
  code. An operator that cannot be reached is no refusal: the payment stands, and
  the next sync sends it again.
- **Issuer-operated assets**: the operator may serve an asset issuer-operated:
  the issuer mints each round's float through the asset's mint limiter, and every
  batch's sweep can only burn. The library checks each new leaf against that
  profile by itself. Developer mode shows each leaf's batch profile under Leaves
  and their dates (`issuer-operated` or `open`) and, for each asset the operator
  serves issuer-operated, **Supply**: the operator's report of what it minted,
  burned and holds under burn-only sweeps, each mint and burn read again from the
  wallet's own node. It checks the transactions the report lists; it does not
  prove the list complete. User mode shows none of it.
- **The operator's bond**: the operator posts an equivocation bond: two
  different messages its key signs under one coin's salt prove it signed twice,
  and burn the bond whole. At the pace of the wallet's own upkeep (below), in
  either mode, the leaf wallet reads the bond (once it has seen it bonded, it
  requires it from then on) and runs the library's `watch_bond`, which checks the
  wallet's own evidence against the chain and the mempool and sends the slash
  itself should the operator key have signed twice. The library's gate does the
  rest: a receive or a swap is refused while the bond is missing or in notice, or
  when what the wallet would hold out of round is worth more than it. Nothing is
  said while the bond stands; such a refusal reads, wherever user mode shows one,
  "Not accepted: the security deposit that backs these instant payments is missing
  or being withdrawn, so this wallet takes no payment that rests on it. Nothing was
  signed." Developer mode shows the bond (its asset and value, state, coin, when it
  can be withdrawn, whether this wallet requires it, whether it covers what the
  wallet holds out of round) and the last watch, with **Watch now**.
- **What the wallet does by itself**: once an operator is joined, in either
  mode and with no prompt: after a sync, at most every ten minutes and once when
  the leaf wallet opens, it takes up every claim of a distribution named for one
  of its addresses (the asset then counts in its figure), signs a refresh plan
  for a leaf of a round once its refresh could run within ten days, so that a
  wallet closed across that leaf's expiry keeps it while the leaf is free to
  trade and pay until then (one closed earlier and kept away past the expiry has
  it repaid by the operator, less the late-refresh fee), cancels the plan of a leaf that moved, and sends
  a leaf no round made into a round's refresh once that refresh could run within
  ten days, so it can be planned later. A plan's fee comes out of the leaf in the
  leaf's own asset; a leaf the operator will not plan is refreshed while the
  wallet is open instead. A planned leaf is paid out of round by no wallet, so a
  payment, take, swap, order or fill that the unplanned leaves cannot cover is
  made through the next round, by itself: the wallet gives the planned leaves it
  needs up in that round for leaves no plan names (which `care` leaves unplanned
  for a day, so they can be paid), waits until the round is final, and asks again. The person waits one round and sees nothing else.
  Developer mode shows the last run, the plans with Cancel and Release (the
  plan's leaf given up in the next round), each planned leaf marked under
  Leaves and their dates, and "Paying through the next round" while a payment
  waits. Each leaf there has an **Exit drill**: what its run broadcasts and each
  fee, quoted first, then broadcast on those fees only, with or without the
  operator.
- **Stakes** — the Stake tab lists every stake of the wallet's staking key,
  whichever wallet bonded it (the web wallet and Ambra bond with the network's
  minimum time lock, 2,532 units of 512 seconds, about 15 days; older stakes
  have a lock of 43,200 blocks, about 30 days), found on the chain from the
  phrase alone, each with how long its lock really lasts. Once a stake's lock
  has passed, **Take back** stops it counting as stake at once, its fee out of
  the stake and never above 1% of it; once the chain is anchored 2,016 Bitcoin
  blocks past that, **Return to wallet** puts it back in the balance. The steps
  have Ambra's and the web wallet's names (`vendor/stake-words.js`).
- **Staking pool delegation** — the Stake tab lends an existing stake's weight
  to a pool (**Join**), moves it to another pool (**Move**), and takes it back
  (**Leave**). The staked coins never move.
  The pool list is in the same order the idle-stake question suggests pools in:
  pools that stay under a third of all stake with this wallet's stake in them
  first, those producing their share first, the smallest first; a pool that
  would hold a third or more is listed last and says so, as does a join's or a
  move's review. Joining keeps a small amount with the pool (0.001 of the
  Sequence token, or more where the fee rate needs it: always enough to pay for
  the next step), which leaving returns less its fee, never leaving less than
  1,000 atoms or the network's dust at today's rate; a move that would leave too
  little is refused with the way forward (leave, then join). The network
  accepts a pool membership only from a coin of the wallet's staking key, so
  joining is two transactions mined together: a payment from the wallet to its
  staking key, then the membership created from that coin, beside a statement
  signed by the staking key over this chain, the membership and an expiry
  height 144 blocks past the tip. The wallet signs one only once its explorer's
  first block is the chain its network signs for.
- **Every staking step runs as its review showed it, or asks again.** Nothing is
  planned before the wallet has read today's network fees in this session
  (until then the Stake tab says so, with Try again). A review is planned
  without signing: the coin it uses, what it keeps with the pool, and its fee
  at tSEQ's rate on the node (a leave's, a take-back's and a return's "at
  most"). Confirm reads the fees again, then signs the step and sends it only
  if it uses the same coin, keeps the same amount and pays no more than shown;
  otherwise nothing is sent and the review opens again with today's figures. A
  review is confirmed only as its card showed it, for the wallet open now, and
  none survives ten minutes or a lock. A refusal by the network is said in
  plain words, with where the coins are.
- **Nothing is kept to finish later, and one rule keeps a stale step out.** A
  join signs its payment (when one is needed) and its membership before sending
  either, and sends both in that Confirm; nothing is stored to be signed or sent
  afterwards, and the wallet sends nothing by itself. Before anything is sent, the
  wallet writes a note of the step, read from the signed bytes: the record, the
  coin it spends and, for a join that pays, the payment and every coin it spends.
  If the note cannot be written, or the bytes are not what the step was built as,
  nothing is sent. A note is kept until a block ends it (its record mined, or its
  coins spent by another transaction in a block), and read again at every
  reading, so a replaced block makes it live again; notes whose transactions spend
  one coin are one family. While a join's family is live, a join is made again
  only from the family's own coins, so at most one record of it can ever be in a
  block: the chain allows one membership per staking key, and the stale record of
  an earlier attempt can never come back after a leave. A join made again to the
  same pool before the next block is the earlier one byte for byte: it is that
  step, sent again; so is a move or a leave made again then. The family's coins
  are read as the explorer shows them for that build and its signing alone.

  Where the wallet stands is read from the chain, the mempool and the notes each
  time, and the pool card shows the first row that fits, each in the same words in
  every Sequentia wallet: could not read (Reload); moving or leaving, waiting for a
  block; a move or leave the network has not shown (Move again or Leave again, and
  the other step); in a pool (Move, Leave); joining, waiting for a block; a join
  not included in time, its payment in a block, its payment waiting, or not shown
  at all (Join again, Choose another pool, and **Send all my tSEQ to myself**); not
  in a pool (Join). A send the network refuses adds one sentence with its reason
  until the next block; one refused because the network holds an earlier step of
  this wallet that uses the same coins says so, and the card shows where the
  wallet stands once that step reaches a block. **Send all my tSEQ to myself**
  opens the ordinary Send review of a payment of all the wallet's tSEQ to its own
  address in the clear: once it is in a block the family's coins are spent, and
  the card says once that the join did not go through. The same button is offered
  under the sentence that says a join's tSEQ is held in confidential coins. A
  payment of this wallet's own (every input its own, down to a block) to its
  staking address that no note names is taken for a step of another device of the
  same phrase; a stranger's payment there never is. While the state cannot be read
  nothing about pools is offered, and the balance counts the membership as last
  read, for ten minutes at most, saying when it was read. Notes written by earlier
  versions are migrated at the first reading that can read the coin they name, or
  dropped when no one holds the payment they name. Removing a wallet removes its
  notes.
- **Coins at the staking address are the wallet's.** The wallet is built with
  its staking key, so a coin at its staking address (a join that did not
  finish, a pool's payout, anyone's payment) is in the balance and spent like
  any coin. A join spends one there when it is confirmed and holds a full join
  and its fee (at most twice that), without paying first. Otherwise it pays
  from confirmed tSEQ held in the clear only (never another asset, a
  confidential coin or an unconfirmed one), the fewest coins that cover it,
  so its change comes back in the clear; when those do not cover it, the
  review says whether the tSEQ is not in a block yet, held in confidential
  coins, or short (and by how much), and what to do. Which coin it uses is not shown,
  only the pool, what is kept with it and the fees. A build whose wallet cannot
  hold those coins does not offer staking pools at all.
- **An idle stake** — a stake of the wallet's key makes blocks only through a
  pool: this wallet makes none, and the web wallet and Ambra bond with no
  committee key. When a stake counts and no pool has it, the popup asks once per
  stake, in the web wallet's words (`vendor/idle-stake.js`), whether to join a
  pool with it or take it back (one stake, named when there are several: its
  review at once where the lock has passed, else a reminder). A pool is
  suggested only when it is declared, eligible and producing, its payout policy
  in force pays its members (split or lottery) and keeps less than all of it,
  no change to it is announced, and it would stay under a third of all stake
  with this wallet's stake in it; up to three, those producing their share
  first, then the smallest. The question asks only on a complete reading;
  Join, Take back and Not now stay in view below the scrolling pools; each
  answer's review, progress and errors are shown in the question itself, and
  the answer is kept only once it is carried out, so a cancelled or failed one
  asks again. "Not now" is an answer too. The wallet signs no step of taking a
  stake back by itself: once the lock of a stake set to be taken back has
  passed, and again once it can return to the wallet, the popup shows a notice
  when it is opened, at most once per opening, and only its button builds that
  step and opens its review. Its line offers "Take back now" and "Keep staked",
  and the reminder is dropped once the stake is in a pool again.

Not included in the popup (use the [web wallet](https://sequentiatestnet.com/wallet)
or the desktop node wallet): creating a stake, running a pool, asset
issuance, and a DEX trading UI.

## Security model

- The mnemonic and the leaf wallet's node RPC password are stored
  AES-256-GCM-encrypted under the user's password (PBKDF2-SHA256, 310k
  iterations) in `chrome.storage.local`; while unlocked the plaintext values
  and derived key live only in `chrome.storage.session` (memory-backed,
  extension-only, cleared when the browser exits or the wallet locks).
  Auto-lock defaults to 30 minutes.
- Sites never see the seed and cannot sign anything themselves; every
  signature request opens an approval window showing the decoded effect.
- OpenAMP transfers recompute every sighash locally from explorer-resolved
  prevouts and abort on any mismatch. This holds for spends a website asks the
  wallet to co-sign too: the site supplies the transaction, never a digest, and
  the wallet signs only what it recomputed and displayed.
- A website may only ever have a statement signed under a domain-separation
  tag, and never one naming a digest a consensus rule computes. The enclave key
  is half of a 2-of-2, and a digest signer over it would be a signing oracle
  that drains the account.

## Install (developer load)

1. Open `chrome://extensions`, enable **Developer mode**.
2. **Load unpacked** → select this repository's root directory.

The wasm artifacts (`pkg/`, `leaves/pkg/`, `btc-ark/pkg/`, `vendor/lightning/pkg/`)
are committed, so no build step is needed to load the extension.

A package for the Chrome Web Store is a zip of the repository's tracked files
without the tests and tooling:

```sh
git archive --format=zip -o ambra-extension.zip HEAD -- manifest.json background.js \
  offscreen.html offscreen-boot.js offscreen.js offscreen-leaves.js offscreen-ark.js offscreen-trades.js \
  approval content icons leaves btc-ark pkg popup src vendor LICENSE NOTICE
```

## Development

See [doc/ARCHITECTURE.md](doc/ARCHITECTURE.md) for design principles, runtime
and concurrency invariants, vendoring rules, endpoint conventions, and known
limitations.

- Plain ES modules, no bundler, no framework (same constraint as the web
  wallet). The background service worker owns wallet state and routing; the
  popup and approval pages are thin RPC clients; long Lightning and DEX jobs
  run in a persistent offscreen document so a service-worker death cannot
  lose their outcome. On every version bump, keep `OFFSCREEN_BUILD` on the
  first line of `offscreen.js` equal to `manifest.json`'s `version`
  (`test/offscreen-stamp.test.mjs`).
- Tests: `node --test 'test/*.test.mjs'` (CI runs them on every pull request and on
  `master`: `.github/workflows/tests.yml`). This includes
  `test/modules-parse.test.mjs`, which parses every module and links the import
  graph from each entry point so missing exports (for instance after rebuilding
  `pkg/`) fail immediately instead of breaking the service worker.
- A site's `signPset` across hash types on a private chain (signed as shown or
  refused before any approval, and a resting order completed by a second
  party): `SEQUENTIAD=/path/to/sequentiad PORT_BASE=… [CHROME=/path/to/chrome]
  node test/regtest/signpset-scope.mjs [evidence-dir]`. The same from a real
  page in headless Chromium with approvals read and clicked in the extension's
  approval window: `CHROME=/path/to/chrome SEQUENTIAD=/path/to/sequentiad
  SEQOBD=/path/to/seqobd node test/regtest/signpset-browser.mjs <evidence-dir>
  <work-dir>`.
- Staking against a private chain: `SEQUENTIAD=/path/to/sequentiad node
  test/regtest/stake-records.mjs block-one` (and `fork`) starts a regtest
  node, serves it through a small esplora stand-in (`test/regtest/esplora-shim.mjs`),
  and drives join, move and leave through the service worker's own message
  handlers, checking every transaction into a block and its size as the wallet
  measures it against the node's. It reads from the binary whether the node
  requires the staking key's statement (`-posstakeauthheight`, from
  `STAKE_AUTH_HEIGHT`, default 1). With `RELEASED_PKG` (a `pkg/` built before
  records carried a statement) it also checks that a join and a move without
  one are refused by the mempool and in a block wherever the rule binds
  (`test/regtest/block-verdict.mjs` judges a block with them added). It covers a
  join whose record was refused, a join past its statement's expiry, a coin a
  forgotten join left at the staking key, and the relay floor rate. It runs the
  staking rule's cases: answers lost and Join again, the earlier record forced
  into a block after a leave and refused; a join again that adds a coin; three
  joins again in a row; a payout and a stranger's payment at the staking address;
  a join past its last block and the tip taken back under it
  (`invalidateblock`); the way out in a block, that block replaced, and the way
  out refused while an earlier step is held; a join again while the earlier one
  is held; a second device; a note that cannot be written or does not match its
  bytes; a move and a leave made again. The esplora stand-in answers a refusal as
  this network's explorer does (the node's last line, no code), can hide a
  transaction the node holds, and follows a replaced block as esplora does.
  `SEQUENTIAD=/path/to/sequentiad node test/regtest/stake-unbond.mjs` bonds a
  stake under each lock, lists both, sees an early unbond refused by the wallet
  and by the node, moves the chain's clock and height past both locks, unbonds
  and withdraws both through their reviews, and checks each transaction into a
  block. `CHROME=… SEQUENTIAD=… node test/regtest/idle-drive.mjs <evidence-dir>
  <work-dir>` drives the idle-stake question in the popup, in headless Chromium,
  each answer to its end. `SEQUENTIAD=/path/to/sequentiad node
  test/regtest/send-max.mjs` fills Send's Max and sends it under the node's default
  relay policy: one coin, several, a confidential one among them, right after the
  wallet's own send, a coin in a block beside its own change, someone else's
  payment not in a block yet, a coin from a transaction with one input of someone
  else's, and an asset that is not the fee's. `PORT_MIN` and
  `PORT_MAX` bound every port these use (`test/regtest/ports.mjs`).
- A contract spend against a private chain: `SEQUENTIAD=/path/to/sequentiad
  SWK_TEMPLATES=/path/to/SWK/lwk_contracts/templates CHROME=/path/to/chrome node
  test/regtest/contract-spend.mjs` asks for a faucet drip through the provider
  router, reads and decides the approval through the worker's own messages,
  renders the approval page, confirms the drip, and checks each refusal.
- A Pignus version 2 loan against a private chain: `SEQUENTIAD=/path/to/sequentiad
  PIGNUS_WEB=/path/to/pignus/web CHROME=/path/to/chrome node
  test/regtest/pignus-v2.mjs` runs the Pignus page in a headless Chromium with
  its `window.sequentia` bridged to the provider router, takes an offer, tops
  up and repays from the page, renders and clicks each approval page, confirms
  each spend, and checks the refusals. Its chain is anchored to a regtest
  parent run by the same binary, since the kit reads anchored headers.
- A Pignus loan of three oracles with a threshold of two, the same way:
  `SEQUENTIAD=… PIGNUS_WEB=… CHROME=… node test/regtest/pignus-threshold.mjs`
  takes a 2-of-3 offer from the page, then asks through the page's provider
  for the liquidation under a record two oracles signed, both signers' beacon
  coins spent and recreated; it checks that one signature is refused before
  any approval opens. It needs `python3` for the oracles' keys and signatures
  (Pignus's vendored `sequentia_oracle` module).
- A capped sale bought from Levo's sale page: `SEQUENTIAD=/path/to/sequentiad
  LEVO=/path/to/levo CHROME=/path/to/chrome node test/regtest/levo-capped.mjs`
  runs the real levod and its built page (`web/dist`) on such a chain, lists a
  capped sale with `bin/levo` with this wallet's contract key on its list, buys
  from the page through the router and the approval page, confirms each
  purchase, and checks that a purchase past the cap is refused before any
  approval opens.
- A SeqPal issuer's escrow opened and released from SeqPal's issuance page:
  `test/regtest/seqpal-issuer.mjs open|release`, run by SeqPal's own regtest
  drive (`scripts/regtest-escrow.sh` with `ISSUER_PAGE` set to it), which holds
  the chain, seqpald and the subscribers.
- Service-worker console: `CHROME=/path/to/chrome node scripts/sw-console-check.mjs`
  loads the unpacked extension in a headless Chromium twice and fails on any
  exception or console error the worker raises. Run it after any change to a
  module or to `pkg/`.
- A site's market and limit orders (`placeOrder`, `getOrders`, `cancelOrder`) on a
  private chain anchored to a regtest parent, with a local on-chain relay
  (`seqobd` from the `seqdex` repository) watching it:
  `SEQUENTIAD=/path/to/sequentiad SEQOBD=/path/to/seqobd node
  test/regtest/market-orders.mjs [evidence-dir]` runs them through the provider
  router with the approvals decided as the approval page decides them (a resting
  order, a market order filling part of it, a limit order filling the rest, the
  maker's credits, an order taken back after its time, and the refusals);
  `CHROME=/path/to/chrome SEQUENTIAD=… SEQOBD=… SEQDEX_WEB=/path/to/seqdex-web node
  test/market/drive.mjs <evidence-dir> <work-dir>` drives the same through the SeqDEX
  site's default view in headless Chromium, two profiles, the extension copied into
  the work directory with its engine on the private chain's network, every endpoint
  served at https://sequentiatestnet.com by a stand-in box (`test/market/box.mjs`).
- A site's fill of an interactive maker's order (`dexFillOnchain`) on the same
  private chain, against a live maker: SeqDEX's wallet daemon and order-book maker
  (`oceand`, `seqob-maker`, `seqob-octl` from the `seqdex` repository) resting an
  offer and co-signing the lift over the relay's courier (`test/market/maker.mjs`):
  `SEQUENTIAD=… SEQOBD=… OCEAND=… SEQOB_MAKER=… SEQOB_OCTL=… node
  test/regtest/interactive-maker.mjs honest [evidence-dir]` settles a fill and checks
  that every output paying the wallet is at its usual address in the clear and both
  sides' balances; `blinded-coins` funds the wallet only at its blinded address and
  checks the fill is refused before any approval; `market` buys through the site's
  `placeOrder` market order, which takes the maker's offer from the book, and checks the
  trade reads "sent", then "settled" once the relay calls the fill final. `shortpay` and `blind` run it against a maker built to pay one
  atom less, or to blind the output that pays the wallet to its own key
  (`seqob-maker` built from a `seqdex` checkout with `test/market/hostile-maker.patch`
  applied; the drive sets `SEQOB_HOSTILE` to the mode), and check that the wallet
  refuses before signing and nothing moves.
- A site using the leaf methods, end to end in a headed Chromium:
  `CHROME=/path/to/chrome ARCA_OPERATOR_CONTROL=127.0.0.1:18640
  ARCA_CLI=/path/to/arca node test/leaves/drive.mjs <evidence-dir> <work-dir>`
  needs the `arca` repository's operator harness running
  (`bark-cli/tests/arca_operator_for_browsers.rs`, started fresh for each run)
  and its command-line wallet as the counterparty. The test site
  (`test/leaves/site.html`) follows the wallet's mode (its leaf features show
  only in developer mode, and follow `modeChanged`), connects, reads the leaf
  balances and address, asks for a receive request, a send, a board and an exit
  through the approval window, and hears the events; every step is a DOM assertion and a screenshot, every console line of
  the extension's contexts is logged, and an error from any of them fails the
  drive.
- Every coin home with the operator unreachable on the live testnet, through
  the web wallet's `tooling/live-proxy.mjs --cors` (`--refuse /arca` for the
  outage): `CHROME=/path/to/chrome PROXY=http://127.0.0.1:18796 node
  test/leaves/outage-drive.mjs <work> setup|receive|settle|drill|home` (see the
  script header for step order and arguments).
- What default mode shows of a vesting holding on the live network, read only:
  `CHROME=… PHRASE_FILE=… ASSET=<hex> TICKER=EURX AMOUNT=0.05 node
  test/leaves/vesting-live-check.mjs <evidence-dir> <work-dir>` imports the
  phrase, reads the asset row's "vests on <date>" line, and checks that Send of
  an amount needing what has not vested is refused with the sentence. After
  the date, `AFTER=1 TO=<receive code>` checks the line is gone, the figure
  holds the coins, and Send of `AMOUNT` to that code is sent.
- What the wallet does by itself with leaves, the same way:
  `CHROME=/path/to/chrome ARCA_OPERATOR_CONTROL=127.0.0.1:18640
  ARCA_CLI=/path/to/arca node test/leaves/care-drive.mjs <evidence-dir> <work-dir>`
  has the command-line wallet distribute an asset to three holders, the
  extension's wallet one of them by the key of its receive address, sees the
  claim taken up with no click and counted in the popup's one figure in user
  mode, moves the chain's median time until the claimed leaf (a leaf of no round)
  is within ten days of its refresh and sees it sent into a round, sees the
  round's leaf planned at once and listed in developer mode with Cancel and
  Release, releases it into the next round and cancels the next plan, and checks
  that the user-mode screens carry none of the developer words
  (`DEVELOPER_WORDS` in `src/balance-view.js`).
- What an operator's profiles ask of the wallet, the same way, headless:
  `CHROME=/path/to/chrome ARCA_OPERATOR_CONTROL=127.0.0.1:18640
  ARCA_CLI=/path/to/arca [SEQ_DRIVE_MNEMONIC_FILE=phrase.txt] [BOND_END=notice|drop]
  node test/leaves/profiles-drive.mjs <evidence-dir> <work-dir>` needs the harness
  started with `ARCA_OPERATOR_SUPERVISED` and `ARCA_OPERATOR_ISSUER` (and
  `MINT_LIMITER`), and reaches https://sequentiatestnet.com through a stand-in box
  as the total drive does. It posts a bond, boards X, a supervised asset Z and an
  issuer-operated asset I from the test site, receives Z from the command-line
  wallet, and lets the wallet's own upkeep refresh every leaf into a round. Then:
  every X leaf planned by `care` and a site's payment larger than any free leaf made
  through the next round with no further window; Z frozen at the landing key, said
  under its figure in both modes and refused when paid, its leaf exited into the
  landing key (frozen on the chain) and a user-mode send of it refused in plain
  words, then lifted and paid again; I's batch profile and supply; the bond shown,
  then in notice (or dropped) and a receive refused; and the user-mode screens free
  of the developer words. With `SEQ_DRIVE_MNEMONIC_FILE` naming an existing file
  it imports that phrase (another wallet's, on a shared harness); otherwise it
  creates a wallet and writes its phrase there.
- One phrase's whole balance, read where another wallet put it: `CHROME=…
  ARCA_OPERATOR_CONTROL=… TOTAL_PHRASE_FILE=… [WEB_TOTALS=…/totals.json] node
  test/leaves/total-drive.mjs <evidence-dir> <work-dir>` opens the phrase the web
  wallet's `tooling/total-drive.mjs` funded (on-chain coins, leaves, a Lightning
  channel, stakes under both locks), joins the same operator and restores its
  leaves, and reads the popup's one figure per asset and its headline in user mode,
  beside the web wallet's. It reads only, through a stand-in box at
  https://sequentiatestnet.com (an esplora shim over the harness's node, prices,
  fee rates, the registry, and the LSP's `/status` with one channel).
- An in-tree swap through the provider, end to end:
  `HEADLESS=1 CHROME=/path/to/chrome ARCA_OPERATOR_CONTROL=127.0.0.1:18640
  ARCA_CLI=/path/to/arca node test/leaves/swap-drive.mjs <evidence-dir> <work-dir>`,
  with the same harness and the command-line wallet as the other wallet. The test site
  accepts the command-line wallet's offer (`leafSwapAccept`), then offers one of its
  own, rejects it once (the offer is cancelled), offers it again and completes it with
  the command-line wallet's acceptance (`leafSwapComplete`); each window is checked and
  shot, both wallets' leaves are checked after each swap, and in user mode every swap
  method is refused before any window.
- The SeqDEX site's leaves room, end to end in headless Chromium:
  `CHROME=/path/to/chrome ARCA_OPERATOR_CONTROL=127.0.0.1:18640
  SEQOBD=/path/to/seqobd SEQDEX_WEB=/path/to/seqdex-web node test/leaf-room/drive.mjs
  <evidence-dir> <work-dir>` needs the `arca` repository's operator harness running
  (`bark-cli/tests/arca_operator_for_browsers.rs`, started fresh for each run) and
  SeqDEX's relay binary (`seqobd`, from the `seqdex` repository), which the drive
  starts itself, following the operator. Two browser profiles, a maker and a taker,
  reach the site, the relay, the operator and its node at https://sequentiatestnet.com
  through a stand-in box (`test/leaf-room/box.mjs`, a throwaway certificate). The
  maker places an order from leaves through the room; the taker fills part of it from
  leaves, closes the popup and restarts the browser inside the forfeit window, and the
  wallet hands its forfeits over once unlocked; the fill reaches final, an anchor
  rollback undoes it, and it is final again once mined again; a full fill of the rest
  is not offered while it is not final. Every state is a DOM assertion and a
  screenshot, and the service worker's console is read after every start.
- Orders resting in the operator's tree, end to end in headless Chromium: `CHROME=…
  ARCA_OPERATOR_CONTROL=127.0.0.1:18640 SEQOBD=/path/to/seqobd
  SEQDEX_WEB=/path/to/seqdex-web node test/resting/drive.mjs <evidence-dir>
  <work-dir>`, with the same harness, relay binary and stand-in box as the leaves room's
  drive, and three profiles. The maker rests three orders through the leaves room and
  closes its browser once the relay lists them; a taker buys part of one from the
  site's default view, where it is one more order of the market; a second taker's fill
  is shown, the first fills the order again before it is approved, and the operator's
  `order_moved` is answered by a fill where the order rests now; the default view takes
  the rest. The relay's refusals are posted to it directly (a locator the operator does
  not report, a value above what the leaf holds, a filled order, an order past its delist
  time, a cancelled order); the maker's wallet, opened again, holds every credit and
  cancels the last order; user mode refuses every method before any window.
- Default mode against the live testnet, end to end in headless Chromium:
  `CHROME=/path/to/chrome node test/default/live-drive.mjs <evidence-dir> <work-dir>`.
  Three fresh profiles: a new wallet joins by itself and shows its receive code, the
  faucet pays it, it pays a second wallet's code, trades in the composer
  (`TRADE_PAY` for `TRADE_GET` and back, `TRADE_AMOUNT`; then BTC bought for `BTC_PAY`
  of `TRADE_PAY` and half of it sold), each trade logged with the waits the wallet states
  and the time it took, a purchase paid with BTC checked to end within the wait it states,
  its phrase is restored in a third
  profile with the same figures, and the second wallet is removed and made again
  (BTC alone). One browser runs at a time. Every default-mode tab is read against the
  forbidden words, and any error in the extension's contexts fails it. Phrases stay in
  memory unless `PHRASE_DIR` names a directory outside the repository, where each is kept
  (mode 600, `PHRASE_PREFIX` naming them) so the coins a run leaves are never stranded. `FAUCET` names
  the asset asked for (the faucet pays each asset once per wallet, and once a day to
  one network);
- Receive in default mode against the live testnet, one fresh profile:
  `CHROME=/path/to/chrome node test/default/receive-drive.mjs <evidence-dir> <work-dir>`.
  New code moves the address; a payment name chosen becomes the QR code (read back, it is the
  name), its full code carries its LNURL-pay, which
  the name service answers, and its callback gives this wallet's invoice; amounts in BTC
  and in an asset carry their invoices; Confidential gives the confidential address alone
  and is off again once Receive is left; a name nobody holds is refused in Send.
  `NAME_FILE=<file>` writes the name there and waits for another wallet to pay it USDX
  (`NAME_WAIT_MS`, ten minutes by default). `BEFORE=1` only takes the receive screen. `WORD_NAME=1` takes the name with **Get a name**
  and checks it is shown with a capital for each word and read back from the QR code in lower case.
  `ONLY_A=1` runs the first wallet alone (faucet and trade).
- The Bitcoin ark's band and the Lightning receive limit on the live testnet:
  `CHROME=/path/to/chrome node test/default/band-drive.mjs <work>
  setup|refill|down|codes|state` (see the script header for step order; uses
  faucet BTC only).
- The testnet faucet, once per wallet, from the service worker's own code against a
  real faucet with a stand-in node (no chain, no coins):
  `FAUCET_DIR=/path/to/sequentia-faucet node test/regtest/faucet-once.mjs`. Every
  request names the wallet by its id (`vendor/faucet-wallet.js`, the web wallet's
  `faucet-wallet.js`: sha256 of a tag and the scriptPubKey of the wallet's first
  receive address, so one phrase is one wallet in every Sequentia wallet); the
  faucet card reads which assets the wallet has received, says so on their buttons,
  and shows a refusal in the faucet's own words.
- Sends held at once, on a private chain:
  `SEQUENTIAD=… PORT_BASE=… node test/regtest/send-held.mjs [case …]`. The Send screen,
  a plain send, Speed up, a send confirmed during a scan, a transaction broadcast as hex,
  the maker-credit sweep, a send replaced by another device and a send the explorer stops
  showing, each read before any scan has applied. Every Sequentia broadcast of the wallet's goes through `broadcastOwn` in
  `src/engine.js`, which extracts the transaction before anything is sent and then holds it:
  `confirmSend` (the Send screen), `sendToAddress`, `sweepCredit` (in both the wallet and the
  maker credits), Speed up, `broadcastRaw` (a PSET or hex: a site's transaction, a contract
  spend, a staking step) and a same-chain DEX fill (`src/dex.js`); covenant fills and refunds
  hold theirs in `vendor/covenant-fill-host.js`. The DEX fill is also read before any scan in
  `test/regtest/interactive-maker.mjs honest`.
- Icons: `node scripts/gen-icons.mjs`
- Rebuild the SWK wasm (needs the SWK checkout + clang):
  ```sh
  cd ../SWK/lwk_wasm
  CARGO_PROFILE_RELEASE_OPT_LEVEL=z ./build-web.sh pkg_ext   # build paths remapped
  cp pkg_ext/{lwk_wasm.js,lwk_wasm.d.ts,lwk_wasm_bg.wasm,package.json} ../../sequentia-extension/pkg/
  ```
- Copies of the web wallet's files (everything under `vendor/`, `btc-ark/`,
  `leaves/worker.js` and `leaves/pkg/`) are that repository's main branch, byte
  for byte. `node scripts/vendor-check.mjs` names every one that differs (exit 1)
  and `--sync` copies the web wallet's version in; `--from DIR` uses a web
  wallet checkout instead of GitHub. `test/vendor-drift.test.mjs` runs the same
  check with the other tests.
- `btc-ark/` (the worker and its wasm) is copied from the web wallet's
  `btc-ark/`, built there by `tooling/build-btc-ark.sh` from the `arca`
  repository's `bark-wasm/`; `btc-ark/pkg/BUILT_FROM` names the commit.
- Update the leaf wallet (`leaves/pkg/`, the `arca` repository's
  `wallet-wasm/`): `scripts/fetch-leaf-wallet.sh <arca master commit>` copies
  that repository's CI build exactly, with `BUILT_FROM` (the commit) and
  `SHA256SUMS`. Every release ships that build. To try an unmerged arca change
  locally, `scripts/build-leaf-wallet.sh ../arca` builds one (needs the wasm32
  target, `wasm-pack` and `protoc`; build paths remapped); never commit it.

## Repository layout

```
manifest.json          MV3 manifest (module SW, wasm-unsafe-eval CSP)
background.js          service worker: message router, lifecycle, overview
src/                   engine (SWK wasm, dual-chain), vault, assets, openamp,
                       ln, dex, staking, permissions, provider router
offscreen.html/.js     persistent offscreen document: long Lightning and DEX
offscreen-boot.js      jobs (taker swaps, wallet-as-maker), survives SW death
offscreen-leaves.js    the leaf wallet's host in that document: its worker,
                       its schedule, its events, default mode's boards
offscreen-ark.js       the Bitcoin ark wallet's host in that document
offscreen-trades.js    the popup's trades, followed in that document while the
                       popup is closed (src/trade-follow.js, src/bg-trades.js)
leaves/                the leaf wallet's worker and its wasm (committed)
btc-ark/               the Bitcoin ark wallet's worker and its wasm (committed)
content/               inpage provider (MAIN world) + relay (isolated world)
popup/                 wallet UI     approval/  site-request approval window
vendor/                modules copied from sequentia-web-wallet (btc.js,
                       seqln.js, lncredit.js, seqln-keys.js, seqob.js, covenant.js,
                       covenant-order.js, covenant-fill-host.js,
                       noble-ciphers.js, contracts.js, bolt11.js,
                       lnupgrade.js, own-txs.js, lightning/ signer SDK,
                       default-arca.js, pay-code.js, receive-watch.js, btc-ark.js, lightning-to-ark.js,
                       user-trade.js, user-trade-btc.js, user-composer.js,
                       restricted-engine.js, restricted-composed.js, restricted-trade.js,
                       restricted-host.js, oamp-enclave.js, xcourier.js,
                       asset-picker.js, market-view.js, chart.js, indicators.js,
                       vendor/lightweight-charts/ (the chart library),
                       problem-report.js, stake-records.js, idle-stake.js, stake-words.js,
                       site-orders.js,
                       tooling/lsp/ single-step book and settlement router)
pkg/                   SWK lwk_wasm build (committed)
doc/ARCHITECTURE.md    design principles, runtime invariants, vendoring, and known limitations
doc/PROVIDER.md        the website provider protocol
doc/PAIRING.md         the same protocol over a channel or a relay
```

Part of the Sequentia testnet ecosystem: https://sequentiatestnet.com
