/* tslint:disable */
/* eslint-disable */
/**
 * Unblind the outputs of a CoinJoin round transaction that belong to this wallet.
 *
 * This is the participant's ONLY way to answer the question that decides whether to sign: does this
 * transaction actually pay me what the round owed me? The coordinator built and blinded it, so its
 * word for the amounts is worth nothing; the wallet's own SLIP-77 blinding key is what settles it.
 *
 * An output is "mine" exactly when it unblinds under the blinding key this descriptor derives for
 * that scriptPubKey — which is true precisely for the addresses this wallet handed out. Outputs
 * belonging to other participants stay opaque here, as they must.
 */
export function coinjoinUnblindOutputs(tx_hex: string, descriptor: WolletDescriptor): any;
/**
 * Sign the participant's own inputs of a CoinJoin round transaction.
 *
 * `request`:
 * ```js
 * { txHex, mnemonic, inputs: [{ txid, vout, value: "1000000000", spkHex, chain, index }] }
 * ```
 * Returns the transaction hex with witnesses attached for those inputs only. Inputs are matched by
 * outpoint, so the coordinator's shuffling of the round cannot make the wallet sign a coin it did
 * not mean to.
 */
export function coinjoinSignInputs(request: any, network: Network): string;
/**
 * Generate a fresh 32-byte swap secret `s` and its `H = sha256(s)`.
 *
 * Returns `{ secret_hex, hash_hex }`. The taker hands `hash_hex` (H) to the daemon
 * (BTC-leg lock + `ProposeXchainSwap`) and keeps `secret_hex` (s) to claim the Sequentia
 * leg. Mirrors the Go taker's `rand.Read(secret)` + `sha256.Sum256`.
 */
export function generateSwapSecret(): any;
/**
 * Build the Design-A HTLC redeemScript for the Sequentia leg.
 *
 * `hash` is `H` (hex), `claim_pub` / `refund_pub` are 33-byte compressed pubkeys
 * (hex), `locktime` the CLTV value. Returns the redeemScript as hex. Byte-identical
 * to the daemon's `LockScript`, so the browser can independently verify the Sequentia leg
 * the daemon locked.
 */
export function buildSeqHtlcRedeemScript(hash: string, claim_pub: string, refund_pub: string, locktime: number): string;
/**
 * Build the signed Sequentia-leg **claim** (IF/redeem branch) tx, revealing the preimage.
 *
 * - `spend`: `{ txid, vout, amount, asset_id, dest_spk, fee }` of the Sequentia HTLC the
 *   daemon locked (from the `ProposeXchainSwap` accept's `seq_leg`).
 * - `redeem_script`: the HTLC redeemScript hex (from [`buildSeqHtlcRedeemScript`]).
 * - `claim_secret`: the taker's Sequentia-claim private scalar hex (from
 *   [`Signer::htlcKeypair`]).
 * - `preimage`: the 32-byte swap secret `s` hex (from [`generateSwapSecret`]).
 *
 * Returns the signed Elements tx hex for `sendrawtransaction`. Broadcasting it
 * reveals `s` on-chain; the daemon's watcher then extracts `s` and claims the BTC
 * leg (the swap reaches BTC_CLAIMED).
 */
export function buildSeqHtlcClaimTx(spend: any, redeem_script: string, claim_secret: string, preimage: string): string;
/**
 * Build the signed Sequentia-leg **refund** (ELSE/CLTV branch) tx, valid once nLockTime
 * reaches `locktime`.
 *
 * `refund_secret` is the scalar (hex) of the refund key embedded in the script.
 * Built for symmetry/completeness; in the MVP the Sequentia refund is the maker's.
 */
export function buildSeqHtlcRefundTx(spend: any, redeem_script: string, refund_secret: string, locktime: number): string;
/**
 * `{ secretHex, hashHex }` — a fresh preimage + its hashlock. Persist (sealed)
 * before any money moves; the secret is non-HD and gates the BTC claim.
 */
export function xchainNewSecret(): any;
/**
 * Alice's SEQ-leg claim pubkey (the secret key stays in the wallet).
 */
export function xchainSeqClaimPubkey(mnemonic: string): string;
/**
 * Alice's BTC-leg refund pubkey.
 */
export function xchainBtcRefundPubkey(mnemonic: string): string;
/**
 * The device's BTC-leg CLAIM pubkey (33-byte compressed hex). This is the
 * `btc_claim_pub` the wallet sends to the LSP `/swap {side:sell}`; the LSP puts it
 * in the HTLC's IF branch, and `xchainBtcClaim` signs the on-chain claim with the
 * matching key. Derived at a DISTINCT path from `xchainBtcRefundPubkey`.
 */
export function xchainBtcClaimPubkey(mnemonic: string): string;
/**
 * Build the BTC HTLC the wallet funds: `{ redeemScriptHex, p2shAddress, p2shSpkHex }`.
 */
export function xchainBtcHtlc(hash_hex: string, claim_pub_hex: string, refund_pub_hex: string, locktime: number): any;
/**
 * The SEQ-leg redeemScript hex Alice rebuilds — byte-compare it to the daemon's
 * reported `seqLeg.redeemScript` (value-binding) before trusting the leg.
 */
export function xchainSeqRedeemScript(mnemonic: string, hash_hex: string, maker_seq_refund_pub_hex: string, seq_locktime: number): string;
/**
 * The SEQ-leg claim fee in atoms of the claimed asset, from `rate` (the asset's
 * published acceptance rate) and a SEQ-native feerate. Errors if `rate == 0`
 * (the asset is not fee-accepted, so the claim would be unrelayable).
 */
export function xchainSeqClaimFee(rate: bigint, seq_feerate_native: bigint): bigint;
/**
 * Build the Sequentia-leg claim tx (reveals the preimage). Only after the reveal gate
 * passes. Returns the raw Elements tx hex; broadcasting it is the caller's job
 * (`lwk_wollet::btc::xchain::asyncr::seq_broadcast` on the Rust side).
 */
export function xchainSeqClaim(mnemonic: string, seq_txid: string, seq_vout: number, seq_amount: bigint, seq_asset_id: string, dest_address: string, hash_hex: string, maker_seq_refund_pub_hex: string, seq_locktime: number, fee: bigint, preimage_hex: string): string;
/**
 * Build + sign the BTC HTLC refund (CLTV/ELSE branch), valid once the tip reaches
 * `locktime`. Returns raw tx hex to broadcast via the BTC wallet.
 */
export function xchainBtcRefund(mnemonic: string, redeem_script_hex: string, dest_spk_hex: string, btc_txid: string, btc_vout: number, btc_amount_sats: bigint, fee_sats: bigint, locktime: number): string;
/**
 * Build + sign the BTC HTLC CLAIM (IF/preimage branch) for a sub-asset SELL. The
 * exact mirror of `xchainBtcRefund` but the CLAIM key + IF-branch items: scriptSig
 * `<sig> <preimage> OP_1 <redeemScript>`, `nSequence = 0xffffffff`, `nLockTime = 0`.
 * Same proven legacy `CalcSignatureHash` + low-S DER || 0x01 signing. Returns raw tx
 * hex to broadcast. Pass `redeem_script_hex` = the `btc_htlc.redeem_script` from the
 * `/swap` response (rebuild + byte-compare it via `xchainBtcHtlc` first),
 * `dest_spk_hex` = the scriptPubKey the claimed BTC pays to, and `preimage_hex` = the
 * `preimage` the LSP returned.
 */
export function xchainBtcClaim(mnemonic: string, redeem_script_hex: string, dest_spk_hex: string, btc_txid: string, btc_vout: number, btc_amount_sats: bigint, fee_sats: bigint, preimage_hex: string): string;
/**
 * THE ANCHOR REVEAL GATE, evaluated from the wallet's OWN nodes. Returns
 * `AnchorEvidence` (`{ ok, depth, seqAnchorHeight, ... }`). Reveal only when ok:
 * the Sequentia block holding the asset leg must anchor at or above the
 * Bitcoin-leg height, so a Bitcoin reorg that could undo the BTC lock also undoes
 * the asset leg. This is the browser taker's entry to the audited Rust gate.
 */
export function xchainVerifySeqLeg(seq_esplora: string, t4_api: string, seq_block_hash: string, btc_leg_height: bigint, min_depth: bigint): Promise<any>;
/**
 * Whether there is safe margin left before the Sequentia-leg CLTV refund height,
 * read from the wallet's own Sequentia tip. Refuse to reveal the preimage when
 * this is false: claiming inside the margin races the counterparty's refund.
 */
export function xchainClaimDeadlineOk(seq_esplora: string, seq_locktime: number, margin: bigint): Promise<boolean>;
/**
 * Broadcast a raw Sequentia-leg (Elements) claim tx hex; returns the txid.
 */
export function xchainSeqBroadcast(seq_esplora: string, tx_hex: string): Promise<string>;
/**
 * Locate the BTC HTLC funding output by its P2SH scriptPubKey on testnet4:
 * `{ vout, valueSats, height, confirmations }`.
 */
export function xchainFindBtcFunding(t4_api: string, txid: string, p2sh_spk_hex: string): Promise<any>;
/**
 * Convert the given string to a QR code image uri
 *
 * The image format is monocromatic bitmap, returned as an encoded in base64 uri.
 *
 * Without `pixel_per_module` the default is no border, and 1 pixel per module, to be used
 * for example in html: `style="image-rendering: pixelated; border: 20px solid white;"`
 */
export function stringToQr(str: string, pixel_per_module?: number | null): string;
/**
 * `adaptorSign(privkey_hex, msg_hex, tPointHex) -> â` (spec §8).
 *
 * - `privkey_hex`: the signer secret `d`, 64-hex (BIP340-normalized internally).
 * - `msg_hex`: the 32-byte sighash the pre-signature commits to, 64-hex.
 * - `t_point_hex`: the adaptor point `T = t·G`, 66-hex COMPRESSED sec1.
 *
 * Returns the 65-byte pre-signature `â` (130-hex) `= compressed(R+T) || ŝ`.
 * Deterministic for fixed inputs (spec 0.4(4)).
 */
export function adaptorSign(privkey_hex: string, msg_hex: string, t_point_hex: string): string;
/**
 * `adaptorComplete(presig_hex, t_hex) -> σ` (spec §8).
 *
 * Completes the pre-signature with the coupling secret `t` (64-hex) into a standard
 * 64-byte BIP340 signature (128-hex) that verifies byte-identically under stock
 * `secp256k1` schnorr verification.
 */
export function adaptorComplete(presig_hex: string, t_hex: string): string;
/**
 * `adaptorExtract(sig_hex, presig_hex) -> t` (spec §8).
 *
 * Recovers the coupling secret `t` (64-hex) from the completed signature `σ`
 * (128-hex) and the pre-signature `â` (130-hex) it was completed from.
 */
export function adaptorExtract(sig_hex: string, presig_hex: string): string;
/**
 * `adaptorVerify(pubkey_xonly_hex, msg_hex, tPointHex, presig_hex) -> bool` (spec §8).
 *
 * The seller's normative release gate: returns `true` only for a well-formed
 * pre-signature `â` that is valid under the buyer key `P` (64-hex x-only), message
 * `m` (64-hex), and adaptor point `T` (66-hex compressed). Returns `false` for any
 * tampered or malformed input; never throws for a bad `â`.
 */
export function adaptorVerify(pubkey_xonly_hex: string, msg_hex: string, t_point_hex: string, presig_hex: string): boolean;
/**
 * The swap HTLC for these terms: `{scriptPubkey, leaves: [{name, script,
 * control}]}`. A wallet compares `scriptPubkey` with the output it claims.
 */
export function swapHtlcTree(terms: any): any;
/**
 * The fee pot for these terms, in the same shape as [`swap_htlc_tree`].
 */
export function swapFeePotTree(terms: any): any;
/**
 * `SHA256(secret)`, hex.
 */
export function swapSecretHash(secret_hex: string): string;
/**
 * The claim cut-off before `T_seq`, in seconds. A wallet never broadcasts a
 * claim at or after `T_seq` minus this.
 */
export function swapClaimCutoffSeconds(): number;
/**
 * The buyer's claim, unsigned, as transaction hex: the HTLC and its pot in,
 * the HTLC's whole amount to the buyer's enclave, the pot less the fee to
 * the buyer's own address, and the fee out.
 */
export function swapBuildClaim(recipe: any): string;
/**
 * Completes a claim from [`swap_build_claim`] with the policy signature, the
 * buyer's two signatures and the secret. Before it places the secret it
 * refuses a claim at or after the cut-off, a secret of another hash, spent
 * coins that are not the HTLC and pot the terms build, a claim that does not
 * pay the HTLC's whole amount to the buyer's enclave, and any signature that
 * does not verify over the claim.
 */
export function swapFinishClaim(recipe: any): string;
/**
 * The secret a claim of `hash` revealed, hex, or `undefined` if the
 * transaction carries none.
 */
export function swapExtractSecret(tx_hex: string, hash_hex: string): string | undefined;
/**
 * A gated order (a resting offer to sell a restricted asset) for these
 * terms: `{scriptPubkey, leaves: [{name, script, control}]}`, the same shape
 * as [`swap_htlc_tree`]. A taker fills it as an ordinary SeqDEX order with
 * the `fill` leaf and its control block (`buildCovenantFillTx`), paying the
 * asset to its own enclave, and hands the transaction to the policy server
 * with `order_inputs` and `"broadcast": true`; the server completes the order
 * input's witness and broadcasts.
 */
export function gatedOrderTree(terms: any): any;
/**
 * A fresh random owner nonce, 32 bytes as hex, for a leaf the wallet asks
 * for or publishes in a receive request. Each leaf gets its own, and with it
 * its own key.
 */
export function arkNewOwnerNonce(): string;
/**
 * The path of the key for the leaf whose owner nonce is `ownerNonceHex`:
 * `m/6'/account'/c1'/c2'/c3'/c4'`, from `SHA256("Arca/key" ‖ owner_nonce)`.
 */
export function arkLeafKeyPath(account: number, owner_nonce_hex: string): string;
/**
 * Read a leaf's record, given as JSON text or as its binary form in hex,
 * and give its fields: `{ leafId, template, hex, json, owner, ownerNonce,
 * operatorNonce, asset, value, entryReserve, unlockHash, genesisHash,
 * operator, token, noticeSeconds, expiries, exitDelaySeconds, burn,
 * position }`. Asset ids, the token and the genesis hash are display hex,
 * amounts decimal strings. Refuses a record that does not decode, naming the
 * kind of error as the Arca vectors do.
 */
export function arkParseRecord(record: string): any;
/**
 * Assemble, sign, and serialize the covenant FILL transaction in-browser.
 *
 * Takes the JS FILL recipe (see [`CovenantFillRecipeJson`]) merged with the
 * wallet's funding selection and recovery phrase. The covenant input at index 0
 * carries the introspection-only `[leaf, control_block]` witness (NO signature);
 * each taker funding UTXO is re-derived at `m/84'/coin'/0'/chain/index` and signed
 * key-path (p2wpkh, segwit-v0 SIGHASH_ALL). Outputs are explicit and placed in the
 * covenant's fixed order (credit at 0, remainder/gap at 1). Returns
 * `{ rawHex, txid }`.
 */
export function buildCovenantFillTx(recipe: any, network: Network): any;
/**
 * Assemble, sign, and serialize the covenant REFUND transaction in-browser.
 *
 * Takes the JS REFUND recipe (see [`CovenantRefundRecipeJson`]) plus the wallet's
 * recovery phrase. Input 0 is the covenant UTXO spent **script-path** via the
 * CLTV REFUND leaf: the tx `nLockTime` is set to `expiryLocktime`, the input's
 * `nSequence` enables locktime, the maker key derived at `makerKeyPath` signs the
 * BIP-341 tapscript sighash, and the witness is
 * `[maker_sig, refund_leaf, control_block]`. When the fee asset differs from the
 * covenant asset, `extraFeeUtxos` (the maker's own p2wpkh coins) fund the fee and
 * are signed key-path. Returns `{ rawHex, txid }`.
 */
export function buildCovenantRefundTx(recipe: any, network: Network): any;
/**
 * Convert a scriptPubKey (hex) to an Elements address for the given network.
 *
 * The maker order flow funds the covenant by paying an address; the covenant spk
 * is derived in JS (`covenant.js`), and this turns it into the address the wallet
 * sends to (`hooks.spkToAddress`). Returns the unblinded (transparent) address.
 */
export function scriptToAddress(spk_hex: string, network: Network): string;
/**
 * The 32-byte digest (hex) an Arca script verifies for `message`, rebuilt
 * from its fields. Refuses fields a script cannot produce.
 */
export function csfsDigest(message: any): string;
/**
 * What signing `message` authorises, for the wallet to show before it asks
 * for approval: `{ kind, digest, lines }`, one plain sentence per line.
 */
export function csfsDescribe(message: any): any;
/**
 * Compute the OpenAMP AID locally from a set of 64-hex x-only pubkeys (spec 0.2),
 * identical to Go `store.AID`. Wallets MUST call this and assert equality with the
 * server's AID after registration (spec 1.3).
 */
export function openampComputeAid(pubkeys: any): string;
/**
 * The OpenAMP tagged hash (spec 0.4(2)) over a hex message, returned as 32-byte
 * hex. Exposed for cross-checking / testing; signing uses
 * `Signer.openampSignTagged`.
 */
export function openampTaggedHash(tag: string, message_hex: string): string;
/**
 * Recompute the Elements taproot enclave sighash (SIGHASH_DEFAULT,
 * genesis-committed) for a foreign NUMS script-path input (SWK-6, spec 0.4(3)).
 *
 * - `tx_hex`: the FULL transaction the wallet is asked to sign.
 * - `input_index`: which input this enclave spend is.
 * - `prevouts`: array of `{asset, value, script}` aligned with the tx inputs.
 * - `leaf_script_hex`: the enclave transfer leaf (`<K_user> CSV <K_policy> CS`).
 * - `control_block_hex`: the leaf control block (its first byte is the leaf
 *   version `0xc4` with the parity bit).
 * - `genesis_hex`: the network genesis block hash (the taproot sighash domain
 *   separator; the wallet supplies its own network's genesis).
 *
 * Returns the 32-byte sighash as hex. The wallet MUST sign THIS value, refusing
 * if it differs from the server's `to_sign` digest.
 */
export function enclaveSighash(tx_hex: string, input_index: number, prevouts: any, leaf_script_hex: string, control_block_hex: string, genesis_hex: string): string;
/**
 * Decode a candidate enclave-spend transaction into the effects to display before
 * signing (SWK-6, spec 0.4(3)): which of my UTXOs are spent, every output's
 * asset/amount/recipient, which outputs are receipts to me, and whether anything
 * is confidential. `my_scripts` is an array of MY enclave scriptPubKeys (hex).
 *
 * Returns a JS object `{ txid, inputs[], outputs[], my_inputs_spent[],
 * any_confidential }`.
 */
export function decodeEnclaveSpend(tx_hex: string, prevouts: any, my_scripts: any): any;
/**
 * Build the canonical Sequentia delegation-record script for a 33-byte hex
 * controller and signer; returns the scriptPubKey as hex. Cross-checked
 * byte-for-byte against the node's `getdelegationscript`, and pinned by a
 * shared test vector on both sides.
 */
export function sequentiaDelegationScript(controller: string, signer: string): string;
/**
 * Read a delegation record back out of a scriptPubKey hex, returning
 * `{ controller, signer }`, or `null` if the script is not one.
 *
 * This is how a wallet finds a delegation it has no local note of, which is the
 * case that matters: restore a seed on a new device and the record is still
 * out there lending your weight to a pool. Scanning the wallet's own history
 * for a script this recognises needs no index, no extra service and no pool
 * list, because the transaction that funded the record spent this wallet's
 * coins and is therefore in its history.
 */
export function parseDelegationScript(script_hex: string): any;
/**
 * Every delegation record in `tx_hex` naming `controller` as its controller,
 * as `[{ vout, signer, value }]`.
 *
 * This is how a wallet finds a delegation it has no local note of, which is
 * the case that matters: restore a seed on another device and the record is
 * still out there lending your weight to a pool. The wallet does not hold the
 * record as one of its own coins (a bare script matches no descriptor), but
 * the transaction that FUNDED it spent this wallet's coins and is therefore in
 * its history, so scanning that history finds it with no index, no pool list
 * and no stored state. Whether it is still unspent is a separate question only
 * the explorer can answer, because a transaction spending a bare script need
 * not touch this wallet at all.
 */
export function findDelegationRecords(tx_hex: string, controller: string): any;
/**
 * Build and sign the spend of a delegation record. Returns
 * `{ rawHex, txid, outValue, repointed, signing, expiryHeight }`, the last
 * only for a move.
 */
export function buildDelegationSpendTx(recipe: any, network: Network): any;
/**
 * Build and sign the transaction that creates a delegation record, funded by
 * a coin of the wallet's staking key and nothing else, the record at output 0
 * and the staking key's statement over it at output 1. Returns
 * `{ rawHex, txid, recordValue, changeValue, expiryHeight }`.
 *
 * Broadcast it right after the transaction holding the coin; it may spend
 * that coin unconfirmed, and the two are mined together.
 */
export function buildDelegationCreateTx(recipe: any, network: Network): any;
/**
 * The signature a stake record spend built against `tipHeight` needs in the
 * next block: `"legacy"` or `"segwitV0"`. `recordsV2Height` overrides the
 * network's fork height (163,000 on the testnet, 1 elsewhere) for a custom
 * chain started with `-posrecordsv2height`.
 */
export function stakeRecordSigning(network: Network, tip_height: number, records_v2_height?: number | null): string;
/**
 * The BIP341 script-path signature hash of input `inputIndex` of `txHex`,
 * spent through `leafScriptHex` at the leaf version its control block
 * carries, with the Elements tagged hashes and the genesis hash.
 *
 * - `prevoutsHex`: every input's spent output, consensus-serialised hex, in
 *   input order.
 * - `sighashType`: the BIP341 type byte; 0 is `SIGHASH_DEFAULT`.
 * - `genesisHex`: the chain's genesis hash, display hex.
 *
 * Refuses when the control block does not commit the leaf to the output the
 * input spends. Returns 32 bytes as hex.
 */
export function tapscriptSighash(tx_hex: string, input_index: number, prevouts_hex: string[], leaf_script_hex: string, control_block_hex: string, sighash_type: number, genesis_hex: string): string;
/**
 * What a signature over this spend would authorise, as plain lines for the
 * wallet to show before it asks for approval: the coin and the leaf, what the
 * sighash type covers (under `SIGHASH_NONE`, no output at all), the outputs,
 * the fee and the locks. Takes the same arguments as `tapscriptSighash` and
 * refuses the same spends.
 */
export function tapscriptDescribe(tx_hex: string, input_index: number, prevouts_hex: string[], leaf_script_hex: string, control_block_hex: string, sighash_type: number, genesis_hex: string): string[];
/**
 * The canonical unbonding output script for a 33-byte hex staker key, as hex.
 * Cross-checked byte-for-byte against the node's `BuildUnbondScript`.
 */
export function sequentiaUnbondScript(staker_pubkey: string): string;
/**
 * The most unbonding may pay in fees out of a stake of `staked_atoms` (a
 * decimal string): 1%, rounded as the node rounds it. Returns a string.
 */
export function unbondFeeCap(staked_atoms: string): string;
/**
 * Unbonding, step 1: spend the staking outputs into an unbonding output of
 * the same key (vout 0). Returns `{ rawHex, txid, unbondingValue, signing }`.
 */
export function buildUnbondTx(recipe: any, network: Network): any;
/**
 * Unbonding, step 2: send the unbonding outputs to `address`. Returns
 * `{ rawHex, txid, outValue, signing }`.
 */
export function buildUnbondClaimTx(recipe: any, network: Network): any;
/**
 * Sequentia's coinbase maturity, in blocks -- 1,000, not Bitcoin's 100.
 *
 * Exposed so no wallet has to hard-code it, and so none of them can hard-code
 * it WRONG: a wallet using 100 calls a reward spendable 900 blocks early and
 * then builds a transaction the chain rejects.
 */
export function sequentiaCoinbaseMaturity(): number;
/**
 * Every staking reward in `txs`, newest first.
 *
 * `txsJson` is `TxFactsDto[]`, `stakingKeysJson` is `StakingKeyDto[]`.
 * Returns `StakingRewardDto[]`.
 */
export function attributeStakingRewards(txs_json: string, staking_keys_json: string, tip_height: number, coinbase_maturity: number): any;
/**
 * Group convertible rewards into one batch per asset, skipping the target
 * itself and anything excluded.
 *
 * `alreadyConvertedJson` is `string[]` of `"<txid>:<vout>"` - the coins a
 * conversion has already consumed. That is the idempotence which stops a
 * restart, or a second window, selling the same reward twice.
 */
export function planRewardBatches(rewards_json: string, settings_json: string, already_converted_json: string): any;
/**
 * Whether one batch converts, given what the book is offering for it.
 *
 * `quoteJson` is a `QuoteDto`, or `"null"` when there is no market for
 * `ASSET/TARGET` - or none deep enough to fill the batch. No market is not an
 * error: the batch waits, and converts if one appears.
 */
export function decideRewardConversion(batch_json: string, quote_json: string, settings_json: string): any;
/**
 * Build the canonical Sequentia stake script for a 33-byte hex `staker_pubkey`
 * and a `csv` relative-timelock; returns the scriptPubKey as hex. Can be
 * cross-checked byte-for-byte against the node's `getstakescript`.
 */
export function sequentiaStakeScript(staker_pubkey: string, csv: number): string;
/**
 * Wallet chain
 */
export enum Chain {
  /**
   * External address, shown when asked for a payment.
   * Wallet having a single descriptor are considered External
   */
  External = 0,
  /**
   * Internal address, used for the change
   */
  Internal = 1,
}
/**
 * An Elements (Liquid) address
 */
export class Address {
  free(): void;
  [Symbol.dispose](): void;
  /**
   * Creates an `Address`
   *
   * If you know the network, you can use `parse()` to validate that the network is consistent.
   */
  constructor(s: string);
  /**
   * Parses an `Address` ensuring is for the right network
   */
  static parse(s: string, network: Network): Address;
  /**
   * Return the script pubkey of the address.
   */
  scriptPubkey(): Script;
  /**
   * Return true if the address is blinded, in other words, if it has a blinding key.
   */
  isBlinded(): boolean;
  /**
   * Return true if the address is for mainnet.
   */
  isMainnet(): boolean;
  /**
   * Return the unconfidential address, in other words, the address without the blinding key.
   */
  toUnconfidential(): Address;
  /**
   * Return the string representation of the address.
   * This representation can be used to recreate the address via `new()`
   */
  toString(): string;
  /**
   * Returns a string encoding an image in a uri
   *
   * The string can be open in the browser or be used as `src` field in `img` in HTML
   *
   * For max efficiency we suggest to pass `None` to `pixel_per_module`, get a very small image
   * and use styling to scale up the image in the browser. eg
   * `style="image-rendering: pixelated; border: 20px solid white;"`
   */
  QRCodeUri(pixel_per_module?: number | null): string;
  /**
   * Returns a string of the QR code printable in a terminal environment
   */
  QRCodeText(): string;
}
/**
 * Value returned from asking an address to the wallet.
 * Containing the confidential address and its
 * derivation index (the last element in the derivation path)
 */
export class AddressResult {
  private constructor();
  free(): void;
  [Symbol.dispose](): void;
  /**
   * Return the address.
   */
  address(): Address;
  /**
   * Return the derivation index of the address.
   */
  index(): number;
}
/**
 * Context for actions interacting with Asset Management Platform version 2
 */
export class Amp2 {
  private constructor();
  free(): void;
  [Symbol.dispose](): void;
  /**
   * Create a new AMP2 client
   *
   *  * `server_key` - The keyorigin xpub of the AMP2 server key
   *  * `url` - The URL of the AMP2 server
   */
  static new(server_key: string, url: string): Amp2;
  /**
   * Create a new AMP2 client with the default url and server key for the testnet network.
   */
  static newTestnet(): Amp2;
  /**
   * Get an AMP2 wallet descriptor from the keyorigin xpub string obtained from a signer
   */
  descriptorFromStr(keyorigin_xpub: string, descriptor_blinding_key: string): Amp2Descriptor;
  /**
   * Register an AMP2 wallet with the AMP2 server
   */
  register(desc: Amp2Descriptor): Promise<string>;
  /**
   * Ask the AMP2 server to cosign a PSET
   */
  cosign(pset: Pset): Promise<Pset>;
}
/**
 * An Asset Management Platform version 2 descriptor
 */
export class Amp2Descriptor {
  private constructor();
  free(): void;
  [Symbol.dispose](): void;
  /**
   * Return the descriptor as a `WolletDescriptor`
   */
  descriptor(): WolletDescriptor;
  /**
   * Return the string representation of the descriptor.
   */
  toString(): string;
  /**
   * Create an `Amp2Descriptor` using any `WolletDescriptor`
   *
   * Warning: AMP2 server only supports a limited subset of descriptors.
   * To make sure this AMP2 descriptor can be used safely,
   * register this with AMP2 as soon as possible.
   */
  static newWithCustomDescriptor(desc: WolletDescriptor): Amp2Descriptor;
}
/**
 * The wallet's Arca leaves over a JavaScript storage object (see
 * `JsStorage`): each leaf's record and the round it was verified against,
 * the entry's unlock preimage, unroll authorisations, the owner nonces of
 * leaves asked for whose records have not arrived, and every owner nonce and
 * key a leaf was ever kept under. Every key it writes begins `ark/`; no
 * private key is ever stored.
 */
export class ArkStore {
  free(): void;
  [Symbol.dispose](): void;
  /**
   * An Arca store over `storage`.
   */
  constructor(storage: any);
  /**
   * Verify the wallet's own leaf, taken from a round it joins, with
   * `verifier` at median time `now`, and keep it. Refuses a leaf that
   * does not verify, naming what failed; a leaf whose owner nonce the
   * wallet is not waiting on (`putPending`); a leaf under an owner nonce or
   * key the store has kept another leaf under, now or before; and a leaf
   * it has removed. Returns the leaf id.
   */
  putLeaf(verifier: ArkVerifier, record: string, round_tx_hex: string, owner_key_hex: string, owner_nonce_hex: string, now: number): string;
  /**
   * Keep a leaf found in a restore: verified with `verifier` at median
   * time `now` as a leaf the wallet holds (the exit deadline in place of
   * the horizon), and kept without its nonce being pending. A nonce or key
   * the store has kept another leaf under, and a leaf it has removed, are
   * still refused. Returns the leaf id.
   */
  putRestoredLeaf(verifier: ArkVerifier, record: string, round_tx_hex: string, owner_key_hex: string, owner_nonce_hex: string, now: number): string;
  /**
   * Take a new round for a stored leaf after `recheck` accepted the
   * transaction that replaced it: checks the leaf again at median time
   * `now` against that transaction, as `recheck` does, then keeps the new
   * round's txid.
   */
  setRound(verifier: ArkVerifier, record: string, round_tx_hex: string, owner_key_hex: string, owner_nonce_hex: string, now: number): void;
  /**
   * The ids of every stored leaf.
   */
  leafIds(): string[];
  /**
   * A stored leaf: `{ leafId, record (JSON), roundTxid, batchVout,
   * preimage, unroll }`, or `undefined`.
   */
  leaf(leaf_id: string): any;
  /**
   * Keep the entry's unlock preimage (32 bytes, hex). Refuses one that
   * does not hash to the leaf's unlock hash.
   */
  putPreimage(leaf_id: string, preimage_hex: string): void;
  /**
   * Keep an unroll authorisation for the node at `level` on the leaf's
   * path (0 is the batch output), usable from median time `time`, with the
   * owner's 64-byte signature. Refuses one the record's owner key did not
   * sign for that node and time.
   */
  putUnrollAuthorisation(leaf_id: string, level: number, time: number, signature_hex: string): void;
  /**
   * Remove a leaf once it is spent and settled. Its owner nonce and key
   * stay marked as used, so neither is kept again.
   */
  removeLeaf(leaf_id: string): void;
  /**
   * Remember the owner nonce of a leaf asked for until its record arrives.
   * Refuses a nonce the store has kept a leaf under.
   */
  putPending(owner_nonce_hex: string, note: string): void;
  /**
   * The owner nonces waited on: `[{ ownerNonce, note }]`.
   */
  pending(): any;
}
/**
 * Verifies Arca leaves for a wallet: its network (whose genesis hash binds
 * every leaf to its chain) and its policy.
 *
 * The policy object is `{ operator, minNoticeSeconds?, horizonSeconds?,
 * minExitDelaySeconds?, maxExitDelaySeconds?, maxLevels?, minReserveAtoms?,
 * minReserveFeeRate? }`, refusing any field it does not name: the operator key
 * the wallet was told (x-only hex)
 * and the bounds, which default to the specification's (a notice of at least
 * 36 hours, a first expiry at least 27 days after now for a leaf taken from a
 * round, an exit delay of 36 to 48 hours, a path of at most 5 levels, and a
 * reserve of at least one atom on every node and on the entry). The reserve
 * floor is `minReserveAtoms`, or `minReserveFeeRate: { floorPerKvb, multiple
 * }` for the specification's fee-rate rule at the wallet's own floor. Every
 * method takes `now`, the median time the wallet's chain source gives at
 * the time of the call, so a verifier kept for a long time never applies a
 * stale time.
 *
 * `verifyLeaf` is for a leaf the wallet takes from a round it joins, and
 * applies the horizon. `verifyRound` (a leaf the wallet is given) and
 * `recheck` (a leaf it holds) need only the exit deadline: a first expiry
 * at least three days after now.
 *
 * A verdict is `{ accepted: true, owned, leafId, roundTxid, batchVout,
 * asset, value, expiries, noticeSeconds, exitDelaySeconds, exitDeadline }`
 * or `{ accepted: false, failed, check, kind, reason }`, where `failed` is
 * `check 1` to `check 5`, `batch output`, `wallet policy`, `owner` or
 * `record`. An accepted leaf is not a final one: whether its round is
 * certified and its Bitcoin anchor buried is for the wallet's chain source
 * to say. After any rollback that disconnects the round, check again with
 * `recheck`.
 */
export class ArkVerifier {
  free(): void;
  [Symbol.dispose](): void;
  /**
   * A verifier for `network` with the `policy` object described above.
   */
  constructor(network: Network, policy: any);
  /**
   * Verify the wallet's own leaf, taken from a round it joins: `record`
   * against the round transaction `roundTxHex`, for the wallet's key
   * `ownerKeyHex` and the owner nonce `ownerNonceHex` it picked for the
   * leaf, at median time `now`.
   */
  verifyLeaf(record: string, round_tx_hex: string, owner_key_hex: string, owner_nonce_hex: string, now: number): any;
  /**
   * Verify a leaf the wallet does not own, such as the coin a sender is
   * about to give it, at median time `now`: the same checks without the
   * owner's key and nonce, and the exit deadline in place of the horizon.
   */
  verifyRound(record: string, round_tx_hex: string, now: number): any;
  /**
   * Check the wallet's own leaf again after a rollback, at median time
   * `now`, against whichever transaction now pays its batch output, with
   * the exit deadline in place of the horizon. The verdict adds `replaced`
   * (and `previousRoundTxid`) when that is another transaction than
   * `previousRoundTxid`. A refusal is an order to unroll at once.
   */
  recheck(previous_round_txid: string, record: string, round_tx_hex: string, owner_key_hex: string, owner_nonce_hex: string, now: number): any;
  /**
   * Verify a coin the wallet receives out of round, at median time `now`:
   * the coin record `coinHex` against `roundsHex` (every round and board
   * transaction its lineage came from), for the wallet's key `ownerKeyHex`
   * and the owner nonce `ownerNonceHex` it published, with the exit
   * deadline in place of the horizon.
   *
   * `chain`, when given, is what the wallet's chain source found for the
   * coin's lineage ([`ArkVerifier::coin_lineage`]): `{ paid: [scriptPubkey],
   * spent: [{ txid, vout }] }`, the lineage scripts it found paid and the
   * boards it found spent. A coin with a lineage script paid or a board
   * spent is refused (kind `on_chain`): its owner could take it back. Without
   * `chain` the verdict's `lineageCheck` is `operator-rule`: the coin rests
   * on the operator's rule that no Arca leaf on-chain is spent off-chain.
   *
   * The verdict is `{ accepted: true, coinId, asset, value, hops, expiry,
   * exitDeadline, lineageCheck, lineage, boards }` or `{ accepted: false,
   * kind, reason }`, `kind` naming the refusal as the Arca library does
   * (`salt` for a record promising one leaf twice, `owner`, `policy`,
   * `on_chain`, ...).
   */
  verifyCoin(coin_hex: string, rounds_hex: string[], owner_key_hex: string, owner_nonce_hex: string, now: number, chain: any): any;
  /**
   * What a coin's lineage rests on, for the wallet to look up in its own
   * chain source before [`ArkVerifier::verify_coin`]: the coin `coinHex`
   * resolved against `roundsHex` at median time `now`, with `lineage`, every
   * leaf and checkpoint output it descends from (`{ kind, asset, value,
   * scriptPubkey }`, kind `leaf` or `checkpoint`), and `boards`, every board
   * output it rests on (`{ txid, vout }`). This does not say whose coin it
   * is; `verifyCoin` does.
   */
  coinLineage(coin_hex: string, rounds_hex: string[], now: number): any;
  /**
   * The forfeit the wallet signs to refresh `old` into its new leaf
   * `newRecord`, which is verified against `roundHex` as the wallet's own
   * leaf taken from a round, for its key `ownerKeyHex` and owner nonce
   * `ownerNonceHex`, at median time `now`. `old` is `{ record }`, a leaf
   * the wallet holds, or `{ coin, rounds }`, a coin it received. Output `c`
   * of the round must be the operator's connector, whose asset `M` the
   * forfeit names; the unlock hash is the new leaf's.
   *
   * Returns `{ message, digest, leafId, unlockHash, connector,
   * refundDelaySeconds, margin, output }`: `message` is the rebind of the
   * old leaf into the forfeit output, as `signCsfs` takes it, signed with
   * the old leaf's key and the limit `{ maxUncommitted: margin }`.
   */
  forfeitRefresh(old: any, new_record: string, round_hex: string, c: number, owner_key_hex: string, owner_nonce_hex: string, refund_delay_seconds: number, margin: any, now: number): any;
  /**
   * The forfeit the wallet signs to give `old` up for the offboard output
   * `offboard` (`{ unlockHash, destination: { asset, value, scriptPubkey },
   * operator, reclaimDelaySeconds }`), which `roundHex` must pay, whose
   * connector output `c` must carry the operator's connector script.
   * Returns what `forfeitRefresh` returns. The offboard's reclaim delay
   * must outlast the old leaf's unroll, its exit delay, the refund delay
   * and a margin; that is the caller's to check.
   */
  forfeitOffboard(old: any, offboard: any, round_hex: string, c: number, refund_delay_seconds: number, margin: any, now: number): any;
  /**
   * The release of the lowest node above the old leaf `oldRecord` (checked
   * against its round `oldRoundHex`), given up in a refresh for the new
   * leaf `newRecord`, verified against `roundHex` as the wallet's own leaf
   * it holds, for its key `ownerKeyHex` and owner nonce `ownerNonceHex`, at
   * median time `now`. The release names `M`, the connector asset of
   * output `c` of that round, so it is void if that round is lost. Sign it
   * only once the new leaf's preimage is held and its round is final.
   *
   * Returns `{ message, digest, nodeHash, owner, connector }`: `message` is
   * the release as `signCsfs` takes it, signed with the old leaf's key.
   */
  releaseRefresh(old_record: string, old_round_hex: string, new_record: string, round_hex: string, c: number, owner_key_hex: string, owner_nonce_hex: string, now: number): any;
  /**
   * The release of the lowest node above the old leaf `oldRecord` (checked
   * against `oldRoundHex`), given up for the offboard output `offboard`,
   * which `roundHex` must pay, whose connector output `c` must carry the
   * operator's connector script. Returns what `releaseRefresh` returns.
   */
  releaseOffboard(old_record: string, old_round_hex: string, offboard: any, round_hex: string, c: number, now: number): any;
}
/**
 * An asset identifier and an amount in satoshi units
 */
export class AssetAmount {
  private constructor();
  free(): void;
  [Symbol.dispose](): void;
  amount(): bigint;
  asset(): AssetId;
}
/**
 * A blinding factor for asset commitments.
 */
export class AssetBlindingFactor {
  private constructor();
  free(): void;
  [Symbol.dispose](): void;
  /**
   * Creates an `AssetBlindingFactor` from a string.
   */
  static fromString(s: string): AssetBlindingFactor;
  /**
   * Creates an `AssetBlindingFactor` from a byte slice.
   */
  static fromBytes(bytes: Uint8Array): AssetBlindingFactor;
  /**
   * Returns a zero asset blinding factor.
   */
  static zero(): AssetBlindingFactor;
  /**
   * Returns the bytes (32 bytes) in little-endian byte order.
   *
   * This is the internal representation used by secp256k1. The byte order is
   * reversed compared to the hex string representation (which uses big-endian,
   * following Bitcoin display conventions).
   */
  toBytes(): Uint8Array;
  /**
   * Returns string representation of the ABF
   */
  toString(): string;
}
/**
 * A valid asset identifier.
 *
 * 32 bytes encoded as hex string.
 */
export class AssetId {
  free(): void;
  [Symbol.dispose](): void;
  /**
   * Creates an `AssetId`
   *
   * Deprecated: use `from_string()` instead
   */
  constructor(asset_id: string);
  /**
   * Creates an `AssetId` from hex string
   */
  static fromString(s: string): AssetId;
  /**
   * Creates an `AssetId` from a bytes.
   */
  static fromBytes(bytes: Uint8Array): AssetId;
  /**
   * Returns the `AssetId` bytes in little-endian byte order.
   */
  toBytes(): Uint8Array;
  /**
   * Return the string representation of the asset identifier (64 hex characters).
   * This representation can be used to recreate the asset identifier via `fromString()`
   */
  toString(): string;
}
/**
 * An ordered collection of asset identifiers.
 */
export class AssetIds {
  private constructor();
  free(): void;
  [Symbol.dispose](): void;
  /**
   * Return an empty list of asset identifiers.
   */
  static empty(): AssetIds;
  /**
   * Return the string representation of this list of asset identifiers.
   */
  toString(): string;
}
/**
 * Data related to an asset in the registry:
 * - contract: the contract of the asset
 * - tx: the issuance transaction of the asset
 */
export class AssetMeta {
  private constructor();
  free(): void;
  [Symbol.dispose](): void;
  /**
   * Return the contract of the asset.
   */
  contract(): Contract;
  /**
   * Return the issuance transaction of the asset.
   */
  tx(): Transaction;
}
/**
 * A signed balance of assets, to represent a balance with negative values such
 * as the results of a transaction from the perspective of a wallet.
 */
export class Balance {
  private constructor();
  free(): void;
  [Symbol.dispose](): void;
  /**
   * Convert the balance to a JsValue for serialization
   *
   * Note: the amounts are strings since `JSON.stringify` cannot handle `BigInt`s.
   * Use `entries()` to get the raw data.
   */
  toJSON(): any;
  /**
   * Returns the balance as a JavaScript `Map` of asset id to amount.
   */
  entries(): any;
  /**
   * Return the string representation of the balance.
   */
  toString(): string;
}
/**
 * The bip variant for a descriptor like specified in the bips (49, 84, 86, 87)
 */
export class Bip {
  private constructor();
  free(): void;
  [Symbol.dispose](): void;
  /**
   * Creates a bip49 variant
   */
  static bip49(): Bip;
  /**
   * Creates a bip84 variant
   */
  static bip84(): Bip;
  /**
   * Creates a bip87 variant
   */
  static bip87(): Bip;
  /**
   * Creates a bip86 variant
   */
  static bip86(): Bip;
  /**
   * Return the string representation of the bip variant, such as "bip49", "bip84" or "bip87"
   */
  toString(): string;
}
/**
 * Wrapper over [`lwk_boltz::BoltzSession`]
 */
export class BoltzSession {
  private constructor();
  free(): void;
  [Symbol.dispose](): void;
  /**
   * Get the rescue file
   */
  rescueFile(): string;
  /**
   * Prepare a lightning invoice payment
   */
  preparePay(lightning_payment: LightningPayment, refund_address: Address): Promise<PreparePayResponse>;
  /**
   * Fetch a BOLT12 invoice without creating or starting a swap
   */
  fetchBolt12Invoice(lightning_payment: LightningPayment): Promise<Invoice>;
  /**
   * Create a lightning invoice for receiving payment
   */
  invoice(amount: bigint, description: string | null | undefined, claim_address: Address): Promise<InvoiceResponse>;
  /**
   * Restore a swap from its serialized data
   */
  restorePreparePay(data: string): Promise<PreparePayResponse>;
  /**
   * Restore a swap from its serialized data
   */
  restoreInvoice(data: string): Promise<InvoiceResponse>;
}
/**
 * Wrapper over [`lwk_boltz::BoltzSessionBuilder`]
 */
export class BoltzSessionBuilder {
  free(): void;
  [Symbol.dispose](): void;
  /**
   * Create a new BoltzSessionBuilder with the given network
   *
   * This creates a builder with default Esplora client for the network.
   */
  constructor(network: Network, esplora_client: EsploraClient);
  /**
   * Set the timeout for creating swaps
   *
   * If not set, the default timeout of 10 seconds is used.
   */
  createSwapTimeout(timeout_seconds: bigint): BoltzSessionBuilder;
  /**
   * Set the timeout for the advance call
   *
   * If not set, the default timeout of 3 minutes is used.
   */
  timeoutAdvance(timeout_seconds: bigint): BoltzSessionBuilder;
  /**
   * Set the mnemonic for deriving swap keys
   *
   * If not set, a new random mnemonic will be generated.
   */
  mnemonic(mnemonic: Mnemonic): BoltzSessionBuilder;
  /**
   * Set the polling flag
   *
   * If true, the advance call will not await on the websocket connection returning immediately
   * even if there is no update, thus requiring the caller to poll for updates.
   *
   * If true, the timeout_advance will be ignored even if set.
   */
  polling(polling: boolean): BoltzSessionBuilder;
  /**
   * Set the next index to use for deriving keypairs
   *
   * Avoid a call to the boltz API to recover this information.
   *
   * When the mnemonic is not set, this is ignored.
   */
  nextIndexToUse(next_index_to_use: number): BoltzSessionBuilder;
  /**
   * Set the referral id for the BoltzSession
   */
  referralId(referral_id: string): BoltzSessionBuilder;
  /**
   * Set the Boltz API base URL
   *
   * The caller is responsible for ensuring the provider behind this URL matches the session
   * network passed to the builder.
   *
   * If this is used together with a persistent store on the Rust side, the caller must use a
   * different store per provider. Persisted swap data is not namespaced by provider, so
   * reusing the same store across different `apiUrl` values can mix swaps from different
   * providers.
   */
  apiUrl(api_url: string): BoltzSessionBuilder;
  /**
   * Set the url of the bitcoin electrum client
   */
  bitcoinElectrumClient(bitcoin_electrum_client: string): BoltzSessionBuilder;
  /**
   * Set the random preimages flag
   *
   * The default is false, the preimages will be deterministic and the rescue file will be
   * compatible with the Boltz web app.
   * If true, the preimages will be random potentially allowing concurrent sessions with the same
   * mnemonic, but completing the swap will be possible only with the preimage data. For example
   * the boltz web app will be able only to refund the swap, not to bring it to completion.
   * If true, when serializing the swap data, the preimage will be saved in the data.
   */
  randomPreimages(random_preimages: boolean): BoltzSessionBuilder;
  /**
   * Build the BoltzSession
   */
  build(): Promise<BoltzSession>;
}
/**
 * A built, signed (but not yet broadcast) Bitcoin transaction.
 */
export class BtcPrepared {
  private constructor();
  free(): void;
  [Symbol.dispose](): void;
  /**
   * Raw transaction hex, ready to broadcast.
   */
  readonly hex: string;
  /**
   * The transaction id.
   */
  readonly txid: string;
  /**
   * Fee paid, in sats.
   */
  readonly feeSats: bigint;
  /**
   * Virtual size (vbytes) of the signed transaction.
   */
  readonly vsize: bigint;
  /**
   * Number of inputs selected.
   */
  readonly inputs: number;
}
/**
 * The result of a gap-limit scan of the Bitcoin keychain.
 */
export class BtcScan {
  private constructor();
  free(): void;
  [Symbol.dispose](): void;
  /**
   * Confirmed + mempool balance, in sats.
   */
  readonly balanceSats: bigint;
  /**
   * Next unused external index (receive normally reuses the shared address).
   */
  readonly externalNext: number;
  /**
   * Next change index to use for a new transaction.
   */
  readonly changeNext: number;
}
/**
 * The Bitcoin parent-chain (testnet4) wallet served by a same-origin esplora
 * (`/testnet4/api`). Holds no secret: the recovery phrase is passed per signing
 * call (the web wallet keeps it as it does for the Sequentia signer).
 */
export class BtcWallet {
  free(): void;
  [Symbol.dispose](): void;
  /**
   * A testnet4 BTC wallet served by `t4_api` (e.g. same-origin `/testnet4/api`).
   */
  constructor(t4_api: string);
  /**
   * The `tb1` address at `index` (external/internal). Normal receive reuses the
   * shared Sequentia address; this is for BTC-specific flows + alignment checks.
   */
  address(mnemonic: string, internal: boolean, index: number): string;
  /**
   * Gap-scan the keychain; returns the testnet4 balance + next indices.
   */
  scan(mnemonic: string): Promise<BtcScan>;
  /**
   * Build + sign a P2WPKH send (NOT broadcast). `amount` is sats, `feeRate` is
   * sat/vB; the wallet rescans so the UTXO set + change index are current.
   */
  prepare(mnemonic: string, dest: string, amount: bigint, fee_rate: number): Promise<BtcPrepared>;
  /**
   * Broadcast a signed transaction hex to testnet4; returns the txid.
   */
  broadcast(tx_hex: string): Promise<string>;
}
/**
 * A contract defining metadata of an asset such the name and the ticker
 */
export class Contract {
  free(): void;
  [Symbol.dispose](): void;
  /**
   * Creates a `Contract`
   */
  constructor(domain: string, issuer_pubkey: string, name: string, precision: number, ticker: string, version: number);
  /**
   * Return the string representation of the contract.
   */
  toString(): string;
  /**
   * Return the domain of the issuer of the contract.
   */
  domain(): string;
  /**
   * Make a copy of the contract.
   *
   * This is needed to pass it to a function that requires a `Contract` (without borrowing)
   * but you need the same contract after that call.
   */
  clone(): Contract;
}
/**
 * A contract spend checked under the five-point rule, with the summary the
 * wallet shows before it signs.
 */
export class ContractApproval {
  private constructor();
  free(): void;
  [Symbol.dispose](): void;
  /**
   * Checks `spend` for `signer`: the template is on the wallet's list
   * (`viewJson.known`), the output was recomputed and is the coin's, the
   * chain's locks have passed, the key is the wallet's contract key the
   * path names (`viewJson.key_path`, by default `0/0` under
   * `m/8383h/{coin}h/0h`), and the program accepts the final transaction.
   * `viewJson` may also carry the registry's name for the template
   * (`registry: {name, version}`) and asset labels
   * (`assets: {"<id>": {ticker, precision}}`). Throws the first rule that fails.
   */
  static prepare(spend: ContractSpend, signer: Signer, view_json: string): ContractApproval;
  /**
   * What the wallet shows, as JSON: the template (by registry name, else
   * its root), the path, the parameters by role, the wallet's balance
   * change in every asset, the contract's, payments, the fee, the checks,
   * and the `digest` that `Signer.signContractSpend` takes back.
   */
  summary(): string;
  /**
   * The digest of the summary.
   */
  digest(): string;
}
/**
 * An instance of a template: its output, recomputed by the engine.
 */
export class ContractInstance {
  free(): void;
  [Symbol.dispose](): void;
  /**
   * Reads an instance record (`{"instance": 1|2, "template_hash", "params",
   * "slots", "genesis"}`) of `template` and recomputes its output.
   */
  constructor(template: ContractTemplate, instance_json: string);
  /**
   * The output script, hex.
   */
  scriptPubkey(): string;
  /**
   * The unblinded address on `network`.
   */
  address(network: Network): string;
  /**
   * The address under a bech32 prefix, as the golden vectors give one per chain.
   */
  addressWithPrefix(hrp: string): string;
  /**
   * Everything the output is made of, as the golden vectors write it:
   * `{leaves, merkle_root, tweak, output_key, output_key_parity, script_pubkey}`.
   */
  derived(): string;
  /**
   * Each spending path and what its spend needs, as JSON.
   */
  paths(): string;
  /**
   * The instance record, as JSON.
   */
  instance(): string;
  /**
   * The template hash of this instance.
   */
  templateHash(): string;
  /**
   * For a faucet drip covenant: the request for a drip of `amount` from
   * the reserve `coinJson` (`{txid, vout, script_pubkey, asset, amount}`,
   * asset in display hex) to `toAddress`, paying `fee` in the reserve's
   * asset. Refuses an amount above the reserve's tier and a fee above the
   * covenant's cap, as its program would.
   */
  planDrip(coin_json: string, to_address: string, amount: bigint, fee: bigint): string;
  /**
   * For a faucet drip covenant: the most a drip may pay from a reserve of `reserve`.
   */
  dripTier(reserve: bigint): bigint;
}
/**
 * The spend of one path of a contract, built from a request and not yet signed.
 */
export class ContractSpend {
  private constructor();
  free(): void;
  [Symbol.dispose](): void;
  /**
   * Builds the spend `requestJson` describes (see `SpendRequest`) on
   * `network`. `walletScriptsJson` lists the wallet's own scripts (hex), so
   * an output to the wallet is told apart from a payment; `chainJson`
   * (`{tip_height, tip_median_time, coin_height, coin_start_median_time,
   * prevouts}`) lets the engine check the spend's locks and every coin the
   * wallet does not hold against the chain's record (`prevouts`, by
   * `txid:vout`: `{script_pubkey, asset, amount}`). `walletCoinsJson` is
   * the wallet's own record of its coins (`ContractSpend.walletCoins`),
   * against which every wallet input the request names is checked.
   * Refuses an output the request mislabels, a confidential output, a
   * missing or second fee, a wallet input the record does not back, a
   * foreign input the chain's record does not back or whose leaf its coin
   * does not commit to, a coin of the same template whose instance names
   * another key or lock, and inputs and outputs that do not balance, each
   * with the reason.
   */
  static build(instance: ContractInstance, network: Network, request_json: string, wallet_scripts_json: string, chain_json?: string | null, wallet_coins_json?: string | null): ContractSpend;
  /**
   * The wallet's own record of its coins, from what `wollet` synced: as
   * JSON, `[{txid, vout, script_pubkey, asset, amount, key_path,
   * confidential}]`, what `build` takes as `walletCoinsJson`.
   */
  static walletCoins(wollet: Wollet): string;
  /**
   * What each input is: `[{index, role, coin, script_pubkey, asset,
   * amount, sequence, ...}]`.
   */
  inputs(): string;
  /**
   * The unsigned transaction, hex.
   */
  unsignedTx(): string;
  /**
   * What each output does: `[{index, role, script_pubkey, asset, amount}]`.
   */
  outputs(): string;
  /**
   * The path being spent and what it needs, as JSON.
   */
  path(): string;
  /**
   * Refuses, with the reason, a spend whose locks the chain would refuse
   * now; otherwise says which locks have passed.
   */
  checkLocks(): string;
}
/**
 * A contract template, checked: the descriptor's every rule, and each
 * program compiled with the pinned compiler to the root the descriptor gives.
 */
export class ContractTemplate {
  free(): void;
  [Symbol.dispose](): void;
  /**
   * Reads `descriptorJson` with the resolved source of each program,
   * `sourcesJson` = `{"<source name>": "<text>"}` (what `seqc expand`
   * prints, the text `source_sha256` hashes). Throws the reason a
   * descriptor or a source is refused.
   */
  constructor(descriptor_json: string, sources_json: string);
  /**
   * The templates this kit carries: `[{hash, name, version, summary}]` as JSON.
   */
  static knownList(): string;
  /**
   * A template this kit carries, by hash.
   */
  static known(hash: string): ContractTemplate;
  /**
   * A carried template's descriptor text, for a registry or a page to show.
   */
  static knownDescriptor(hash: string): string;
  /**
   * The template hash: the template's identity.
   */
  hash(): string;
  /**
   * The name the template gives itself. Only a registry vouches for a name.
   */
  selfName(): string;
  /**
   * The template's version.
   */
  version(): bigint;
  /**
   * One sentence a wallet can show.
   */
  summary(): string;
  /**
   * Parameters, slots, paths (with what each needs) and leaves, as JSON.
   */
  describe(): string;
}
export class CurrencyCode {
  free(): void;
  [Symbol.dispose](): void;
  constructor(code: string);
  name(): string;
  alpha3(): string;
  exp(): number;
}
/**
 * A blockchain backend implementation based on the
 * [esplora HTTP API](https://github.com/blockstream/esplora/blob/master/API.md).
 * But can also use the [waterfalls](https://github.com/RCasatta/waterfalls)
 * endpoint to speed up the scan if supported by the server.
 */
export class EsploraClient {
  free(): void;
  [Symbol.dispose](): void;
  /**
   * Creates an Esplora client with the given options
   */
  constructor(network: Network, url: string, waterfalls: boolean, concurrency: number, utxo_only: boolean);
  /**
   * Bound each request of this client to `seconds`: past it the request is aborted and fails
   * with a timeout error. Without this call each request is bounded to 60 seconds. 0 is
   * refused: it would fail every request. Call it before using the client: the client is made
   * again with the new bound.
   */
  setRequestTimeout(seconds: number): void;
  /**
   * Scan the blockchain for the scripts generated by a watch-only wallet
   *
   * This method scans both external and internal address chains, stopping after finding
   * 20 consecutive unused addresses (the gap limit) as recommended by
   * [BIP44](https://github.com/bitcoin/bips/blob/master/bip-0044.mediawiki#address-gap-limit).
   *
   * Returns `Some(Update)` if any changes were found during scanning, or `None` if no changes
   * were detected.
   *
   * To scan beyond the gap limit use `full_scan_to_index()` instead.
   */
  fullScan(wollet: Wollet): Promise<Update | undefined>;
  /**
   * Scan the blockchain for the scripts generated by a watch-only wallet up to a specified derivation index
   *
   * While `full_scan()` stops after finding 20 consecutive unused addresses (the gap limit),
   * this method will scan at least up to the given derivation index. This is useful to prevent
   * missing funds in cases where outputs exist beyond the gap limit.
   *
   * Will scan both external and internal address chains up to the given index for maximum safety,
   * even though internal addresses may not need such deep scanning.
   *
   * If transactions are found beyond the gap limit during this scan, subsequent calls to
   * `full_scan()` will automatically scan up to the highest used index, preventing any
   * previously-found transactions from being missed.
   *
   * See `full_scan_to_index()` for a blocking version of this method.
   */
  fullScanToIndex(wollet: Wollet, index: number): Promise<Update | undefined>;
  /**
   * Broadcast a transaction to the network so that a miner can include it in a block.
   */
  broadcastTx(tx: Transaction): Promise<Txid>;
  /**
   * Broadcast a PSET by extracting the transaction from the PSET and broadcasting it.
   */
  broadcast(pset: Pset): Promise<Txid>;
  /**
   * Set the waterfalls server recipient key. This is used to encrypt the descriptor when calling the waterfalls endpoint.
   */
  setWaterfallsServerRecipient(recipient: string): Promise<void>;
  /**
   * Return the descriptor string to use with Waterfalls descriptor endpoints.
   *
   * This is a temporary API exposed to let callers use Waterfalls subscription
   * endpoints directly. It may be removed once subscription support is
   * implemented in LWK.
   *
   * The returned descriptor has key origin information stripped and is encrypted
   * for the Waterfalls server recipient unless descriptor encryption has been
   * explicitly disabled on this client.
   */
  waterfallsDescriptor(descriptor: WolletDescriptor): Promise<string>;
  /**
   * Query the last used derivation index for a wallet's descriptor from the waterfalls server.
   *
   * This method queries the waterfalls `/v1/last_used_index` endpoint to get the last used
   * derivation index for both external and internal chains of the wallet's descriptor.
   *
   * Returns `LastUsedIndexResponse` containing the last used indexes and the tip block hash.
   *
   * # Errors
   *
   * Returns an error if this client was not configured with waterfalls support,
   * if the descriptor does not contain a wildcard,
   * or if the descriptor uses ELIP151 blinding.
   */
  lastUsedIndex(descriptor: WolletDescriptor): Promise<LastUsedIndexResponse>;
}
/**
 * Multiple exchange rates against BTC provided from various sources
 */
export class ExchangeRates {
  private constructor();
  free(): void;
  [Symbol.dispose](): void;
  /**
   * Get the median exchange rate
   */
  median(): number;
  /**
   * Get the individual exchange rates as a JSON array
   *
   * Each rate contains: rate, currency, source, and timestamp
   */
  results(): any;
  /**
   * Get the number of sources that provided rates
   */
  resultsCount(): number;
  /**
   * Serialize the entire response to JSON string
   */
  serialize(): string;
}
/**
 * An external UTXO, owned by another wallet.
 */
export class ExternalUtxo {
  free(): void;
  [Symbol.dispose](): void;
  /**
   * Construct an ExternalUtxo
   */
  constructor(vout: number, tx: Transaction, unblinded: TxOutSecrets, max_weight_to_satisfy: number, is_segwit: boolean);
}
/**
 * The total fee paid by the transaction for each asset type.
 */
export class Fees {
  private constructor();
  free(): void;
  [Symbol.dispose](): void;
  /**
   * Returns the fees as a JavaScript `Map` of asset id to amount.
   */
  entries(): any;
  /**
   * Note: the amounts are strings since `JSON.stringify` cannot handle `BigInt`s.
   * Use `entries()` to get the raw data.
   */
  toJSON(): any;
  /**
   * Return the string representation of the fee.
   */
  toString(): string;
}
/**
 * Wrapper over [`lwk_boltz::Invoice`]
 */
export class Invoice {
  private constructor();
  free(): void;
  [Symbol.dispose](): void;
  /**
   * Return a string representation of the invoice
   */
  toString(): string;
  /**
   * Return the invoice amount in whole satoshis
   */
  amountSats(): bigint;
  /**
   * Return true if this is a BOLT11 invoice
   */
  isBolt11(): boolean;
  /**
   * Return true if this is a BOLT12 invoice
   */
  isBolt12(): boolean;
  /**
   * Return the BOLT11 invoice string if this is a BOLT11 invoice
   */
  bolt11Invoice(): string | undefined;
  /**
   * Return the BOLT12 invoice string if this is a BOLT12 invoice
   */
  bolt12Invoice(): string | undefined;
}
/**
 * Wrapper over [`lwk_boltz::InvoiceResponse`]
 */
export class InvoiceResponse {
  private constructor();
  free(): void;
  [Symbol.dispose](): void;
  /**
   * Serialize the response to JSON string for JS interop
   */
  serialize(): string;
  /**
   * Return the bolt11 invoice string
   */
  bolt11Invoice(): string;
  swapId(): string;
  /**
   * The fee of the swap provider
   *
   * It is equal to the amount of the invoice minus the amount of the onchain transaction.
   * Does not include the fee of the onchain transaction.
   */
  fee(): bigint | undefined;
  /**
   * Complete the payment by advancing through the swap states until completion or failure
   * Consumes self as the inner method does
   */
  completePay(): Promise<boolean>;
}
/**
 * The details of an issuance or reissuance.
 */
export class Issuance {
  private constructor();
  free(): void;
  [Symbol.dispose](): void;
  /**
   * Return the asset id or None if it's a null issuance
   */
  asset(): AssetId | undefined;
  /**
   * Return the token id or None if it's a null issuance
   */
  token(): AssetId | undefined;
  /**
   * Return the previous output index or None if it's a null issuance
   */
  prevVout(): number | undefined;
  /**
   * Return the previous transaction id or None if it's a null issuance
   */
  prevTxid(): Txid | undefined;
  /**
   * Return true if this is effectively an issuance
   */
  isIssuance(): boolean;
  /**
   * Return true if this is effectively a reissuance
   */
  isReissuance(): boolean;
}
/**
 * A bridge that connects a [`JsStorage`] to [`lwk_common::Store`].
 */
export class JsStoreLink {
  free(): void;
  [Symbol.dispose](): void;
  /**
   * Create a new `JsStoreLink` from a JavaScript storage object.
   *
   * The JS object must have `get(key)`, `put(key, value)`, `remove(key)`,
   * and `isPersisted()` methods.
   */
  constructor(storage: any);
}
/**
 * Test helper to verify Rust can read/write through a JS store.
 */
export class JsTestStore {
  free(): void;
  [Symbol.dispose](): void;
  /**
   * Create a new test helper wrapping the given JS storage.
   */
  constructor(storage: any);
  /**
   * Write a key-value pair to the store.
   */
  write(key: string, value: Uint8Array): void;
  /**
   * Read a value from the store.
   */
  read(key: string): Uint8Array | undefined;
  /**
   * Remove a key from the store.
   */
  remove(key: string): void;
}
/**
 * Response from the last_used_index endpoint
 *
 * Returns the highest derivation index that has been used (has transaction history)
 * for both external and internal chains. This is useful for quickly determining
 * the next unused address without downloading full transaction history.
 */
export class LastUsedIndexResponse {
  private constructor();
  free(): void;
  [Symbol.dispose](): void;
  /**
   * Last used index on the external (receive) chain, or undefined if no addresses have been used.
   */
  readonly external: number | undefined;
  /**
   * Last used index on the internal (change) chain, or undefined if no addresses have been used.
   */
  readonly internal: number | undefined;
  /**
   * Current blockchain tip hash for reference.
   */
  readonly tip: string | undefined;
}
/**
 * Wrapper over [`lwk_boltz::LightningPayment`]
 */
export class LightningPayment {
  free(): void;
  [Symbol.dispose](): void;
  /**
   * Create a LightningPayment from a bolt11 invoice string or a bolt12 offer
   */
  constructor(invoice: string);
  /**
   * Return a string representation of the LightningPayment
   */
  toString(): string;
  /**
   * Return a QR code image uri for the LightningPayment
   */
  toUriQr(pixel_per_module?: number | null): string;
}
/**
 * A struct representing a magic routing hint, with details on how to pay directly without using Boltz
 */
export class MagicRoutingHint {
  private constructor();
  free(): void;
  [Symbol.dispose](): void;
  /**
   * The address to pay directly to
   */
  address(): string;
  /**
   * The amount to pay directly to
   */
  amount(): bigint;
  /**
   * The URI to pay directly to
   */
  uri(): string;
}
/**
 * A mnemonic secret code used as a master secret for a bip39 wallet.
 *
 * Supported number of words are 12, 15, 18, 21, and 24.
 */
export class Mnemonic {
  free(): void;
  [Symbol.dispose](): void;
  /**
   * Creates a Mnemonic
   */
  constructor(s: string);
  /**
   * Return the string representation of the Mnemonic.
   * This representation can be used to recreate the Mnemonic via `new()`
   *
   * Note this is secret information, do not log it.
   */
  toString(): string;
  /**
   * Creates a Mnemonic from entropy, at least 16 bytes are needed.
   */
  static fromEntropy(b: Uint8Array): Mnemonic;
  /**
   * Creates a random Mnemonic of given words (12,15,18,21,24)
   */
  static fromRandom(word_count: number): Mnemonic;
}
/**
 * The network of the elements blockchain such as mainnet, testnet or regtest.
 */
export class Network {
  private constructor();
  free(): void;
  [Symbol.dispose](): void;
  /**
   * Creates a mainnet `Network``
   */
  static mainnet(): Network;
  /**
   * Creates a testnet `Network``
   */
  static testnet(): Network;
  /**
   * Creates the Sequentia testnet `Network`
   */
  static sequentiaTestnet(): Network;
  /**
   * Creates a regtest `Network` with Liquid's regtest genesis hash. A
   * Sequentia custom chain has a genesis of its own, which anything signed
   * for one chain names: use [`Self::regtest_with_genesis`] for it. The kit
   * refuses to sign a stake statement for this network.
   */
  static regtest(policy_asset: AssetId): Network;
  /**
   * Creates a regtest `Network` whose chain has the genesis hash
   * `genesisHash` (display hex), as a regtest or custom chain started with
   * its own parameters does. The genesis hash is what binds a signature to
   * a chain, so a signer for such a chain needs it.
   */
  static regtestWithGenesis(policy_asset: AssetId, genesis_hash: string): Network;
  /**
   * Creates the default regtest `Network` with the policy asset `5ac9f65c0efcc4775e0baec4ec03abdde22473cd3cf33c0419ca290e0751b225`
   * and Liquid's regtest genesis hash. As with [`Self::regtest`], the kit
   * refuses to sign a stake statement for it.
   */
  static regtestDefault(): Network;
  /**
   * Return the default esplora client for this network
   */
  defaultEsploraClient(): EsploraClient;
  /**
   * Return true if the network is a mainnet network
   */
  isMainnet(): boolean;
  /**
   * Return true if the network is a testnet network
   */
  isTestnet(): boolean;
  /**
   * Return true if the network is a regtest network.
   *
   * NOTE: Sequentia is modelled as a custom Elements network, so this returns
   * true for Sequentia too — use [`Self::is_sequentia`] to distinguish it.
   */
  isRegtest(): boolean;
  /**
   * Return true if the network is Sequentia (testnet or, later, mainnet).
   * Consumers should use this rather than `isRegtest()`, which is true for
   * Sequentia by construction (it is a custom Elements network).
   */
  isSequentia(): boolean;
  /**
   * Return a string representation of the network, like "liquid", "liquid-testnet" or "liquid-regtest"
   */
  toString(): string;
  /**
   * Return the policy asset for this network
   */
  policyAsset(): AssetId;
  /**
   * Return the genesis block hash for this network as hex string.
   */
  genesisBlockHash(): string;
  /**
   * Return the transaction builder for this network
   */
  txBuilder(): TxBuilder;
  /**
   * Return the default explorer URL for this network
   */
  defaultExplorerUrl(): string;
}
/**
 * A typed OpenAMP client (SWK-3), mirroring the [`crate::Amp2`] wrapper shape over
 * `lwk_wollet::openamp::OpenampClient`. All calls are async and return plain JS
 * objects.
 */
export class Openamp {
  free(): void;
  [Symbol.dispose](): void;
  /**
   * Create a client for a base URL, for example
   * `https://sequentiatestnet.com/openamp` or `location.origin + "/openamp"`.
   */
  constructor(base_url: string);
  /**
   * Compute the local AID for a set of pubkeys (spec 0.2). Sync; no network.
   */
  computeLocalAid(pubkeys: any): string;
  /**
   * Register (idempotent) a set of pubkeys and return the AID, ASSERTING the
   * server AID equals the locally computed one (spec 1.3). Errors on mismatch.
   */
  registerUser(pubkeys: any): Promise<string>;
  /**
   * Fetch a user record `{aid, pubkeys, categories, frozen}` (defaults applied).
   */
  getUser(aid: string): Promise<any>;
  /**
   * Fetch the per-asset enclave deposit address.
   */
  enclaveAddress(aid: string, asset: string): Promise<any>;
  /**
   * Fetch the confirmed enclave balance for one asset.
   */
  balance(aid: string, asset: string): Promise<any>;
  /**
   * Fetch the full asset record (rules + contract with the openamp block).
   */
  assetInfo(asset: string): Promise<any>;
  /**
   * Fetch all asset records.
   */
  assets(): Promise<any>;
  /**
   * Create a hosted-transfer draft (spec 1.6). `atoms` is a JS number (u64);
   * it is sent as a JSON NUMBER, never a string (WW-8 / spec 0.4(5)).
   */
  createTransfer(asset: string, sender_aid: string, recipient_aid: string, atoms: bigint, fee_mode: string): Promise<any>;
  /**
   * Complete a hosted transfer with signatures keyed by decimal input index
   * (spec 1.6). `sigs` is a JS object `{"0":"<128hex>", ...}`. Returns `{txid}`;
   * a 403 refusal reason and a 404 (expired draft) surface in the error string.
   */
  completeTransfer(id: string, sigs: any): Promise<any>;
  /**
   * Fetch the transparency log.
   */
  log(): Promise<any>;
}
/**
 * An optional wallet transaction output. Could be None when it's not possible to unblind.
 * It seems required by wasm_bindgen because we can't return `Vec<Option<WalletTxOut>>`
 */
export class OptionWalletTxOut {
  private constructor();
  free(): void;
  [Symbol.dispose](): void;
  /**
   * Return a copy of the WalletTxOut if it exists, otherwise None
   */
  get(): WalletTxOut | undefined;
}
/**
 * A reference to a transaction output
 */
export class OutPoint {
  free(): void;
  [Symbol.dispose](): void;
  /**
   * Creates an `OutPoint` from a string representation.
   */
  constructor(s: string);
  /**
   * Creates an `OutPoint` from a transaction ID and output index.
   */
  static fromParts(txid: Txid, vout: number): OutPoint;
  /**
   * Return the transaction identifier.
   */
  txid(): Txid;
  /**
   * Return the output index.
   */
  vout(): number;
}
/**
 * POS (Point of Sale) configuration for encoding/decoding
 */
export class PosConfig {
  free(): void;
  [Symbol.dispose](): void;
  /**
   * Create a new POS configuration
   */
  constructor(descriptor: WolletDescriptor, currency: CurrencyCode);
  /**
   * Create a POS configuration with all options
   */
  static withOptions(descriptor: WolletDescriptor, currency: CurrencyCode, show_gear?: boolean | null, show_description?: boolean | null): PosConfig;
  /**
   * Decode a POS configuration from a URL-safe base64 encoded string
   */
  static decode(encoded: string): PosConfig;
  /**
   * Encode the POS configuration to a URL-safe base64 string
   */
  encode(): string;
  /**
   * Return a string representation of the POS configuration
   */
  toString(): string;
  /**
   * Get the wallet descriptor
   */
  readonly descriptor: WolletDescriptor;
  /**
   * Get the currency code
   */
  readonly currency: CurrencyCode;
  /**
   * Get whether to show the gear/settings button
   */
  readonly showGear: boolean | undefined;
  /**
   * Get whether to show the description/note field
   */
  readonly showDescription: boolean | undefined;
}
/**
 * Helper to convert satoshi values of an asset to the value with the given precision and viceversa.
 *
 * For example 100 satoshi with precision 2 is "1.00"
 */
export class Precision {
  free(): void;
  [Symbol.dispose](): void;
  /**
   * Create a new Precision, useful to encode e decode values for assets with precision.
   * erroring if the given precision is greater than the allowed maximum (8)
   */
  constructor(precision: number);
  /**
   * Convert the given satoshi value to the formatted value according to our precision
   *
   * For example 100 satoshi with precision 2 is "1.00"
   */
  satsToString(sats: bigint): string;
  /**
   * Convert the given string with precision to satoshi units.
   *
   * For example the string "1.00" of an asset with precision 2 is 100 satoshi.
   */
  stringToSats(sats: string): bigint;
}
export class PreparePayResponse {
  private constructor();
  free(): void;
  [Symbol.dispose](): void;
  /**
   * Serialize the response to JSON string for JS interop
   */
  serialize(): string;
  swapId(): string;
  uri(): string;
  uriAddress(): Address;
  uriAmount(): bigint;
  /**
   * The fee of the swap provider
   *
   * It is equal to the amount requested onchain minus the amount of the bolt11 invoice
   * Does not include the fee of the onchain transaction.
   */
  fee(): bigint | undefined;
  completePay(): Promise<boolean>;
}
/**
 * Wrapper over [`lwk_wollet::PricesFetcher`]
 */
export class PricesFetcher {
  free(): void;
  [Symbol.dispose](): void;
  /**
   * Create a new PricesFetcher with default settings
   */
  constructor();
  /**
   * Fetch exchange rates for the given currency (e.g., "USD", "EUR", "CHF")
   *
   * Returns an ExchangeRates object containing rates from multiple sources and the median
   */
  rates(currency: CurrencyCode): Promise<ExchangeRates>;
}
/**
 * Wrapper over [`lwk_wollet::PricesFetcherBuilder`]
 */
export class PricesFetcherBuilder {
  private constructor();
  free(): void;
  [Symbol.dispose](): void;
}
/**
 * Partially Signed Elements Transaction
 */
export class Pset {
  free(): void;
  [Symbol.dispose](): void;
  /**
   * Creates a `Pset` from its base64 string representation.
   */
  constructor(base64: string);
  /**
   * Return a base64 string representation of the Pset.
   * The string can be used to re-create the Pset via `new()`
   */
  toString(): string;
  /**
   * Extract the Transaction from a Pset by filling in
   * the available signature information in place.
   */
  extractTx(): Transaction;
  /**
   * Get the unique id of the PSET as defined by [BIP-370](https://github.com/bitcoin/bips/blob/master/bip-0370.mediawiki#unique-identification)
   *
   * The unique id is the txid of the PSET with sequence numbers of inputs set to 0
   */
  uniqueId(): Txid;
  /**
   * Attempt to merge with another `Pset`.
   */
  combine(other: Pset): void;
  /**
   * Return a copy of the inputs of this PSET
   */
  inputs(): PsetInput[];
  /**
   * Return a copy of the outputs of this PSET
   */
  outputs(): PsetOutput[];
  /**
   * Add wallet details to this PSET in place
   */
  addDetails(wollet: Wollet): void;
}
/**
 * The details regarding balance and amounts in a PSET:
 *
 * - The fee of the transaction in the PSET
 * - The net balance of the assets in the PSET from the point of view of the wallet
 * - The outputs going out of the wallet
 */
export class PsetBalance {
  private constructor();
  free(): void;
  [Symbol.dispose](): void;
  /**
   * Fee paid by this transaction.
   *
   * Warning: if there are multiple assets paying fees this function can return an incorrect value.
   *
   * Deprecated: use `feesIn(assetId)` or `fees()` instead.
   */
  fee(): bigint;
  /**
   * Fees paid by this transaction.
   */
  fees(): Fees;
  /**
   * The amount of fee with given asset id
   */
  feesIn(asset: AssetId): bigint;
  /**
   * The net balance for every asset with respect of the wallet asking the pset details
   */
  balances(): Balance;
  recipients(): Recipient[];
}
/**
 * The details of a Partially Signed Elements Transaction:
 *
 * - the net balance from the point of view of the wallet
 * - the available and missing signatures for each input
 * - for issuances and reissuances transactions contains the issuance or reissuance details
 */
export class PsetDetails {
  private constructor();
  free(): void;
  [Symbol.dispose](): void;
  /**
   * Return the balance of the PSET from the point of view of the wallet
   * that generated this via `psetDetails()`
   */
  balance(): PsetBalance;
  /**
   * For each input existing or missing signatures
   */
  signatures(): PsetSignatures[];
  /**
   * Set of fingerprints for which the PSET is missing a signature
   */
  fingerprintsMissing(): string[];
  /**
   * List of fingerprints for which the PSET has a signature
   */
  fingerprintsHas(): string[];
  /**
   * Return an element for every input that could possibly be a issuance or a reissuance
   */
  inputsIssuances(): Issuance[];
}
/**
 * PSET input
 */
export class PsetInput {
  private constructor();
  free(): void;
  [Symbol.dispose](): void;
  /**
   * Prevout TXID of the input
   */
  previousTxid(): Txid;
  /**
   * Prevout vout of the input
   */
  previousVout(): number;
  /**
   * Prevout scriptpubkey of the input
   */
  previousScriptPubkey(): Script | undefined;
  /**
   * Redeem script of the input
   */
  redeemScript(): Script | undefined;
  /**
   * If the input has an issuance, the asset id
   */
  issuanceAsset(): AssetId | undefined;
  /**
   * If the input has an issuance, the token id
   */
  issuanceToken(): AssetId | undefined;
  /**
   * If the input has a (re)issuance, the issuance object
   */
  issuance(): Issuance | undefined;
  /**
   * Input sighash
   */
  sighash(): number;
  /**
   * If the input has an issuance, returns [asset_id, token_id].
   * Returns undefined if the input has no issuance.
   */
  issuanceIds(): AssetId[] | undefined;
}
/**
 * PSET output
 */
export class PsetOutput {
  private constructor();
  free(): void;
  [Symbol.dispose](): void;
  /**
   * Get the script pubkey
   */
  scriptPubkey(): Script;
  /**
   * Get the explicit amount, if set
   */
  amount(): bigint | undefined;
  /**
   * Get the explicit asset ID, if set
   */
  asset(): AssetId | undefined;
  /**
   * Get the blinder index, if set
   */
  blinderIndex(): number | undefined;
}
/**
 * The details of the signatures in a PSET, divided in available and missing signatures.
 */
export class PsetSignatures {
  private constructor();
  free(): void;
  [Symbol.dispose](): void;
  /**
   * Returns `Vec<(PublicKey, KeySource)>`
   */
  hasSignature(): any;
  missingSignature(): any;
}
/**
 * Recipient of a PSET, in other words outputs that doesn't belong to the wallet
 */
export class Recipient {
  private constructor();
  free(): void;
  [Symbol.dispose](): void;
  asset(): AssetId | undefined;
  value(): bigint | undefined;
  address(): Address | undefined;
  vout(): number;
}
/**
 * A Registry, a repository to store and retrieve asset metadata, like the name or the ticker of an asset.
 */
export class Registry {
  private constructor();
  free(): void;
  [Symbol.dispose](): void;
  /**
   * Create a new registry cache specifying the URL of the registry,
   * fetch the assets metadata identified by the given asset ids and cache them for later local retrieval.
   * Use `default_for_network()` to get the default registry for the given network.
   */
  static new(url: string, asset_ids: AssetIds): Promise<Registry>;
  /**
   * Return the default registry for the given network,
   * fetch the assets metadata identified by the given asset ids and cache them for later local retrieval.
   * Use `new()` to specify a custom URL
   */
  static defaultForNetwork(network: Network, asset_ids: AssetIds): Promise<Registry>;
  /**
   * Create a new registry cache, using only the hardcoded assets.
   *
   * Hardcoded assets are the policy assets (LBTC, tLBTC, rLBTC) and the USDT asset on mainnet.
   */
  static defaultHardcodedForNetwork(network: Network): Registry;
  /**
   * Fetch the contract and the issuance transaction of the given asset id from the registry
   */
  fetchWithTx(asset_id: AssetId, client: EsploraClient): Promise<AssetMeta>;
  /**
   * Post a contract to the registry for registration.
   */
  post(data: RegistryPost): Promise<void>;
  /**
   * Return the asset metadata related to the given asset id if it exists in this registry.
   */
  get(asset_id: AssetId): RegistryData | undefined;
  /**
   * Return the asset metadata related to the given token id,
   * in other words `token_id` is the reissuance token of the returned asset
   */
  getAssetOfToken(token_id: AssetId): RegistryData | undefined;
  /**
   * Add the contracts information of the assets used in the Pset
   * if available in this registry.
   * Without the contract information, the partially signed transaction
   * is valid but will not show asset information when signed with an hardware wallet.
   */
  addContracts(pset: Pset): Pset;
}
export class RegistryData {
  private constructor();
  free(): void;
  [Symbol.dispose](): void;
  precision(): number;
  ticker(): string;
  name(): string;
  domain(): string;
}
/**
 * The data to post to the registry to publish a contract for an asset id
 */
export class RegistryPost {
  free(): void;
  [Symbol.dispose](): void;
  /**
   * Create a new registry post object to be used to publish a contract for an asset id in the registry.
   */
  constructor(contract: Contract, asset_id: AssetId);
  /**
   * Return a string representation of the registry post (mostly for debugging).
   */
  toString(): string;
}
/**
 * An Elements (Liquid) script
 */
export class Script {
  free(): void;
  [Symbol.dispose](): void;
  /**
   * Creates a `Script` from its hex string representation.
   */
  constructor(s: string);
  /**
   * Creates an empty `Script`.
   */
  static empty(): Script;
  /**
   * Return the consensus encoded bytes of the script.
   */
  bytes(): Uint8Array;
  /**
   * Returns SHA256 of the script's consensus bytes.
   *
   * Returns an equivalent value to the `jet::input_script_hash(index)`/`jet::output_script_hash(index)`.
   */
  jet_sha256_hex(): string;
  /**
   * Return the string of the script showing op codes and their arguments.
   *
   * For example: "OP_DUP OP_HASH160 OP_PUSHBYTES_20 088ac47276d105b91cf9aa27a00112421dd5f23c OP_EQUALVERIFY OP_CHECKSIG"
   */
  asm(): string;
  /**
   * Creates an OP_RETURN script with the given data.
   */
  static newOpReturn(data: Uint8Array): Script;
  /**
   * Returns true if the script is provably unspendable.
   *
   * A script is provably unspendable if it starts with OP_RETURN or is larger
   * than the maximum script size.
   */
  isProvablyUnspendable(): boolean;
  /**
   * Returns true if this script_pubkey is provably SegWit.
   *
   * This checks if the script_pubkey is provably SegWit based on the
   * script_pubkey itself and an optional redeem_script.
   */
  isProvablySegwit(redeem_script?: Script | null): boolean;
  /**
   * Return the string representation of the script (hex encoding of its consensus encoded bytes).
   * This representation can be used to recreate the script via `new()`
   */
  toString(): string;
}
/**
 * A Software signer.
 */
export class Signer {
  free(): void;
  [Symbol.dispose](): void;
  /**
   * Derive the taker's dedicated Sequentia cross-chain HTLC claim keypair at m/3/0.
   *
   * Deterministic and recoverable from the wallet seed (distinct from staking's
   * m/2/0). Returns `{ public_key, secret_hex }`: give `public_key` to the daemon
   * as the Sequentia claim pubkey in `ProposeXchainSwap`, and pass `secret_hex` to
   * [`buildSeqHtlcClaimTx`] to sign the claim. The matching BTC-refund pubkey the
   * daemon also needs is produced by the wallet's BTC side (`btc.js`).
   */
  htlcKeypair(): any;
  /**
   * Creates a `Signer`
   */
  constructor(mnemonic: Mnemonic, network: Network);
  /**
   * Creates a `Signer` from an Electrum seed phrase (Electrum 2.0 and later), with its
   * optional passphrase ("seed extension").
   *
   * Accepts `standard` and `segwit` seeds; 2FA seeds are refused. The signer holds no
   * BIP39 mnemonic, and its single-sig descriptor follows the Electrum account: see
   * [`Self::wpkh_slip77_descriptor`].
   */
  static fromElectrumSeed(phrase: string, passphrase: string, network: Network): Signer;
  /**
   * The Electrum seed type `phrase` declares: "standard", "segwit", "2fa" or
   * "2fa_segwit", or undefined when it is not an Electrum seed (Electrum 1.x seeds
   * are not recognised). A phrase can be both a valid BIP39 mnemonic and an Electrum
   * seed; telling them apart is the caller's choice.
   */
  static electrumSeedType(phrase: string): string | undefined;
  /**
   * The 64-byte BIP32 seed (hex) of an Electrum phrase and passphrase, for code
   * outside this signer that derives keys from the same master key
   */
  static electrumSeedHex(phrase: string, passphrase: string): string;
  /**
   * Sign and consume the given PSET, returning the signed one
   */
  sign(pset: Pset): Pset;
  /**
   * Sign a PSET someone else built, as `Wollet.signingScope` showed it: every key origin on
   * it is taken off, the scope is read again and must give `shownDigest`, the wallet's own
   * origins are added, and exactly the coins the scope names are signed, each with the hash
   * type the scope allowed. Nothing is signed otherwise: the error's message is JSON,
   * `{ refusal: { code, ... } }` as `Wollet.signingScope` gives it, or `code`
   * `digest-mismatch` (the PSET no longer gives the reading shown) or `not-all-signed`.
   * Returns the PSET with no key origin left on it, neither finalized nor broadcast.
   */
  signScoped(wollet: Wollet, pset: Pset, allow_sighash: string[], shown_digest: string): Pset;
  /**
   * Sign a PSET this wallet built itself: only the inputs that spend the wallet's unspent
   * coins, each one's witness utxo being the wallet's stored output
   * (`lwk_wollet::Wollet::own_inputs`), with `all` (or `default`) and the types listed in
   * `allowSighash`. Refuses, signing nothing, any other type on those inputs, and every
   * `none`; the error's message is JSON as for `signScoped`.
   */
  signOwn(wollet: Wollet, pset: Pset, allow_sighash: string[]): Pset;
  /**
   * Sign a message with the master key, return the signature as a base64 string
   */
  signMessage(message: string): string;
  /**
   * Return the witness public key hash, slip77 descriptor of this signer
   *
   * The account is BIP84 (`m/84'/coin'/0'`) for a mnemonic signer and `m/0'` for an
   * Electrum `segwit` one. An Electrum `standard` seed has p2pkh addresses, which
   * this descriptor cannot express, so it is refused.
   */
  wpkhSlip77Descriptor(): WolletDescriptor;
  /**
   * Return the extended public key of the signer
   */
  getMasterXpub(): Xpub;
  /**
   * Return a dedicated Sequentia staking public key (33-byte compressed hex)
   * derived from the master key at m/2/0. The wallet controls the matching
   * private key, so a stake bonded to this key can later be unbonded.
   */
  stakerPublicKey(): string;
  /**
   * Sign a message with the Sequentia STAKING key (m/2/0), in exactly the
   * form [`Self::sign_message`] returns for the master key: a recoverable
   * ECDSA signature over the Bitcoin signed-message digest, base64.
   *
   * This exists so a wallet can prove it controls the key its stake is bonded
   * to without the user copying anything by hand. The stake sits under
   * m/2/0, so a signature from the master key proves control of a DIFFERENT
   * key and says nothing about the stake; anyone verifying has to be able to
   * recover this key specifically.
   *
   * The secret never leaves Rust, as with the OpenAMP identity below.
   */
  signMessageWithStakerKey(message: string): string;
  /**
   * Return keyorigin and xpub of an Electrum `segwit` signer's account, like
   * "[73c5da0a/0h]tpub..."
   */
  electrumKeyoriginXpub(): string;
  /**
   * Return keyorigin and xpub, like "[73c5da0a/84h/1h/0h]tpub..."
   */
  keyoriginXpub(bip: Bip): string;
  /**
   * Return the signer fingerprint
   */
  fingerprint(): string;
  /**
   * Return the mnemonic of the signer; a signer from an Electrum seed has none
   */
  mnemonic(): Mnemonic;
  /**
   * Return the derived BIP85 mnemonic
   */
  derive_bip85_mnemonic(index: number, word_count: number): Mnemonic;
  /**
   * The x-only public key (64 hex) at the BIP32 derivation `path`, such as
   * `"m/6/0"`: the form in which a tapscript leaf names a key.
   */
  xonlyPublicKeyAt(path: string): string;
  /**
   * Sign input `inputIndex` of `txHex` through one leaf of the taproot
   * output it spends, with the key at `path`: a BIP341 script-path
   * signature over the Elements signature hash (the Elements tagged hashes
   * and the genesis hash), at the leaf version the control block carries,
   * with no auxiliary randomness.
   *
   * - `prevoutsHex`: every input's spent output, consensus-serialised hex,
   *   in input order.
   * - `leafScriptHex`, `controlBlockHex`: the leaf and its control block,
   *   as they go in the witness.
   * - `sighashType`: the BIP341 type byte; 0 is `SIGHASH_DEFAULT`.
   * - `genesisHex`: the chain's genesis hash, display hex. It must be the
   *   genesis hash of the network this signer was made for.
   * - `allowSighash`: optional. The signer signs `SIGHASH_DEFAULT` (0) and
   *   `SIGHASH_ALL` (1) only, which cover every input and output. To sign
   *   any other type, name it here: `"none"`, `"single"`,
   *   `"all|anyonecanpay"`, `"none|anyonecanpay"` or
   *   `"single|anyonecanpay"`, and show `tapscriptDescribe` first.
   *
   * Refuses when the control block does not commit the leaf to the output
   * the input spends, when the key at `path` is not checked by a signature
   * opcode in the leaf, when the genesis hash is not this signer's
   * network's, and when the sighash type is neither `SIGHASH_DEFAULT`,
   * `SIGHASH_ALL` nor the one named. Returns the witness signature as hex:
   * 64 bytes for `SIGHASH_DEFAULT`, 65 otherwise.
   */
  signTapscript(path: string, tx_hex: string, input_index: number, prevouts_hex: string[], leaf_script_hex: string, control_block_hex: string, sighash_type: number, genesis_hex: string, allow_sighash?: string | null): string;
  /**
   * Signs a contract spend the wallet has shown: `shownDigest` is the
   * `digest` of the approval's summary as displayed. Refuses any other
   * digest, prepares the spend again and refuses if anything differs, then
   * signs with the contract key when the path takes one, signs the
   * wallet's own inputs with their funding keys, and runs every program
   * against the transaction it returns (hex, ready to broadcast).
   */
  signContractSpend(approval: ContractApproval, shown_digest: string): string;
  /**
   * A statement signed with this wallet's contract key
   * (`m/8383h/{coin}h/0h/0/0`): BIP340 over the tagged hash
   * `sha256(sha256(tag) || sha256(tag) || message)`, as `{signature,
   * xonly}` JSON. It proves the key to a platform that names it in a
   * contract. Reserved tags (`tap…`, `bip340…`, `sequentia/…`, anything
   * with `sighash`) are refused, so the signature cannot stand for a spend.
   */
  contractSignTagged(tag: string, message_hex: string): string;
  /**
   * The genesis hash (display hex) of the network this signer was made for.
   */
  genesisHash(): string;
  /**
   * Sign an Arca message for `OP_CHECKSIGFROMSTACK` with the key at `path`.
   *
   * `message` is the message as its fields (see `csfsDescribe` for the
   * shape) and `digestHex` the 32-byte hash the caller expects to be
   * signed. The signer rebuilds the digest from the fields and refuses when
   * the two differ, so it never signs a hash whose meaning it has not
   * checked. A rebind or a release for another chain than this signer's
   * network is refused.
   *
   * `limits` bounds what a rebind leaves uncommitted, which goes to
   * whoever broadcasts: `{ feeFloorPerKvb }`, the relay floor in atoms of
   * the coin's asset per 1,000 vbytes, gives the specification's fee
   * margin, four times the floor for the spend; `{ maxUncommitted }` sets
   * the ceiling in atoms. Without either, a rebind must commit the whole
   * coin. What is left is reckoned over the transaction's inputs: the
   * coin and the rebind's `otherInputs`; without that field a reassignment
   * (`path: "checkpoint"`), or a rebind whose outputs take more of the
   * coin's asset than it holds, is refused under any limit. Amounts are
   * numbers or decimal strings. A rebind built from the leaf's record is
   * also refused when the key at `path` is not the record's owner key or
   * the coin is not the record's.
   *
   * Returns a 64-byte BIP340 signature as hex, made with no auxiliary
   * randomness.
   */
  signCsfs(path: string, message: any, digest_hex: string, limits: any): string;
  /**
   * The wallet's OpenAMP identity: the x-only pubkey of the m/5/0 key, 64-hex.
   * This is the pubkey registered with openampd (`POST /v1/users`) and the one
   * the local AID is computed from.
   */
  openampXonlyPubkey(): string;
  /**
   * Sign a 32-byte Elements taproot enclave sighash (given as 64-hex) with the
   * m/5/0 key, returning a 128-hex plain (untagged) BIP340 signature (spec
   * 0.4(1)). DETERMINISTIC: aux rand is all-zeros, so the signature matches
   * Ambra byte-for-byte.
   *
   * SAFETY: the caller MUST have recomputed this digest itself from the
   * transaction and prevouts (SWK-6, `enclaveSighash`) and shown the decoded
   * effects; this method never inspects what it signs (spec 0.4(3)). It is only
   * reached by the hosted-send / settlement path, never a deep link.
   */
  openampSignSighash(digest_hex: string): string;
  /**
   * The secret of a swap the buyer pays BTC for (restricted assets traded
   * for on-chain BTC), derived from the m/5/0 key and a per-swap `nonce` (hex,
   * the wallet's swap id): `tagged_hash("openamp-swap-secret-v1", key || nonce)`,
   * returned as 64-hex. Deriving it from the seed means a restored wallet can
   * still claim a swap it had locked bitcoin for. The secret is published on
   * the chain by the claim; a hash of the key does not reveal the key.
   */
  swapSecret(nonce_hex: string): string;
  /**
   * Sign a TAGGED message with the m/5/0 key (spec 0.4(2)): computes
   * `tagged_hash(tag, message) = sha256(sha256(tag)||sha256(tag)||message)` then
   * plain BIP340 over that, returning 128-hex. `message_hex` is the message
   * bytes as hex (the UTF-8 challenge string for `openamp-challenge-v1`, or the
   * 32-byte document hash for `openamp-document-v1`).
   *
   * This surface can NEVER authorize an enclave spend: it has no raw-digest
   * mode, and the tagged hash domain-separates it from any transfer sighash.
   * It refuses every other `openamp-` tag (`check_site_tag`): openampd acts
   * on those (a co-sign request, a trade's expiry), and a site must not be
   * able to obtain one.
   */
  openampSignTagged(tag: string, message_hex: string): string;
  /**
   * Sign a tagged UTF-8 challenge string directly (convenience over
   * [`Self::openamp_sign_tagged`] for the common challenge case): the message is
   * the raw UTF-8 bytes of `challenge` under the `openamp-challenge-v1` tag.
   */
  openampSignChallenge(challenge: string): string;
  /**
   * The key for the leaf whose owner nonce is `ownerNonceHex`:
   * `{ ownerNonce, account, path, key }`, the key x-only hex as the leaf's
   * scripts name it.
   */
  arkLeafKey(account: number, owner_nonce_hex: string): any;
  /**
   * The key for `record`, rebuilt from the owner nonce in it and refused
   * unless it is the record's owner key: how a wallet restored from its
   * mnemonic finds its leaves among the records a server returns.
   */
  arkRestoreKey(account: number, record: string): any;
  /**
   * Derive a BIP86 taproot maker-payout address + its 32-byte `maker_prog`.
   *
   * The covenant FILL leaf pins a v1-taproot maker payout, so a maker placing an
   * order needs a taproot (witness v1) receive address it CONTROLS, and that
   * output key's 32 bytes are the `maker_prog` baked into the order. This derives
   * `m/86'/coin'/0'/0/index` and returns `{ program, spkHex, address, internalKey,
   * path }`. The program uses the ELEMENTS TapTweak, so it matches an `eltr`
   * (BIP86) LWK descriptor: a companion `Wollet` built from that descriptor
   * watches and key-path-spends the credit (see `covenantMakerDescriptor`).
   */
  covenantMakerAddress(network: Network, index: number): any;
  /**
   * The `eltr` (BIP86) taproot descriptor a companion `Wollet` uses to WATCH and
   * key-path-SPEND covenant maker-credit payouts. The wallet's primary descriptor
   * is `wpkh` (BIP84) and does not track taproot receives, so the maker runs this
   * second wollet to see the credits and sweep them. Confidential-blinded (the
   * scriptPubKey is identical to the unblinded payout, so it still matches the
   * explicit credit the covenant pays).
   */
  covenantMakerDescriptor(): WolletDescriptor;
  /**
   * The Electrum seed type of this signer, or undefined if it was made from a mnemonic
   */
  readonly electrumType: string | undefined;
}
/**
 * The taker half of a SeqDEX same-chain swap, ready to POST to the daemon's
 * `/v1/trade/propose` as a `SwapRequest`.
 */
export class SwapRequest {
  private constructor();
  free(): void;
  [Symbol.dispose](): void;
  /**
   * The random swap id (16 hex chars), matching the daemon's `randstr.Hex(8)`.
   */
  id(): string;
  /**
   * Proposer's amount: the amount of `assetP` the taker sends (fee-exclusive).
   */
  amountP(): bigint;
  /**
   * Proposer's asset (display hex): what the taker sends.
   */
  assetP(): string;
  /**
   * Responder's amount: the amount of `assetR` the taker receives.
   */
  amountR(): bigint;
  /**
   * Responder's asset (display hex): what the taker receives.
   */
  assetR(): string;
  /**
   * The unsigned, unblinded PSETv2 (base64).
   */
  transaction(): string;
  /**
   * The taker's revealed input blinders as a JS array of
   * `{ index, asset, amount, asset_blinder, amount_blinder }`.
   */
  unblindedInputs(): any;
  /**
   * The whole SwapRequest as a single JS object matching the daemon's
   * `seqdex.v1.SwapRequest` JSON shape (amounts are JS_STRING in the proto,
   * so they are emitted as strings here for the grpc-gateway).
   */
  toJson(): any;
}
/**
 * Blockchain tip, the highest valid block in the blockchain
 */
export class Tip {
  private constructor();
  free(): void;
  [Symbol.dispose](): void;
  height(): number;
  hash(): string;
  timestamp(): number | undefined;
}
/**
 * A Liquid transaction
 *
 * See `WalletTx` for the transaction as seen from the perspective of the wallet
 * where you can actually see unblinded amounts and tx net-balance.
 */
export class Transaction {
  free(): void;
  [Symbol.dispose](): void;
  /**
   * Creates a `Transaction`
   *
   * Deprecated: use `fromString()` instead.
   */
  constructor(tx_hex: string);
  /**
   * Creates a `Transaction` from hex-encoded consensus bytes.
   */
  static fromString(s: string): Transaction;
  /**
   * Creates a `Transaction` from consensus-encoded bytes.
   */
  static fromBytes(bytes: Uint8Array): Transaction;
  /**
   * Return the transaction identifier.
   */
  txid(): Txid;
  /**
   * Return the consensus encoded bytes of the transaction.
   */
  toBytes(): Uint8Array;
  /**
   * Return the consensus encoded bytes of the transaction.
   *
   * Deprecated: use `toBytes()` instead.
   */
  bytes(): Uint8Array;
  /**
   * Return the fee of the transaction in the given asset.
   * At the moment the only asset that can be used as fee is the policy asset (LBTC for mainnet).
   */
  fee(policy_asset: AssetId): bigint;
  /**
   * The transaction's virtual size in vbytes: its weight divided by four,
   * rounded up, as the node's `decoderawtransaction` reports `vsize` and
   * as fee rates are counted.
   */
  vsize(): number;
  /**
   * The transaction's weight in weight units, as the node's
   * `decoderawtransaction` reports `weight`.
   */
  weight(): number;
  /**
   * Return the hex representation of the transaction. More precisely, they are the consensus encoded bytes of the transaction converted in hex.
   */
  toString(): string;
}
/**
 * A transaction builder
 */
export class TxBuilder {
  free(): void;
  [Symbol.dispose](): void;
  /**
   * Creates a transaction builder
   */
  constructor(network: Network);
  /**
   * Build the transaction
   */
  finish(wollet: Wollet): Pset;
  /**
   * Set the fee rate
   */
  feeRate(fee_rate?: number | null): TxBuilder;
  /**
   * Sequentia: pay the transaction fee in `asset`, any accepted asset, the policy asset
   * included, at the node's published exchange rate (atoms-of-asset per reference unit,
   * scaled by 1e8). The fee rate (`feeRate`) is then in the reference unit.
   */
  feeAsset(asset: AssetId, rate: bigint): TxBuilder;
  /**
   * Select all available L-BTC inputs
   */
  drainLbtcWallet(): TxBuilder;
  /**
   * Sets the address to drain excess L-BTC to
   */
  drainLbtcTo(address: Address): TxBuilder;
  /**
   * Add a recipient receiving L-BTC
   *
   * Errors if address's network is incompatible
   */
  addLbtcRecipient(address: Address, satoshi: bigint): TxBuilder;
  /**
   * Add a recipient receiving the given asset
   *
   * Errors if address's network is incompatible
   */
  addRecipient(address: Address, satoshi: bigint, asset: AssetId): TxBuilder;
  /**
   * Burn satoshi units of the given asset
   */
  addBurn(satoshi: bigint, asset: AssetId): TxBuilder;
  /**
   * Add a data output: `OP_RETURN <data>`, value 0, explicit, in `asset`. `data` is at most
   * 80 bytes, the caller's own; the builder gives them no meaning. The output asks for no
   * coin of `asset`, so naming an asset the transaction already moves (the asset sent, or the
   * fee asset) adds no input and no change. A node's default policy relays one data output
   * per transaction.
   */
  addDataOutput(data: Uint8Array, asset: AssetId): TxBuilder;
  /**
   * Add explicit recipient
   */
  addExplicitRecipient(address: Address, satoshi: bigint, asset: AssetId): TxBuilder;
  /**
   * Add a Sequentia staking output (bond): sends `satoshi` of the Sequence token (SEQ)
   * to the canonical stake script for `staker_pubkey` (33-byte hex)
   * with a `csv` BIP68 relative-timelock. Spending it (unbonding) requires
   * the staker key and csv maturity.
   */
  addStakeOutput(staker_pubkey: string, csv: number, satoshi: bigint): TxBuilder;
  /**
   * Add a Sequentia delegation record: lends this wallet's stake weight to
   * `signer_pubkey` (33-byte hex) while the output stays unspent, WITHOUT
   * moving the staked coins, and without the pool ever being able to spend
   * them. `satoshi` is the record's own small value, which comes back when
   * the record is spent.
   *
   * This creates a FIRST delegation. Moving to a different pool must spend
   * the old record and create the new one in one transaction (consensus
   * permits at most one live record per controller); use
   * `buildDelegationSpendTx` with `rotateTo` for that, and for leaving.
   *
   * The network accepts a record only from a transaction that spends a coin
   * of its controller (from `pos_hardening_height`: 163,000 on the testnet,
   * block 1 on every other chain), which a wallet's own coins are not, and,
   * from the stake-authorization height, carries the controller's signed
   * statement over the record, which this output does not. Create the record
   * with `addRecordAuthorization` and `buildDelegationCreateTx` instead; this
   * output alone is valid only below both heights.
   */
  addDelegationOutput(controller_pubkey: string, signer_pubkey: string, satoshi: bigint): TxBuilder;
  /**
   * Pay `satoshi` of the Sequence token (SEQ), unblinded, to the `P2WPKH` of
   * `pubkey` (33-byte hex, normally `Signer.stakerPublicKey()`): the coin of
   * the staking key that `buildDelegationCreateTx` spends to create a
   * delegation record. Pay the record's value plus that transaction's fee.
   *
   * The record carries a statement signed for the network's genesis, so
   * on a network with a Liquid genesis (`Network.regtest`,
   * `Network.regtestDefault`) `finish` refuses this payment: use
   * `Network.regtestWithGenesis` with the chain's own genesis.
   */
  addRecordAuthorization(pubkey: string, satoshi: bigint): TxBuilder;
  /**
   * Issue an asset
   *
   * There will be `asset_sats` units of this asset that will be received by
   * `asset_receiver` if it's set, otherwise to an address of the wallet generating the issuance.
   *
   * There will be `token_sats` reissuance tokens that allow token holder to reissue the created
   * asset. Reissuance token will be received by `token_receiver` if it's some, or to an
   * address of the wallet generating the issuance if none.
   *
   * If a `contract` is provided, it's metadata will be committed in the generated asset id.
   *
   * Can't be used if `reissue_asset` has been called
   */
  issueAsset(asset_sats: bigint, asset_receiver: Address | null | undefined, token_sats: bigint, token_receiver?: Address | null, contract?: Contract | null): TxBuilder;
  /**
   * Reissue an asset
   *
   * reissue the asset defined by `asset_to_reissue`, provided the reissuance token is owned
   * by the wallet generating te reissuance.
   *
   * Generated transaction will create `satoshi_to_reissue` new asset units, and they will be
   * sent to the provided `asset_receiver` address if some, or to an address from the wallet
   * generating the reissuance transaction if none.
   *
   * If the issuance transaction does not involve this wallet,
   * pass the issuance transaction in `issuance_tx`.
   */
  reissueAsset(asset_to_reissue: AssetId, satoshi_to_reissue: bigint, asset_receiver?: Address | null, issuance_tx?: Transaction | null): TxBuilder;
  /**
   * Switch to manual coin selection by giving a list of internal UTXOs to use.
   *
   * All passed UTXOs are added to the transaction.
   * No other wallet UTXO is added to the transaction, caller is supposed to add enough UTXOs to
   * cover for all recipients and fees.
   *
   * This method never fails, any error will be raised in [`TxBuilder::finish`].
   *
   * Possible errors:
   * * OutPoint doesn't belong to the wallet
   * * Insufficient funds (remember to include L-BTC utxos for fees)
   */
  setWalletUtxos(outpoints: OutPoint[]): TxBuilder;
  /**
   * Return a string representation of the transaction builder (mostly for debugging)
   */
  toString(): string;
  /**
   * Set data to create a PSET from which you
   * can create a LiquiDEX proposal
   */
  liquidexMake(utxo: OutPoint, address: Address, satoshi: bigint, asset_id: AssetId): TxBuilder;
  /**
   * Set data to take LiquiDEX proposals
   */
  liquidexTake(proposals: ValidatedLiquidexProposal[]): TxBuilder;
  /**
   * Add input rangeproofs
   */
  addInputRangeproofs(add_rangeproofs: boolean): TxBuilder;
}
/**
 * Transaction details
 */
export class TxDetails {
  private constructor();
  free(): void;
  [Symbol.dispose](): void;
  /**
   * Transaction
   */
  tx(): Transaction | undefined;
  /**
   * Txid
   */
  txid(): Txid;
  /**
   * Blockchain height
   */
  height(): number | undefined;
  /**
   * Timestamp
   *
   * A reasonable timestamp, that however can be inaccurate.
   * If you need a precise timestamp, do not use this value.
   */
  timestamp(): number | undefined;
  /**
   * Transaction type
   *
   * A tentative description of the transaction type, which
   * however might be inaccurate. Use this if you want a simple
   * description of what this transaction is doing, but do
   * not rely on the value returned.
   */
  txType(): string;
  /**
   * Balance
   *
   * Net balance from the `Wollet` perspective
   */
  balance(): Balance;
  /**
   * Fees paid by this transaction.
   */
  fees(): Fees;
  /**
   * Asset fees
   */
  feesAsset(asset: AssetId): bigint;
  /**
   * Unblinded URL
   */
  unblindedUrl(explorer_url: string): string;
  /**
   * Inputs
   */
  inputs(): TxOutDetails[];
  /**
   * Outputs
   */
  outputs(): TxOutDetails[];
}
/**
 * Options for transaction details
 */
export class TxOpt {
  private constructor();
  free(): void;
  [Symbol.dispose](): void;
  static default(): TxOpt;
}
/**
 * Transaction output details
 */
export class TxOutDetails {
  private constructor();
  free(): void;
  [Symbol.dispose](): void;
  /**
   * Outpoint
   */
  outpoint(): OutPoint;
  /**
   * Scriptpubkey
   */
  script_pubkey(): Script | undefined;
  /**
   * Height
   */
  height(): number | undefined;
  /**
   * Address
   */
  address(): Address | undefined;
  /**
   * Unblinded values (asset, amount, blinders)
   */
  unblinded(): TxOutSecrets | undefined;
  /**
   * Whether the transaction output is explicit
   */
  is_explicit(): boolean;
  /**
   * Whether the output is spent by a previously downloaded transaction
   *
   * Note: this value might be inaccurate. We compute this from downloaded
   * transactions, however we only download transactions relevant for the
   * wallet (i.e. if they include inputs or outputs that belong to the
   * wallet), thus for non-wallet outputs we might set this value
   * incorrectly. For wallet outputs, it can be outdated.
   */
  is_spent(): boolean;
}
/**
 * Contains unblinded information such as the asset and the value of a transaction output
 */
export class TxOutSecrets {
  private constructor();
  free(): void;
  [Symbol.dispose](): void;
  /**
   * Creates a new `TxOutSecrets` for an explicit (unblinded) output.
   *
   * The blinding factors are set to zero.
   */
  static fromExplicit(asset_id: AssetId, value: bigint): TxOutSecrets;
  /**
   * Return the asset of the output.
   */
  asset(): AssetId;
  /**
   * Return the asset blinding factor as a typed object.
   */
  assetBlindingFactor(): AssetBlindingFactor;
  /**
   * Return the value of the output.
   */
  value(): bigint;
  /**
   * Return the value blinding factor as a typed object.
   */
  valueBlindingFactor(): ValueBlindingFactor;
  /**
   * Return true if the output is explicit (no blinding factors).
   */
  isExplicit(): boolean;
  /**
   * Get the asset commitment
   *
   * If the output is explicit, returns the empty string
   */
  assetCommitment(): string;
  /**
   * Get the value commitment
   *
   * If the output is explicit, returns the empty string
   */
  valueCommitment(): string;
}
/**
 * A valid transaction identifier.
 *
 * 32 bytes encoded as hex string.
 */
export class Txid {
  free(): void;
  [Symbol.dispose](): void;
  /**
   * Creates a `Txid` from its hex string representation (64 characters).
   */
  constructor(tx_id: string);
  /**
   * Return the string representation of the transaction identifier as shown in the explorer.
   * This representation can be used to recreate the transaction identifier via `new()`
   */
  toString(): string;
}
/**
 * Options for transaction details
 */
export class TxsOpt {
  private constructor();
  free(): void;
  [Symbol.dispose](): void;
  static default(): TxsOpt;
  static withPagination(offset: number, limit: number): TxsOpt;
}
/**
 * LiquiDEX swap proposal
 *
 * A LiquiDEX swap proposal is a transaction with one input and one output created by the "maker".
 * The transaction "swaps" the input for the output, meaning that the "maker" sends the input and
 * receives the output.
 * However the transaction is incomplete (unbalanced and without a fee output), thus it cannot be
 * broadcast.
 * The "taker" can "complete" the transaction (using [`crate::TxBuilder::liquidex_take()`]) by
 * adding more inputs and more outputs to balance the amounts, meaning that the "taker" sends the
 * output and receives the input.
 */
export class UnvalidatedLiquidexProposal {
  private constructor();
  free(): void;
  [Symbol.dispose](): void;
  static new(s: string): UnvalidatedLiquidexProposal;
  static fromPset(pset: Pset): UnvalidatedLiquidexProposal;
  insecureValidate(): ValidatedLiquidexProposal;
  validate(tx: Transaction): ValidatedLiquidexProposal;
  toString(): string;
}
/**
 * An Update contains the delta of information to be applied to the wallet to reach the latest status.
 * It's created passing a reference to the wallet to the blockchain client
 */
export class Update {
  free(): void;
  [Symbol.dispose](): void;
  /**
   * Creates an `Update`
   */
  constructor(bytes: Uint8Array);
  /**
   * Serialize an update to a byte array
   */
  serialize(): Uint8Array;
  /**
   * Serialize an update to a base64 encoded string,
   * encrypted with a key derived from the descriptor.
   * Decrypt using `deserialize_decrypted_base64()`
   */
  serializeEncryptedBase64(desc: WolletDescriptor): string;
  /**
   * Deserialize an update from a base64 encoded string,
   * decrypted with a key derived from the descriptor.
   * Create the base64 using `serialize_encrypted_base64()`
   */
  static deserializeDecryptedBase64(base64: string, desc: WolletDescriptor): Update;
  /**
   * Whether this update only changes the tip
   */
  onlyTip(): boolean;
  /**
   * Prune the update, removing unneeded data from transactions.
   */
  prune(wollet: Wollet): void;
}
/**
 * Created by validating `UnvalidatedLiquidexProposal` via `validate()` or `insecure_validate()`
 */
export class ValidatedLiquidexProposal {
  private constructor();
  free(): void;
  [Symbol.dispose](): void;
  input(): AssetAmount;
  output(): AssetAmount;
  toString(): string;
}
/**
 * A blinding factor for value commitments.
 */
export class ValueBlindingFactor {
  private constructor();
  free(): void;
  [Symbol.dispose](): void;
  /**
   * Creates a `ValueBlindingFactor` from a string.
   */
  static fromString(s: string): ValueBlindingFactor;
  /**
   * Creates a `ValueBlindingFactor` from a byte slice.
   */
  static fromBytes(bytes: Uint8Array): ValueBlindingFactor;
  /**
   * Returns a zero value blinding factor.
   */
  static zero(): ValueBlindingFactor;
  /**
   * Returns the bytes (32 bytes) in little-endian byte order.
   *
   * This is the internal representation used by secp256k1. The byte order is
   * reversed compared to the hex string representation (which uses big-endian,
   * following Bitcoin display conventions).
   */
  toBytes(): Uint8Array;
  /**
   * Returns string representation of the VBF
   */
  toString(): string;
}
/**
 * Value returned by asking transactions to the wallet. Contains details about a transaction
 * from the perspective of the wallet, for example the net-balance of the transaction for the
 * wallet.
 */
export class WalletTx {
  private constructor();
  free(): void;
  [Symbol.dispose](): void;
  /**
   * Return a copy of the transaction.
   */
  tx(): Transaction;
  /**
   * Return the height of the block containing the transaction if it's confirmed.
   */
  height(): number | undefined;
  /**
   * Return the net balance of the transaction for the wallet.
   */
  balance(): Balance;
  /**
   * Return the transaction identifier.
   */
  txid(): Txid;
  /**
   * Return the fee of the transaction.
   */
  fee(): bigint;
  /**
   * SEQUENTIA: whether this is a COINBASE, which is where every staking
   * reward except a pool's pot claim arrives.
   *
   * A light wallet cannot tell otherwise: `inputs()` reports only the inputs
   * the wallet owns, and a coinbase's single input belongs to nobody, so it
   * looks exactly like an ordinary payment from a stranger. Attribution
   * turns on this bit (see `lwk_wollet::staking_rewards`), and getting it
   * wrong is expensive in both directions - miss it and a staker's rewards
   * are invisible, invent it and ordinary receives get sold.
   */
  isCoinbase(): boolean;
  /**
   * Return the type of the transaction. Can be "issuance", "reissuance", "burn", "redeposit", "incoming", "outgoing" or "unknown".
   */
  txType(): string;
  /**
   * Return the timestamp of the block containing the transaction if it's confirmed.
   */
  timestamp(): number | undefined;
  /**
   * Return a list with the same number of elements as the inputs of the transaction.
   * The element in the list is a `WalletTxOut` (the output spent to create the input)
   * if it belongs to the wallet, while it is None for inputs owned by others
   */
  inputs(): OptionWalletTxOut[];
  /**
   * Return a list with the same number of elements as the outputs of the transaction.
   * The element in the list is a `WalletTxOut` if it belongs to the wallet,
   * while it is None for inputs owned by others
   */
  outputs(): OptionWalletTxOut[];
  /**
   * Return the URL to the transaction on the given explorer including the information
   * needed to unblind the transaction in the explorer UI.
   */
  unblindedUrl(explorer_url: string): string;
}
/**
 * Details of a wallet transaction output used in `WalletTx`
 */
export class WalletTxOut {
  private constructor();
  free(): void;
  [Symbol.dispose](): void;
  /**
   * Return the outpoint (txid and vout) of this `WalletTxOut`.
   */
  outpoint(): OutPoint;
  /**
   * Return the script pubkey of the address of this `WalletTxOut`.
   */
  scriptPubkey(): Script;
  /**
   * Return the height of the block containing this output if it's confirmed.
   */
  height(): number | undefined;
  /**
   * Return the unblinded values of this `WalletTxOut`.
   */
  unblinded(): TxOutSecrets;
  /**
   * Whether this output has already been spent.
   *
   * The wallet knows; without it a caller has to diff the whole transaction
   * history against the UTXO set to find out. A staking reward that has been
   * spent must not be offered for conversion, which is what wants this.
   */
  isSpent(): boolean;
  /**
   * Return the wildcard index used to derive the address of this `WalletTxOut`.
   */
  wildcardIndex(): number;
  /**
   * Whether this output pays the wallet's staking key (m/2/0) rather than an
   * address of its descriptor. Its `wildcardIndex()` is then 2147483648, a
   * hardened index no descriptor derives.
   */
  isStakingKey(): boolean;
  /**
   * Return the chain of this `WalletTxOut`. Can be "Chain::External" or "Chain::Internal" (change).
   */
  extInt(): Chain;
  /**
   * Return the address of this `WalletTxOut`.
   */
  address(): Address;
}
/**
 * A watch-only wallet defined by a CT descriptor.
 */
export class Wollet {
  free(): void;
  [Symbol.dispose](): void;
  /**
   * Get the transaction list
   *
   * **Experimental**: This API may change without notice.
   */
  txs(opt: TxsOpt): TxDetails[];
  /**
   * Number of transactions
   */
  numTxs(): number;
  /**
   * Get the details of a transaction
   *
   * **Experimental**: This API may change without notice.
   */
  txDetails(txid: Txid, opt: TxOpt): TxDetails | undefined;
  /**
   * Create a `Wollet`
   *
   * `stakingPublicKey`, when given, is the wallet's staking key
   * (`Signer.stakerPublicKey()`, 33-byte compressed hex). The wallet then
   * tracks that key's address as part of itself: a scan reads it, its coins
   * (a pool's payouts, block rewards, the coin of a join that did not finish,
   * anything paid to it) count in `balance()`, and every transaction built
   * with `TxBuilder.finish(wollet)` may spend them, signed by `Signer.sign`
   * like any other input. The descriptor must carry its key origin, which
   * names the master fingerprint the key is under.
   *
   * `coinbaseMaturity`, when given, is the chain's coinbase maturity in
   * blocks. The kit knows the Sequentia testnet's (1,000, by its genesis)
   * and mainnet's (1,000, by its `bc`/`sqb` addresses), and gives any other
   * network 100. Pass the figure on a custom chain started with
   * `-con_coinbase_maturity`, and on a custom chain that uses the mainnet's
   * address prefixes, or block rewards count before the chain lets them be
   * spent, or after.
   *
   * Take `stakingPublicKey` from the wallet's own signer and nowhere else
   * (`Signer.stakerPublicKey()`), and check it with `checkStakingKey(signer)`.
   */
  constructor(network: Network, descriptor: WolletDescriptor, staking_public_key?: string | null, coinbase_maturity?: number | null);
  /**
   * Get a wallet address with the correspondong derivation index
   *
   * If Some return the address at the given index,
   * otherwise the last unused address.
   */
  address(index?: number | null): AddressResult;
  /**
   * Return the [ELIP152](https://github.com/ElementsProject/ELIPs/blob/main/elip-0152.mediawiki) deterministic wallet identifier.
   */
  dwid(): string;
  /**
   * Get the full derivation path for an address
   *
   * Note: will be removed once we add the full path to lwk_wollet::AddressResult
   */
  addressFullPath(index: number): Uint32Array;
  /**
   * Apply an update containing blockchain data
   *
   * To update the wallet you need to first obtain the blockchain data relevant for the wallet.
   * This can be done using a `full_scan()`, which
   * returns an `Update` that contains new transaction and other data relevant for the
   * wallet.
   * The update must then be applied to the `Wollet` so that wollet methods such as
   * `balance()` or `transactions()` include the new data.
   *
   * However getting blockchain data involves network calls, so between the full scan start and
   * when the update is applied it might elapse a significant amount of time.
   * In that interval, applying any update, or any transaction using `apply_transaction()`,
   * will cause this function to return a `Error::UpdateOnDifferentStatus`.
   * Callers should either avoid applying updates and transactions, or they can catch the error
   * and wait for a new full scan to be completed and applied.
   */
  applyUpdate(update: Update): void;
  /**
   * Apply a transaction to the wallet state
   *
   * Wallet transactions are normally obtained using a `full_scan()`
   * and applying the result with `apply_update()`. However a
   * full scan involves network calls and it can take a significant amount of time.
   *
   * If the caller does not want to wait for a full scan containing the transaction, it can
   * apply the transaction to the wallet state using this function.
   *
   * Applying a transaction the wallet already holds changes nothing: it keeps its confirmation
   * height, and its outputs stay spent or unspent as they were. An output of a new transaction
   * that a transaction the wallet holds (confirmed or not) already spends stays spent.
   *
   * Note: if this transaction is *not* returned by a next full scan, after `apply_update()` it will disappear from the
   * transactions list, will not be included in balance computations, and by the remaining
   * wollet methods.
   *
   * Calling this method, might cause `apply_update()` to fail with a
   * `Error::UpdateOnDifferentStatus`, make sure to either avoid it or handle the error properly.
   */
  applyTransaction(tx: Transaction): Balance;
  /**
   * Get the wallet balance for each assets
   */
  balance(): Balance;
  /**
   * Get the asset identifiers owned by the wallet
   */
  assetsOwned(): AssetIds;
  /**
   * Get the wallet transactions, sorted by height descending, then txid descending with unconfirmed first
   */
  transactions(): WalletTx[];
  /**
   * Get the wallet transactions with pagination sorted by height descending, then txid descending with unconfirmed first
   */
  transactionsPaginated(offset: number, limit: number): WalletTx[];
  /**
   * Get the unspent transaction outputs on the descriptor's addresses.
   *
   * The staking key's coins are not listed (`stakingKeyCoins()` lists them):
   * a caller that signs a listed coin itself from `extInt()` and
   * `wildcardIndex()` would derive the wrong key for one of them.
   * `spendableUtxos()` lists what `balance()` counts.
   */
  utxos(): WalletTxOut[];
  /**
   * Get all the transaction outputs on the descriptor's addresses, both spent and unspent
   */
  txos(): WalletTxOut[];
  /**
   * The coins the next block may see spent, which `balance()` counts and
   * `TxBuilder.finish(wollet)` selects from: the descriptor's and the staking
   * key's, less any immature coinbase output. Largest first. Sign them only
   * through `Signer.sign`.
   */
  spendableUtxos(): WalletTxOut[];
  /**
   * Every unspent coin of the staking key, as plain objects
   * `{ txid, vout, asset, value, height, confidential, coinbase,
   * blocksToSpend, spendable }`: `value` is a decimal string of atoms,
   * `height` is null while unconfirmed, `blocksToSpend` counts the blocks
   * before an immature coinbase may be spent, and `spendable` is whether
   * `balance()` counts it. Empty for a wallet built without a staking key.
   *
   * A coin that can fund a record (`buildDelegationCreateTx`) is one whose
   * asset is the Sequence token, which is not confidential and is spendable.
   */
  stakingKeyCoins(): any;
  /**
   * Fails unless the wallet's staking key is `signer`'s own (`m/2/0` under
   * its master key). A wrong key would have the wallet count coins its
   * signer cannot spend.
   */
  checkStakingKey(signer: Signer): void;
  /**
   * The staking key's script (its `P2WPKH`), or undefined for a wallet
   * built without one.
   */
  stakingKeyScript(): Script | undefined;
  /**
   * Sequentia: build an opt-in-RBF *fee bump* for an unconfirmed transaction — re-pins the
   * original wallet inputs and re-adds the *same* recipients (the same payment, higher fee).
   * Chain a higher `feeRate` and, to pay the bump in a non-policy asset, `feeAsset(asset, rate)`
   * (any accepted asset — no asset is privileged), then `finish(wollet)`.
   */
  bumpFeeOf(txid: Txid): TxBuilder;
  /**
   * Sequentia: build an opt-in-RBF *replace* of an unconfirmed transaction — re-pins the original
   * inputs (so it conflicts per BIP125) but leaves the recipients empty for the caller to set
   * anew (a different address, asset, or amount). Add new recipients, a higher `feeRate`,
   * optionally `feeAsset(asset, rate)`, then `finish(wollet)`. Use to *correct* a payment;
   * `bumpFeeOf` merely outbids the same one.
   */
  replaceTxOf(txid: Txid): TxBuilder;
  /**
   * Sequentia: build a child-pays-for-parent rescue for a parent stuck on too low a fee. Pins an
   * unconfirmed wallet output of the parent (the link) but keeps coin selection on, so you fund a
   * high fee in any *producer-accepted* asset (default the policy asset) — not the pinned
   * output's asset. Chain `feeRate` (see `cpfpSuggestedFeerate`) and, for a non-policy fee asset,
   * `feeAsset(asset, rate)`, then `finish(wollet)`. CPFP cannot rescue a wrong-fee-asset
   * stranding (use `replaceTxOf`).
   */
  cpfpOf(txid: Txid): TxBuilder;
  /**
   * Sequentia: a conservative child `feeRate` (sat/kvb) that lifts the {parent, child} package to
   * `targetFeerate` (sat/kvb), sized from the parent's vsize. Pass to `feeRate` on the `cpfpOf`
   * builder.
   */
  cpfpSuggestedFeerate(txid: Txid, target_feerate: number): number;
  /**
   * Finalize and consume the given PSET, returning the finalized one
   */
  finalize(pset: Pset): Pset;
  /**
   * Get the PSET details with respect to the wallet.
   *
   * For a transaction this wallet built (`TxBuilder.finish(wollet)`) only.
   * A transaction built by anyone else (a site, a counterparty) is read by
   * the signing-approval reading, never by this one.
   *
   * Every input is looked up by its outpoint in the wallet's records
   * first; a coin the wallet holds is read at the record. It throws when an
   * input presents a held coin differently from the record ("describes
   * this wallet's coin ... differently from the wallet's records"), when
   * an input on the wallet's address spends a coin not yet scanned ("a
   * coin at your address ... is not in this wallet's records yet: update
   * and try again": scan, then read again), with the same words when an
   * input the records do not hold carries one of the wallet's keys (by its
   * fingerprint, or by the key itself whatever fingerprint is written
   * beside it) under any script; for a peg-in, and for an issuance or
   * reissuance with a hidden amount or token amount, held coin or not; and
   * when an output to the wallet's script is blinded to a key it cannot
   * open.
   */
  psetDetails(pset: Pset): PsetDetails;
  /**
   * What this wallet's signatures over a PSET someone else built would commit it to, read only
   * from the transaction the signer extracts, witnesses and script_sigs aside, and from this
   * wallet's own records (its unspent coins by outpoint, its scripts); never from a witness, a
   * proof, or a PSET field the signature hash does not reach (`lwk_wollet::Wollet::signing_scope`).
   * A blinded output to the wallet's own script is reported as `hiddenToWallet` and not counted.
   *
   * Returns JSON. When the wallet signs nothing: `{ refusal: { code, input, sighash,
   * sighashName, name, message } }`, `code` one of `unreadable`, `no-own-input`,
   * `coin-not-held`, `witness-utxo-mismatch`, `issuance-on-own-coin`, `pegin-on-own-coin`,
   * `sighash-covers-no-output`, `sighash-no-output-at-index`, `sighash-not-allowed`,
   * `sighash-rangeproof-flag`, `sighash-unsupported`, `sighash-name-covers-no-output`,
   * `sighash-name-unknown`, `fee-not-explicit`, for the application to word. Otherwise
   * `{ refusal: null, signedTxid, lockTime, lockTimeBinds (the lock time is enforced: every
   * signature commits to a sequence that is not final), digest, signed: [{ index, outpoint,
   * asset, value, sighash, sighashName, output, thisInputOnly, sequence, relativeLock: { blocks } |
   * { seconds } | null }], outputs: [{ index, script, mine, hiddenToWallet, fee, asset, value }],
   * covered, balance: { asset: atoms }, coversAllOutputs, fees: [{ asset, value }] (the covered
   * fee outputs, per asset), coversAllInputs, issuances: [{ index, asset, amount, token,
   * tokenAmount, reissuance }] (other inputs' issuances, only when every signature covers every
   * input) }`, amounts as decimal strings of atoms. `allowSighash` lists the
   * hash types besides `all` the caller accepts, by the kit's names. Sign what it shows with
   * `Signer.signScoped(wollet, pset, allowSighash, digest)`.
   */
  signingScope(pset: Pset, allow_sighash: string[]): string;
  /**
   * Get a copy of the wallet descriptor of this wallet.
   */
  descriptor(): WolletDescriptor;
  /**
   * A deterministic value derived from the descriptor, the config and the content of this wollet,
   * including what's in the wallet store (transactions etc)
   *
   * In this case, we don't need cryptographic assurance guaranteed by the std default hasher (siphash)
   * And we can use a much faster hasher, which is used also in the rust compiler.
   * ([source](https://nnethercote.github.io/2021/12/08/a-brutally-effective-hash-function-in-rust.html))
   */
  status(): bigint;
  /**
   * Get the blockchain tip at the time of the last update of this wollet.
   */
  tip(): Tip;
  /**
   * Returns true if this wollet has never received an updated applyed to it
   */
  neverScanned(): boolean;
  /**
   * Whether the wallet is AMP0
   */
  isAmp0(): boolean;
  /**
   * Build a SeqDEX same-chain SwapRequest (the taker / proposer half).
   *
   * - `asset_p` / `amount_p`: the asset and amount the taker sends (fee-exclusive).
   * - `asset_r` / `amount_r`: the asset and amount the taker receives.
   * - `receive_address`: the taker's own address that receives `asset_r` and any
   *   `asset_p` change. Its unconfidential form (`address.toUnconfidential()`)
   *   receives explicitly and spends explicit coins only; its confidential form
   *   receives blinded.
   * - `fee_asset` / `fee_amount` / `fee_rate`: the open-fee-market network fee.
   *   `fee_amount == 0` ⇒ maker-funds the fee in `asset_r` (default). Otherwise
   *   the taker funds the fee in `fee_asset` (any held, fee-eligible asset
   *   except `asset_r`), adding a fee input + explicit fee output; `fee_rate`
   *   is `fee_asset`'s published rate (atoms per 1e8 native), used only for the
   *   dust threshold.
   *
   * Returns a [`SwapRequest`] carrying the unsigned/unblinded PSETv2 + the
   * revealed `unblinded_inputs`. POST it to the daemon's `ProposeTrade`
   * (`/v1/trade/propose`). To complete: the daemon returns a SwapAccept; check
   * it with [`Wollet::seqdex_verify_accept`] before anything else. Its
   * PSET contains the taker's input but, being a bare PSET, no bip32
   * derivation — so before `Signer.sign` works on it, re-attach the taker
   * input's keypath locally with `Wollet.psetDetails`/`add_details` (the lwk
   * signer signs via the PSET bip32 derivation). After signing, the extra
   * bip32/global-xpub fields must be removed again (the daemon's go-elements
   * parser rejects them) before POSTing to `CompleteTrade`
   * (`/v1/trade/complete`); the partial signature itself is preserved.
   */
  seqdexSwapRequest(asset_p: AssetId, amount_p: bigint, asset_r: AssetId, amount_r: bigint, receive_address: Address, fee_asset: AssetId, fee_amount: bigint, fee_rate: bigint): SwapRequest;
  /**
   * Check the maker's co-signed `SwapAccept` PSET against this wallet's own
   * `request` before signing it. Throws, naming the reason, unless every input
   * the request spent is there unchanged and signed over the whole transaction,
   * no other coin of this wallet is spent, and every output the request put in
   * pays the same script the same asset and amount, explicit where the request
   * asked explicit and blinded to this wallet's key where it asked blinded.
   */
  seqdexVerifyAccept(request: SwapRequest, accept: Pset): void;
}
/**
 * A builder for constructing [`Wollet`] instances.
 */
export class WolletBuilder {
  free(): void;
  [Symbol.dispose](): void;
  /**
   * Create a builder for a watch-only wallet.
   */
  constructor(network: Network, descriptor: WolletDescriptor);
  /**
   * Set the threshold used to merge persisted updates during build.
   *
   * **Experimental**: This API may change without notice.
   *
   * `None` disables merging (default behavior).
   */
  withMergeThreshold(merge_threshold?: number | null): WolletBuilder;
  /**
   * Track the wallet's staking key (`Signer.stakerPublicKey()`, 33-byte
   * compressed hex) as part of the wallet, as `new Wollet(network,
   * descriptor, stakingPublicKey)` does.
   */
  withStakingKey(public_key: string): WolletBuilder;
  /**
   * The chain's coinbase maturity, in blocks, when it is not the network's.
   */
  withCoinbaseMaturity(blocks: number): WolletBuilder;
  /**
   * Set the wallet as "utxo only".
   *
   * **Experimental**: This API may change without notice.
   */
  utxoOnly(utxo_only: boolean): WolletBuilder;
  /**
   * Persist wallet updates in the given JavaScript storage object.
   *
   * **Experimental**: This API may change without notice.
   *
   * Wallet data is persisted in clear.
   *
   * The JS object must have `get(key)`, `put(key, value)`, and `remove(key)` methods.
   */
  withExperimentalStore(storage: any): WolletBuilder;
  /**
   * Persist wallet transactions in the given JavaScript
   * storage object.
   *
   * **Experimental**: This API may change without notice.
   *
   * The JS object must have `get(key)`, `put(key, value)`, and `remove(key)` methods.
   */
  withTxsStore(storage: any): WolletBuilder;
  /**
   * Set encryption for the transactions store.
   *
   * **Experimental**: This API may change without notice.
   *
   * Default: encrypted if the store is persisted.
   */
  setEncryptionTxsStore(encrypt: boolean): WolletBuilder;
  /**
   * Build the wallet from this builder.
   */
  build(): Wollet;
}
/**
 * A wrapper that contains only the subset of CT descriptors handled by wollet
 */
export class WolletDescriptor {
  free(): void;
  [Symbol.dispose](): void;
  /**
   * Creates a `WolletDescriptor`
   */
  constructor(descriptor: string);
  /**
   * Return the string representation of the descriptor, including the checksum.
   * This representation can be used to recreate the descriptor via `new()`
   */
  toString(): string;
  /**
   * Create a new multisig descriptor, where each participant is a keyorigin_xpub and it requires at least threshold signatures to spend.
   * Errors if the threshold is 0 or greater than the number of participants.
   * Uses slip77 for the blinding key.
   */
  static newMultiWshSlip77(threshold: number, participants: string[]): WolletDescriptor;
  /**
   * Whether the descriptor is for mainnet
   */
  isMainnet(): boolean;
  /**
   * Whether the descriptor is AMP0
   */
  isAmp0(): boolean;
}
/**
 * An extended public key
 */
export class Xpub {
  free(): void;
  [Symbol.dispose](): void;
  /**
   * Creates a Xpub
   */
  constructor(s: string);
  /**
   * Return the string representation of the Xpub.
   * This representation can be used to recreate the Xpub via `new()`
   */
  toString(): string;
  /**
   * Return the identifier of the Xpub.
   * This is a 40 hex characters string (20 bytes).
   */
  identifier(): string;
  /**
   * Return the first four bytes of the identifier as hex string
   * This is a 8 hex characters string (4 bytes).
   */
  fingerprint(): string;
  /**
   * Returns true if the passed string is a valid xpub with a valid keyorigin if present.
   * For example: "[73c5da0a/84h/1h/0h]tpub..."
   */
  static isValidWithKeyOrigin(s: string): boolean;
}

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
  readonly memory: WebAssembly.Memory;
  readonly __wbg_address_free: (a: number, b: number) => void;
  readonly address_new: (a: number, b: number) => [number, number, number];
  readonly address_parse: (a: number, b: number, c: number) => [number, number, number];
  readonly address_scriptPubkey: (a: number) => number;
  readonly address_isBlinded: (a: number) => number;
  readonly address_isMainnet: (a: number) => number;
  readonly address_toUnconfidential: (a: number) => number;
  readonly address_toString: (a: number) => [number, number];
  readonly address_QRCodeUri: (a: number, b: number) => [number, number, number, number];
  readonly address_QRCodeText: (a: number) => [number, number, number, number];
  readonly __wbg_addressresult_free: (a: number, b: number) => void;
  readonly addressresult_address: (a: number) => number;
  readonly addressresult_index: (a: number) => number;
  readonly __wbg_assetid_free: (a: number, b: number) => void;
  readonly __wbg_assetids_free: (a: number, b: number) => void;
  readonly assetid_fromString: (a: number, b: number) => [number, number, number];
  readonly assetid_fromBytes: (a: number, b: number) => [number, number, number];
  readonly assetid_toBytes: (a: number) => [number, number];
  readonly assetid_toString: (a: number) => [number, number];
  readonly assetids_empty: () => [number, number, number];
  readonly assetids_toString: (a: number) => [number, number];
  readonly __wbg_script_free: (a: number, b: number) => void;
  readonly script_new: (a: number, b: number) => [number, number, number];
  readonly script_empty: () => number;
  readonly script_bytes: (a: number) => [number, number];
  readonly script_jet_sha256_hex: (a: number) => [number, number];
  readonly script_asm: (a: number) => [number, number];
  readonly script_newOpReturn: (a: number, b: number) => number;
  readonly script_isProvablyUnspendable: (a: number) => number;
  readonly script_isProvablySegwit: (a: number, b: number) => number;
  readonly script_toString: (a: number) => [number, number];
  readonly __wbg_transaction_free: (a: number, b: number) => void;
  readonly transaction_new: (a: number, b: number) => [number, number, number];
  readonly transaction_fromString: (a: number, b: number) => [number, number, number];
  readonly transaction_fromBytes: (a: number, b: number) => [number, number, number];
  readonly transaction_txid: (a: number) => number;
  readonly transaction_bytes: (a: number) => [number, number];
  readonly transaction_fee: (a: number, b: number) => bigint;
  readonly transaction_vsize: (a: number) => number;
  readonly transaction_weight: (a: number) => number;
  readonly transaction_toString: (a: number) => [number, number];
  readonly __wbg_txid_free: (a: number, b: number) => void;
  readonly txid_new: (a: number, b: number) => [number, number, number];
  readonly txid_toString: (a: number) => [number, number];
  readonly __wbg_wallettx_free: (a: number, b: number) => void;
  readonly wallettx_tx: (a: number) => number;
  readonly wallettx_height: (a: number) => number;
  readonly wallettx_balance: (a: number) => number;
  readonly wallettx_txid: (a: number) => number;
  readonly wallettx_fee: (a: number) => bigint;
  readonly wallettx_isCoinbase: (a: number) => number;
  readonly wallettx_txType: (a: number) => [number, number];
  readonly wallettx_timestamp: (a: number) => number;
  readonly wallettx_inputs: (a: number) => [number, number];
  readonly wallettx_outputs: (a: number) => [number, number];
  readonly wallettx_unblindedUrl: (a: number, b: number, c: number) => [number, number];
  readonly __wbg_wallettxout_free: (a: number, b: number) => void;
  readonly wallettxout_outpoint: (a: number) => number;
  readonly wallettxout_scriptPubkey: (a: number) => number;
  readonly wallettxout_height: (a: number) => number;
  readonly wallettxout_unblinded: (a: number) => number;
  readonly wallettxout_isSpent: (a: number) => number;
  readonly wallettxout_wildcardIndex: (a: number) => number;
  readonly wallettxout_isStakingKey: (a: number) => number;
  readonly wallettxout_extInt: (a: number) => number;
  readonly wallettxout_address: (a: number) => number;
  readonly __wbg_optionwallettxout_free: (a: number, b: number) => void;
  readonly optionwallettxout_get: (a: number) => number;
  readonly __wbg_psetdetails_free: (a: number, b: number) => void;
  readonly __wbg_psetbalance_free: (a: number, b: number) => void;
  readonly __wbg_psetsignatures_free: (a: number, b: number) => void;
  readonly __wbg_issuance_free: (a: number, b: number) => void;
  readonly __wbg_recipient_free: (a: number, b: number) => void;
  readonly psetdetails_balance: (a: number) => number;
  readonly psetdetails_signatures: (a: number) => [number, number];
  readonly psetdetails_fingerprintsMissing: (a: number) => [number, number];
  readonly psetdetails_fingerprintsHas: (a: number) => [number, number];
  readonly psetdetails_inputsIssuances: (a: number) => [number, number];
  readonly psetbalance_fee: (a: number) => bigint;
  readonly psetbalance_fees: (a: number) => number;
  readonly psetbalance_feesIn: (a: number, b: number) => bigint;
  readonly psetbalance_balances: (a: number) => number;
  readonly psetbalance_recipients: (a: number) => [number, number];
  readonly psetsignatures_hasSignature: (a: number) => any;
  readonly psetsignatures_missingSignature: (a: number) => any;
  readonly issuance_asset: (a: number) => number;
  readonly issuance_token: (a: number) => number;
  readonly issuance_prevVout: (a: number) => number;
  readonly issuance_prevTxid: (a: number) => number;
  readonly issuance_isIssuance: (a: number) => number;
  readonly issuance_isReissuance: (a: number) => number;
  readonly recipient_asset: (a: number) => number;
  readonly recipient_value: (a: number) => [number, bigint];
  readonly recipient_address: (a: number) => number;
  readonly recipient_vout: (a: number) => number;
  readonly __wbg_txdetails_free: (a: number, b: number) => void;
  readonly txdetails_tx: (a: number) => number;
  readonly txdetails_txid: (a: number) => number;
  readonly txdetails_height: (a: number) => number;
  readonly txdetails_timestamp: (a: number) => number;
  readonly txdetails_txType: (a: number) => [number, number];
  readonly txdetails_balance: (a: number) => number;
  readonly txdetails_fees: (a: number) => number;
  readonly txdetails_feesAsset: (a: number, b: number) => bigint;
  readonly txdetails_unblindedUrl: (a: number, b: number, c: number) => [number, number];
  readonly txdetails_inputs: (a: number) => [number, number];
  readonly txdetails_outputs: (a: number) => [number, number];
  readonly __wbg_txoutdetails_free: (a: number, b: number) => void;
  readonly txoutdetails_outpoint: (a: number) => number;
  readonly txoutdetails_script_pubkey: (a: number) => number;
  readonly txoutdetails_height: (a: number) => number;
  readonly txoutdetails_address: (a: number) => number;
  readonly txoutdetails_unblinded: (a: number) => number;
  readonly txoutdetails_is_explicit: (a: number) => number;
  readonly txoutdetails_is_spent: (a: number) => number;
  readonly __wbg_txsopt_free: (a: number, b: number) => void;
  readonly txsopt_default: () => number;
  readonly txsopt_withPagination: (a: number, b: number) => number;
  readonly __wbg_txopt_free: (a: number, b: number) => void;
  readonly txopt_default: () => number;
  readonly wollet_txs: (a: number, b: number) => [number, number, number, number];
  readonly wollet_numTxs: (a: number) => [number, number, number];
  readonly wollet_txDetails: (a: number, b: number, c: number) => [number, number, number];
  readonly __wbg_update_free: (a: number, b: number) => void;
  readonly update_new: (a: number, b: number) => [number, number, number];
  readonly update_serialize: (a: number) => [number, number, number, number];
  readonly update_serializeEncryptedBase64: (a: number, b: number) => [number, number, number, number];
  readonly update_deserializeDecryptedBase64: (a: number, b: number, c: number) => [number, number, number];
  readonly update_onlyTip: (a: number) => number;
  readonly update_prune: (a: number, b: number) => void;
  readonly assetid_new: (a: number, b: number) => [number, number, number];
  readonly transaction_toBytes: (a: number) => [number, number];
  readonly __wbg_amp2_free: (a: number, b: number) => void;
  readonly __wbg_amp2descriptor_free: (a: number, b: number) => void;
  readonly amp2descriptor_descriptor: (a: number) => number;
  readonly amp2descriptor_toString: (a: number) => [number, number];
  readonly amp2descriptor_newWithCustomDescriptor: (a: number) => number;
  readonly amp2_new: (a: number, b: number, c: number, d: number) => [number, number, number];
  readonly amp2_newTestnet: () => number;
  readonly amp2_descriptorFromStr: (a: number, b: number, c: number, d: number, e: number) => [number, number, number];
  readonly amp2_register: (a: number, b: number) => any;
  readonly amp2_cosign: (a: number, b: number) => any;
  readonly __wbg_outpoint_free: (a: number, b: number) => void;
  readonly outpoint_new: (a: number, b: number) => [number, number, number];
  readonly outpoint_fromParts: (a: number, b: number) => number;
  readonly outpoint_txid: (a: number) => number;
  readonly outpoint_vout: (a: number) => number;
  readonly coinjoinUnblindOutputs: (a: number, b: number, c: number) => [number, number, number];
  readonly coinjoinSignInputs: (a: any, b: number) => [number, number, number, number];
  readonly __wbg_wolletdescriptor_free: (a: number, b: number) => void;
  readonly wolletdescriptor_new: (a: number, b: number) => [number, number, number];
  readonly wolletdescriptor_toString: (a: number) => [number, number];
  readonly wolletdescriptor_newMultiWshSlip77: (a: number, b: number, c: number) => [number, number, number];
  readonly wolletdescriptor_isMainnet: (a: number) => number;
  readonly wolletdescriptor_isAmp0: (a: number) => number;
  readonly __wbg_unvalidatedliquidexproposal_free: (a: number, b: number) => void;
  readonly __wbg_validatedliquidexproposal_free: (a: number, b: number) => void;
  readonly __wbg_assetamount_free: (a: number, b: number) => void;
  readonly unvalidatedliquidexproposal_new: (a: number, b: number) => [number, number, number];
  readonly unvalidatedliquidexproposal_fromPset: (a: number) => [number, number, number];
  readonly unvalidatedliquidexproposal_insecureValidate: (a: number) => [number, number, number];
  readonly unvalidatedliquidexproposal_validate: (a: number, b: number) => [number, number, number];
  readonly unvalidatedliquidexproposal_toString: (a: number) => [number, number];
  readonly assetamount_amount: (a: number) => bigint;
  readonly assetamount_asset: (a: number) => number;
  readonly validatedliquidexproposal_input: (a: number) => number;
  readonly validatedliquidexproposal_output: (a: number) => number;
  readonly validatedliquidexproposal_toString: (a: number) => [number, number];
  readonly __wbg_mnemonic_free: (a: number, b: number) => void;
  readonly mnemonic_new: (a: number, b: number) => [number, number, number];
  readonly mnemonic_toString: (a: number) => [number, number];
  readonly mnemonic_fromEntropy: (a: number, b: number) => [number, number, number];
  readonly mnemonic_fromRandom: (a: number) => [number, number, number];
  readonly __wbg_posconfig_free: (a: number, b: number) => void;
  readonly posconfig_new: (a: number, b: number) => number;
  readonly posconfig_withOptions: (a: number, b: number, c: number, d: number) => number;
  readonly posconfig_decode: (a: number, b: number) => [number, number, number];
  readonly posconfig_encode: (a: number) => [number, number, number, number];
  readonly posconfig_descriptor: (a: number) => number;
  readonly posconfig_currency: (a: number) => number;
  readonly posconfig_show_gear: (a: number) => number;
  readonly posconfig_show_description: (a: number) => number;
  readonly posconfig_toString: (a: number) => [number, number];
  readonly generateSwapSecret: () => [number, number, number];
  readonly signer_htlcKeypair: (a: number) => [number, number, number];
  readonly buildSeqHtlcRedeemScript: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number, number, number];
  readonly buildSeqHtlcClaimTx: (a: any, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number, number, number];
  readonly buildSeqHtlcRefundTx: (a: any, b: number, c: number, d: number, e: number, f: number) => [number, number, number, number];
  readonly __wbg_signer_free: (a: number, b: number) => void;
  readonly signer_new: (a: number, b: number) => [number, number, number];
  readonly signer_fromElectrumSeed: (a: number, b: number, c: number, d: number, e: number) => [number, number, number];
  readonly signer_electrumSeedType: (a: number, b: number) => [number, number];
  readonly signer_electrumSeedHex: (a: number, b: number, c: number, d: number) => [number, number];
  readonly signer_electrum_type: (a: number) => [number, number];
  readonly signer_sign: (a: number, b: number) => [number, number, number];
  readonly signer_signScoped: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number, number];
  readonly signer_signOwn: (a: number, b: number, c: number, d: number, e: number) => [number, number, number];
  readonly signer_signMessage: (a: number, b: number, c: number) => [number, number, number, number];
  readonly signer_wpkhSlip77Descriptor: (a: number) => [number, number, number];
  readonly signer_getMasterXpub: (a: number) => [number, number, number];
  readonly signer_stakerPublicKey: (a: number) => [number, number, number, number];
  readonly signer_signMessageWithStakerKey: (a: number, b: number, c: number) => [number, number, number, number];
  readonly signer_electrumKeyoriginXpub: (a: number) => [number, number, number, number];
  readonly signer_keyoriginXpub: (a: number, b: number) => [number, number, number, number];
  readonly signer_fingerprint: (a: number) => [number, number, number, number];
  readonly signer_mnemonic: (a: number) => [number, number, number];
  readonly signer_derive_bip85_mnemonic: (a: number, b: number, c: number) => [number, number, number];
  readonly signer_xonlyPublicKeyAt: (a: number, b: number, c: number) => [number, number, number, number];
  readonly signer_signTapscript: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number, m: number, n: number, o: number, p: number, q: number) => [number, number, number, number];
  readonly signer_signContractSpend: (a: number, b: number, c: number, d: number) => [number, number, number, number];
  readonly signer_contractSignTagged: (a: number, b: number, c: number, d: number, e: number) => [number, number, number, number];
  readonly signer_genesisHash: (a: number) => [number, number];
  readonly signer_signCsfs: (a: number, b: number, c: number, d: any, e: number, f: number, g: any) => [number, number, number, number];
  readonly signer_openampXonlyPubkey: (a: number) => [number, number, number, number];
  readonly signer_openampSignSighash: (a: number, b: number, c: number) => [number, number, number, number];
  readonly signer_swapSecret: (a: number, b: number, c: number) => [number, number, number, number];
  readonly signer_openampSignTagged: (a: number, b: number, c: number, d: number, e: number) => [number, number, number, number];
  readonly signer_openampSignChallenge: (a: number, b: number, c: number) => [number, number, number, number];
  readonly __wbg_wollet_free: (a: number, b: number) => void;
  readonly wollet_new: (a: number, b: number, c: number, d: number, e: number) => [number, number, number];
  readonly wollet_address: (a: number, b: number) => [number, number, number];
  readonly wollet_dwid: (a: number) => [number, number, number, number];
  readonly wollet_addressFullPath: (a: number, b: number) => [number, number, number, number];
  readonly wollet_applyUpdate: (a: number, b: number) => [number, number];
  readonly wollet_applyTransaction: (a: number, b: number) => [number, number, number];
  readonly wollet_balance: (a: number) => [number, number, number];
  readonly wollet_assetsOwned: (a: number) => [number, number, number];
  readonly wollet_transactions: (a: number) => [number, number, number, number];
  readonly wollet_transactionsPaginated: (a: number, b: number, c: number) => [number, number, number, number];
  readonly wollet_utxos: (a: number) => [number, number, number, number];
  readonly wollet_txos: (a: number) => [number, number, number, number];
  readonly wollet_spendableUtxos: (a: number) => [number, number, number, number];
  readonly wollet_stakingKeyCoins: (a: number) => [number, number, number];
  readonly wollet_checkStakingKey: (a: number, b: number) => [number, number];
  readonly wollet_stakingKeyScript: (a: number) => number;
  readonly wollet_bumpFeeOf: (a: number, b: number) => [number, number, number];
  readonly wollet_replaceTxOf: (a: number, b: number) => [number, number, number];
  readonly wollet_cpfpOf: (a: number, b: number) => [number, number, number];
  readonly wollet_cpfpSuggestedFeerate: (a: number, b: number, c: number) => [number, number, number];
  readonly wollet_finalize: (a: number, b: number) => [number, number, number];
  readonly wollet_psetDetails: (a: number, b: number) => [number, number, number];
  readonly wollet_signingScope: (a: number, b: number, c: number, d: number) => [number, number, number, number];
  readonly wollet_descriptor: (a: number) => [number, number, number];
  readonly wollet_status: (a: number) => bigint;
  readonly wollet_tip: (a: number) => number;
  readonly wollet_neverScanned: (a: number) => number;
  readonly wollet_isAmp0: (a: number) => number;
  readonly __wbg_tip_free: (a: number, b: number) => void;
  readonly tip_height: (a: number) => number;
  readonly tip_hash: (a: number) => [number, number];
  readonly tip_timestamp: (a: number) => number;
  readonly __wbg_wolletbuilder_free: (a: number, b: number) => void;
  readonly wolletbuilder_new: (a: number, b: number) => number;
  readonly wolletbuilder_withMergeThreshold: (a: number, b: number) => number;
  readonly wolletbuilder_withStakingKey: (a: number, b: number, c: number) => number;
  readonly wolletbuilder_withCoinbaseMaturity: (a: number, b: number) => number;
  readonly wolletbuilder_utxoOnly: (a: number, b: number) => number;
  readonly wolletbuilder_withExperimentalStore: (a: number, b: any) => number;
  readonly wolletbuilder_withTxsStore: (a: number, b: any) => number;
  readonly wolletbuilder_setEncryptionTxsStore: (a: number, b: number) => number;
  readonly wolletbuilder_build: (a: number) => [number, number, number];
  readonly __wbg_assetblindingfactor_free: (a: number, b: number) => void;
  readonly assetblindingfactor_fromString: (a: number, b: number) => [number, number, number];
  readonly assetblindingfactor_fromBytes: (a: number, b: number) => [number, number, number];
  readonly assetblindingfactor_zero: () => number;
  readonly assetblindingfactor_toBytes: (a: number) => [number, number];
  readonly assetblindingfactor_toString: (a: number) => [number, number];
  readonly __wbg_valueblindingfactor_free: (a: number, b: number) => void;
  readonly valueblindingfactor_fromString: (a: number, b: number) => [number, number, number];
  readonly valueblindingfactor_fromBytes: (a: number, b: number) => [number, number, number];
  readonly valueblindingfactor_zero: () => number;
  readonly valueblindingfactor_toBytes: (a: number) => [number, number];
  readonly valueblindingfactor_toString: (a: number) => [number, number];
  readonly xchainNewSecret: () => [number, number, number];
  readonly xchainSeqClaimPubkey: (a: number, b: number) => [number, number, number, number];
  readonly xchainBtcRefundPubkey: (a: number, b: number) => [number, number, number, number];
  readonly xchainBtcClaimPubkey: (a: number, b: number) => [number, number, number, number];
  readonly xchainBtcHtlc: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number, number];
  readonly xchainSeqRedeemScript: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number, number, number];
  readonly xchainSeqClaimFee: (a: bigint, b: bigint) => [bigint, number, number];
  readonly xchainSeqClaim: (a: number, b: number, c: number, d: number, e: number, f: bigint, g: number, h: number, i: number, j: number, k: number, l: number, m: number, n: number, o: number, p: bigint, q: number, r: number) => [number, number, number, number];
  readonly xchainBtcRefund: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: bigint, k: bigint, l: number) => [number, number, number, number];
  readonly xchainBtcClaim: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: bigint, k: bigint, l: number, m: number) => [number, number, number, number];
  readonly xchainVerifySeqLeg: (a: number, b: number, c: number, d: number, e: number, f: number, g: bigint, h: bigint) => any;
  readonly xchainClaimDeadlineOk: (a: number, b: number, c: number, d: bigint) => any;
  readonly xchainSeqBroadcast: (a: number, b: number, c: number, d: number) => any;
  readonly xchainFindBtcFunding: (a: number, b: number, c: number, d: number, e: number, f: number) => any;
  readonly __wbg_lastusedindexresponse_free: (a: number, b: number) => void;
  readonly lastusedindexresponse_external: (a: number) => number;
  readonly lastusedindexresponse_internal: (a: number) => number;
  readonly lastusedindexresponse_tip: (a: number) => [number, number];
  readonly __wbg_esploraclient_free: (a: number, b: number) => void;
  readonly esploraclient_new: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number, number];
  readonly esploraclient_setRequestTimeout: (a: number, b: number) => [number, number];
  readonly esploraclient_fullScan: (a: number, b: number) => any;
  readonly esploraclient_fullScanToIndex: (a: number, b: number, c: number) => any;
  readonly esploraclient_broadcastTx: (a: number, b: number) => any;
  readonly esploraclient_broadcast: (a: number, b: number) => any;
  readonly esploraclient_setWaterfallsServerRecipient: (a: number, b: number, c: number) => any;
  readonly esploraclient_waterfallsDescriptor: (a: number, b: number) => any;
  readonly esploraclient_lastUsedIndex: (a: number, b: number) => any;
  readonly __wbg_precision_free: (a: number, b: number) => void;
  readonly precision_new: (a: number) => [number, number, number];
  readonly precision_satsToString: (a: number, b: bigint) => [number, number];
  readonly precision_stringToSats: (a: number, b: number, c: number) => [bigint, number, number];
  readonly __wbg_registry_free: (a: number, b: number) => void;
  readonly __wbg_registrydata_free: (a: number, b: number) => void;
  readonly __wbg_assetmeta_free: (a: number, b: number) => void;
  readonly __wbg_registrypost_free: (a: number, b: number) => void;
  readonly assetmeta_contract: (a: number) => number;
  readonly assetmeta_tx: (a: number) => number;
  readonly registrypost_new: (a: number, b: number) => number;
  readonly registrypost_toString: (a: number) => [number, number];
  readonly registry_new: (a: number, b: number, c: number) => any;
  readonly registry_defaultForNetwork: (a: number, b: number) => any;
  readonly registry_defaultHardcodedForNetwork: (a: number) => [number, number, number];
  readonly registry_fetchWithTx: (a: number, b: number, c: number) => any;
  readonly registry_post: (a: number, b: number) => any;
  readonly registry_get: (a: number, b: number) => number;
  readonly registry_getAssetOfToken: (a: number, b: number) => number;
  readonly registry_addContracts: (a: number, b: number) => [number, number, number];
  readonly registrydata_precision: (a: number) => number;
  readonly registrydata_ticker: (a: number) => [number, number];
  readonly registrydata_name: (a: number) => [number, number];
  readonly registrydata_domain: (a: number) => [number, number];
  readonly stringToQr: (a: number, b: number, c: number) => [number, number, number, number];
  readonly adaptorSign: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number, number, number];
  readonly adaptorComplete: (a: number, b: number, c: number, d: number) => [number, number, number, number];
  readonly adaptorExtract: (a: number, b: number, c: number, d: number) => [number, number, number, number];
  readonly adaptorVerify: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) => [number, number, number];
  readonly __wbg_contract_free: (a: number, b: number) => void;
  readonly contract_new: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number) => [number, number, number];
  readonly contract_toString: (a: number) => [number, number];
  readonly contract_domain: (a: number) => [number, number];
  readonly contract_clone: (a: number) => number;
  readonly __wbg_pricesfetcher_free: (a: number, b: number) => void;
  readonly __wbg_pricesfetcherbuilder_free: (a: number, b: number) => void;
  readonly pricesfetcher_new: () => [number, number, number];
  readonly pricesfetcher_rates: (a: number, b: number) => any;
  readonly __wbg_currencycode_free: (a: number, b: number) => void;
  readonly currencycode_new: (a: number, b: number) => [number, number, number];
  readonly currencycode_name: (a: number) => [number, number];
  readonly currencycode_alpha3: (a: number) => [number, number];
  readonly currencycode_exp: (a: number) => number;
  readonly __wbg_exchangerates_free: (a: number, b: number) => void;
  readonly exchangerates_median: (a: number) => number;
  readonly exchangerates_results: (a: number) => [number, number, number];
  readonly exchangerates_resultsCount: (a: number) => number;
  readonly exchangerates_serialize: (a: number) => [number, number, number, number];
  readonly swapHtlcTree: (a: any) => [number, number, number];
  readonly swapFeePotTree: (a: any) => [number, number, number];
  readonly swapSecretHash: (a: number, b: number) => [number, number, number, number];
  readonly swapClaimCutoffSeconds: () => number;
  readonly swapBuildClaim: (a: any) => [number, number, number, number];
  readonly swapFinishClaim: (a: any) => [number, number, number, number];
  readonly swapExtractSecret: (a: number, b: number, c: number, d: number) => [number, number, number, number];
  readonly gatedOrderTree: (a: any) => [number, number, number];
  readonly __wbg_externalutxo_free: (a: number, b: number) => void;
  readonly externalutxo_new: (a: number, b: number, c: number, d: number, e: number) => [number, number, number];
  readonly __wbg_contracttemplate_free: (a: number, b: number) => void;
  readonly contracttemplate_new: (a: number, b: number, c: number, d: number) => [number, number, number];
  readonly contracttemplate_knownList: () => [number, number, number, number];
  readonly contracttemplate_known: (a: number, b: number) => [number, number, number];
  readonly contracttemplate_knownDescriptor: (a: number, b: number) => [number, number, number, number];
  readonly contracttemplate_hash: (a: number) => [number, number];
  readonly contracttemplate_selfName: (a: number) => [number, number];
  readonly contracttemplate_version: (a: number) => bigint;
  readonly contracttemplate_summary: (a: number) => [number, number];
  readonly contracttemplate_describe: (a: number) => [number, number, number, number];
  readonly __wbg_contractinstance_free: (a: number, b: number) => void;
  readonly contractinstance_new: (a: number, b: number, c: number) => [number, number, number];
  readonly contractinstance_scriptPubkey: (a: number) => [number, number];
  readonly contractinstance_address: (a: number, b: number) => [number, number, number, number];
  readonly contractinstance_addressWithPrefix: (a: number, b: number, c: number) => [number, number, number, number];
  readonly contractinstance_derived: (a: number) => [number, number, number, number];
  readonly contractinstance_paths: (a: number) => [number, number, number, number];
  readonly contractinstance_instance: (a: number) => [number, number, number, number];
  readonly contractinstance_templateHash: (a: number) => [number, number];
  readonly contractinstance_planDrip: (a: number, b: number, c: number, d: number, e: number, f: bigint, g: bigint) => [number, number, number, number];
  readonly contractinstance_dripTier: (a: number, b: bigint) => [bigint, number, number];
  readonly __wbg_contractspend_free: (a: number, b: number) => void;
  readonly contractspend_build: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number) => [number, number, number];
  readonly contractspend_walletCoins: (a: number) => [number, number, number, number];
  readonly contractspend_inputs: (a: number) => [number, number, number, number];
  readonly contractspend_unsignedTx: (a: number) => [number, number];
  readonly contractspend_outputs: (a: number) => [number, number, number, number];
  readonly contractspend_path: (a: number) => [number, number, number, number];
  readonly contractspend_checkLocks: (a: number) => [number, number, number, number];
  readonly __wbg_contractapproval_free: (a: number, b: number) => void;
  readonly contractapproval_prepare: (a: number, b: number, c: number, d: number) => [number, number, number];
  readonly contractapproval_summary: (a: number) => [number, number, number, number];
  readonly contractapproval_digest: (a: number) => [number, number];
  readonly __wbg_pset_free: (a: number, b: number) => void;
  readonly pset_new: (a: number, b: number) => [number, number, number];
  readonly pset_toString: (a: number) => [number, number];
  readonly pset_extractTx: (a: number) => [number, number, number];
  readonly pset_uniqueId: (a: number) => [number, number, number];
  readonly pset_combine: (a: number, b: number) => [number, number];
  readonly pset_inputs: (a: number) => [number, number];
  readonly pset_outputs: (a: number) => [number, number];
  readonly pset_addDetails: (a: number, b: number) => [number, number];
  readonly __wbg_psetinput_free: (a: number, b: number) => void;
  readonly psetinput_previousTxid: (a: number) => number;
  readonly psetinput_previousVout: (a: number) => number;
  readonly psetinput_previousScriptPubkey: (a: number) => number;
  readonly psetinput_redeemScript: (a: number) => number;
  readonly psetinput_issuanceAsset: (a: number) => number;
  readonly psetinput_issuanceToken: (a: number) => number;
  readonly psetinput_issuance: (a: number) => number;
  readonly psetinput_sighash: (a: number) => number;
  readonly psetinput_issuanceIds: (a: number) => [number, number];
  readonly __wbg_psetoutput_free: (a: number, b: number) => void;
  readonly psetoutput_scriptPubkey: (a: number) => number;
  readonly psetoutput_amount: (a: number) => [number, bigint];
  readonly psetoutput_asset: (a: number) => number;
  readonly psetoutput_blinderIndex: (a: number) => number;
  readonly __wbg_balance_free: (a: number, b: number) => void;
  readonly balance_toJSON: (a: number) => [number, number, number];
  readonly balance_entries: (a: number) => [number, number, number];
  readonly balance_toString: (a: number) => [number, number];
  readonly __wbg_bip_free: (a: number, b: number) => void;
  readonly bip_bip49: () => number;
  readonly bip_bip84: () => number;
  readonly bip_bip87: () => number;
  readonly bip_bip86: () => number;
  readonly bip_toString: (a: number) => [number, number];
  readonly __wbg_boltzsessionbuilder_free: (a: number, b: number) => void;
  readonly __wbg_boltzsession_free: (a: number, b: number) => void;
  readonly boltzsessionbuilder_new: (a: number, b: number) => [number, number, number];
  readonly boltzsessionbuilder_createSwapTimeout: (a: number, b: bigint) => number;
  readonly boltzsessionbuilder_timeoutAdvance: (a: number, b: bigint) => number;
  readonly boltzsessionbuilder_mnemonic: (a: number, b: number) => number;
  readonly boltzsessionbuilder_polling: (a: number, b: number) => number;
  readonly boltzsessionbuilder_nextIndexToUse: (a: number, b: number) => number;
  readonly boltzsessionbuilder_referralId: (a: number, b: number, c: number) => number;
  readonly boltzsessionbuilder_apiUrl: (a: number, b: number, c: number) => number;
  readonly boltzsessionbuilder_bitcoinElectrumClient: (a: number, b: number, c: number) => [number, number, number];
  readonly boltzsessionbuilder_randomPreimages: (a: number, b: number) => number;
  readonly boltzsessionbuilder_build: (a: number) => any;
  readonly __wbg_preparepayresponse_free: (a: number, b: number) => void;
  readonly preparepayresponse_serialize: (a: number) => [number, number, number, number];
  readonly preparepayresponse_swapId: (a: number) => [number, number];
  readonly preparepayresponse_uri: (a: number) => [number, number];
  readonly preparepayresponse_uriAddress: (a: number) => [number, number, number];
  readonly preparepayresponse_uriAmount: (a: number) => bigint;
  readonly preparepayresponse_fee: (a: number) => [number, bigint];
  readonly preparepayresponse_completePay: (a: number) => any;
  readonly __wbg_invoice_free: (a: number, b: number) => void;
  readonly invoice_toString: (a: number) => [number, number];
  readonly invoice_amountSats: (a: number) => [bigint, number, number];
  readonly invoice_isBolt11: (a: number) => number;
  readonly invoice_isBolt12: (a: number) => number;
  readonly invoice_bolt11Invoice: (a: number) => [number, number];
  readonly invoice_bolt12Invoice: (a: number) => [number, number];
  readonly __wbg_invoiceresponse_free: (a: number, b: number) => void;
  readonly invoiceresponse_serialize: (a: number) => [number, number, number, number];
  readonly invoiceresponse_bolt11Invoice: (a: number) => [number, number];
  readonly invoiceresponse_swapId: (a: number) => [number, number];
  readonly invoiceresponse_fee: (a: number) => [number, bigint];
  readonly invoiceresponse_completePay: (a: number) => any;
  readonly boltzsession_rescueFile: (a: number) => [number, number, number, number];
  readonly boltzsession_preparePay: (a: number, b: number, c: number) => any;
  readonly boltzsession_fetchBolt12Invoice: (a: number, b: number) => any;
  readonly boltzsession_invoice: (a: number, b: bigint, c: number, d: number, e: number) => any;
  readonly boltzsession_restorePreparePay: (a: number, b: number, c: number) => any;
  readonly boltzsession_restoreInvoice: (a: number, b: number, c: number) => any;
  readonly __wbg_lightningpayment_free: (a: number, b: number) => void;
  readonly lightningpayment_new: (a: number, b: number) => [number, number, number];
  readonly lightningpayment_toString: (a: number) => [number, number];
  readonly lightningpayment_toUriQr: (a: number, b: number) => [number, number, number, number];
  readonly arkNewOwnerNonce: () => [number, number];
  readonly arkLeafKeyPath: (a: number, b: number, c: number) => [number, number, number, number];
  readonly signer_arkLeafKey: (a: number, b: number, c: number, d: number) => [number, number, number];
  readonly signer_arkRestoreKey: (a: number, b: number, c: number, d: number) => [number, number, number];
  readonly arkParseRecord: (a: number, b: number) => [number, number, number];
  readonly __wbg_arkverifier_free: (a: number, b: number) => void;
  readonly arkverifier_new: (a: number, b: any) => [number, number, number];
  readonly arkverifier_verifyLeaf: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number) => [number, number, number];
  readonly arkverifier_verifyRound: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number, number];
  readonly arkverifier_recheck: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number) => [number, number, number];
  readonly __wbg_arkstore_free: (a: number, b: number) => void;
  readonly arkstore_new: (a: any) => number;
  readonly arkstore_putLeaf: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number) => [number, number, number, number];
  readonly arkstore_putRestoredLeaf: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number) => [number, number, number, number];
  readonly arkstore_setRound: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number) => [number, number];
  readonly arkstore_leafIds: (a: number) => [number, number, number, number];
  readonly arkstore_leaf: (a: number, b: number, c: number) => [number, number, number];
  readonly arkstore_putPreimage: (a: number, b: number, c: number, d: number, e: number) => [number, number];
  readonly arkstore_putUnrollAuthorisation: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number];
  readonly arkstore_removeLeaf: (a: number, b: number, c: number) => [number, number];
  readonly arkstore_putPending: (a: number, b: number, c: number, d: number, e: number) => [number, number];
  readonly arkstore_pending: (a: number) => [number, number, number];
  readonly __wbg_fees_free: (a: number, b: number) => void;
  readonly fees_entries: (a: number) => [number, number, number];
  readonly fees_toJSON: (a: number) => [number, number, number];
  readonly fees_toString: (a: number) => [number, number];
  readonly buildCovenantFillTx: (a: any, b: number) => [number, number, number];
  readonly buildCovenantRefundTx: (a: any, b: number) => [number, number, number];
  readonly signer_covenantMakerAddress: (a: number, b: number, c: number) => [number, number, number];
  readonly signer_covenantMakerDescriptor: (a: number) => [number, number, number];
  readonly scriptToAddress: (a: number, b: number, c: number) => [number, number, number, number];
  readonly __wbg_jsstorelink_free: (a: number, b: number) => void;
  readonly jsstorelink_new: (a: any) => number;
  readonly __wbg_jsteststore_free: (a: number, b: number) => void;
  readonly jsteststore_new: (a: any) => number;
  readonly jsteststore_write: (a: number, b: number, c: number, d: number, e: number) => [number, number];
  readonly jsteststore_read: (a: number, b: number, c: number) => [number, number, number, number];
  readonly jsteststore_remove: (a: number, b: number, c: number) => [number, number];
  readonly __wbg_xpub_free: (a: number, b: number) => void;
  readonly xpub_new: (a: number, b: number) => [number, number, number];
  readonly xpub_toString: (a: number) => [number, number];
  readonly xpub_identifier: (a: number) => [number, number];
  readonly xpub_fingerprint: (a: number) => [number, number];
  readonly xpub_isValidWithKeyOrigin: (a: number, b: number) => number;
  readonly arkverifier_verifyCoin: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: any) => [number, number, number];
  readonly arkverifier_coinLineage: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number, number];
  readonly arkverifier_forfeitRefresh: (a: number, b: any, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number, m: any, n: number) => [number, number, number];
  readonly arkverifier_forfeitOffboard: (a: number, b: any, c: any, d: number, e: number, f: number, g: number, h: any, i: number) => [number, number, number];
  readonly arkverifier_releaseRefresh: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number, m: number, n: number, o: number) => [number, number, number];
  readonly arkverifier_releaseOffboard: (a: number, b: number, c: number, d: number, e: number, f: any, g: number, h: number, i: number, j: number) => [number, number, number];
  readonly csfsDigest: (a: any) => [number, number, number, number];
  readonly csfsDescribe: (a: any) => [number, number, number];
  readonly openampComputeAid: (a: any) => [number, number, number, number];
  readonly openampTaggedHash: (a: number, b: number, c: number, d: number) => [number, number, number, number];
  readonly enclaveSighash: (a: number, b: number, c: number, d: any, e: number, f: number, g: number, h: number, i: number, j: number) => [number, number, number, number];
  readonly decodeEnclaveSpend: (a: number, b: number, c: any, d: any) => [number, number, number];
  readonly __wbg_openamp_free: (a: number, b: number) => void;
  readonly openamp_new: (a: number, b: number) => number;
  readonly openamp_computeLocalAid: (a: number, b: any) => [number, number, number, number];
  readonly openamp_registerUser: (a: number, b: any) => any;
  readonly openamp_getUser: (a: number, b: number, c: number) => any;
  readonly openamp_enclaveAddress: (a: number, b: number, c: number, d: number, e: number) => any;
  readonly openamp_balance: (a: number, b: number, c: number, d: number, e: number) => any;
  readonly openamp_assetInfo: (a: number, b: number, c: number) => any;
  readonly openamp_assets: (a: number) => any;
  readonly openamp_createTransfer: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: bigint, i: number, j: number) => any;
  readonly openamp_completeTransfer: (a: number, b: number, c: number, d: any) => any;
  readonly openamp_log: (a: number) => any;
  readonly sequentiaDelegationScript: (a: number, b: number, c: number, d: number) => [number, number, number, number];
  readonly parseDelegationScript: (a: number, b: number) => [number, number, number];
  readonly findDelegationRecords: (a: number, b: number, c: number, d: number) => [number, number, number];
  readonly buildDelegationSpendTx: (a: any, b: number) => [number, number, number];
  readonly buildDelegationCreateTx: (a: any, b: number) => [number, number, number];
  readonly stakeRecordSigning: (a: number, b: number, c: number) => [number, number];
  readonly tapscriptSighash: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number) => [number, number, number, number];
  readonly tapscriptDescribe: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number) => [number, number, number, number];
  readonly __wbg_txoutsecrets_free: (a: number, b: number) => void;
  readonly txoutsecrets_fromExplicit: (a: number, b: bigint) => number;
  readonly txoutsecrets_asset: (a: number) => number;
  readonly txoutsecrets_assetBlindingFactor: (a: number) => number;
  readonly txoutsecrets_value: (a: number) => bigint;
  readonly txoutsecrets_valueBlindingFactor: (a: number) => number;
  readonly txoutsecrets_isExplicit: (a: number) => number;
  readonly txoutsecrets_assetCommitment: (a: number) => [number, number];
  readonly txoutsecrets_valueCommitment: (a: number) => [number, number];
  readonly __wbg_magicroutinghint_free: (a: number, b: number) => void;
  readonly magicroutinghint_address: (a: number) => [number, number];
  readonly magicroutinghint_amount: (a: number) => bigint;
  readonly magicroutinghint_uri: (a: number) => [number, number];
  readonly __wbg_network_free: (a: number, b: number) => void;
  readonly network_mainnet: () => number;
  readonly network_testnet: () => number;
  readonly network_sequentiaTestnet: () => number;
  readonly network_regtest: (a: number) => number;
  readonly network_regtestWithGenesis: (a: number, b: number, c: number) => [number, number, number];
  readonly network_regtestDefault: () => number;
  readonly network_defaultEsploraClient: (a: number) => number;
  readonly network_isMainnet: (a: number) => number;
  readonly network_isTestnet: (a: number) => number;
  readonly network_isRegtest: (a: number) => number;
  readonly network_isSequentia: (a: number) => number;
  readonly network_toString: (a: number) => [number, number];
  readonly network_policyAsset: (a: number) => number;
  readonly network_genesisBlockHash: (a: number) => [number, number];
  readonly network_txBuilder: (a: number) => number;
  readonly network_defaultExplorerUrl: (a: number) => [number, number];
  readonly sequentiaUnbondScript: (a: number, b: number) => [number, number, number, number];
  readonly unbondFeeCap: (a: number, b: number) => [number, number, number, number];
  readonly buildUnbondTx: (a: any, b: number) => [number, number, number];
  readonly buildUnbondClaimTx: (a: any, b: number) => [number, number, number];
  readonly sequentiaCoinbaseMaturity: () => number;
  readonly attributeStakingRewards: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number, number];
  readonly planRewardBatches: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number, number];
  readonly decideRewardConversion: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number, number];
  readonly __wbg_swaprequest_free: (a: number, b: number) => void;
  readonly swaprequest_id: (a: number) => [number, number];
  readonly swaprequest_amountP: (a: number) => bigint;
  readonly swaprequest_assetP: (a: number) => [number, number];
  readonly swaprequest_amountR: (a: number) => bigint;
  readonly swaprequest_assetR: (a: number) => [number, number];
  readonly swaprequest_transaction: (a: number) => [number, number];
  readonly swaprequest_unblindedInputs: (a: number) => [number, number, number];
  readonly swaprequest_toJson: (a: number) => [number, number, number];
  readonly wollet_seqdexSwapRequest: (a: number, b: number, c: bigint, d: number, e: bigint, f: number, g: number, h: bigint, i: bigint) => [number, number, number];
  readonly wollet_seqdexVerifyAccept: (a: number, b: number, c: number) => [number, number];
  readonly sequentiaStakeScript: (a: number, b: number, c: number) => [number, number, number, number];
  readonly __wbg_txbuilder_free: (a: number, b: number) => void;
  readonly txbuilder_finish: (a: number, b: number) => [number, number, number];
  readonly txbuilder_feeRate: (a: number, b: number) => number;
  readonly txbuilder_feeAsset: (a: number, b: number, c: bigint) => number;
  readonly txbuilder_drainLbtcWallet: (a: number) => number;
  readonly txbuilder_drainLbtcTo: (a: number, b: number) => number;
  readonly txbuilder_addLbtcRecipient: (a: number, b: number, c: bigint) => [number, number, number];
  readonly txbuilder_addRecipient: (a: number, b: number, c: bigint, d: number) => [number, number, number];
  readonly txbuilder_addBurn: (a: number, b: bigint, c: number) => number;
  readonly txbuilder_addDataOutput: (a: number, b: number, c: number, d: number) => [number, number, number];
  readonly txbuilder_addExplicitRecipient: (a: number, b: number, c: bigint, d: number) => [number, number, number];
  readonly txbuilder_addStakeOutput: (a: number, b: number, c: number, d: number, e: bigint) => [number, number, number];
  readonly txbuilder_addDelegationOutput: (a: number, b: number, c: number, d: number, e: number, f: bigint) => [number, number, number];
  readonly txbuilder_addRecordAuthorization: (a: number, b: number, c: number, d: bigint) => [number, number, number];
  readonly txbuilder_issueAsset: (a: number, b: bigint, c: number, d: bigint, e: number, f: number) => [number, number, number];
  readonly txbuilder_reissueAsset: (a: number, b: number, c: bigint, d: number, e: number) => [number, number, number];
  readonly txbuilder_setWalletUtxos: (a: number, b: number, c: number) => number;
  readonly txbuilder_toString: (a: number) => [number, number];
  readonly txbuilder_liquidexMake: (a: number, b: number, c: number, d: bigint, e: number) => [number, number, number];
  readonly txbuilder_liquidexTake: (a: number, b: number, c: number) => [number, number, number];
  readonly txbuilder_addInputRangeproofs: (a: number, b: number) => number;
  readonly txbuilder_new: (a: number) => number;
  readonly __wbg_btcscan_free: (a: number, b: number) => void;
  readonly btcscan_balanceSats: (a: number) => bigint;
  readonly btcscan_externalNext: (a: number) => number;
  readonly btcscan_changeNext: (a: number) => number;
  readonly __wbg_btcprepared_free: (a: number, b: number) => void;
  readonly btcprepared_hex: (a: number) => [number, number];
  readonly btcprepared_txid: (a: number) => [number, number];
  readonly btcprepared_feeSats: (a: number) => bigint;
  readonly btcprepared_vsize: (a: number) => bigint;
  readonly btcprepared_inputs: (a: number) => number;
  readonly __wbg_btcwallet_free: (a: number, b: number) => void;
  readonly btcwallet_new: (a: number, b: number) => number;
  readonly btcwallet_address: (a: number, b: number, c: number, d: number, e: number) => [number, number, number, number];
  readonly btcwallet_scan: (a: number, b: number, c: number) => any;
  readonly btcwallet_prepare: (a: number, b: number, c: number, d: number, e: number, f: bigint, g: number) => any;
  readonly btcwallet_broadcast: (a: number, b: number, c: number) => any;
  readonly rust_0_7_free: (a: number) => void;
  readonly rust_0_7_malloc: (a: number) => number;
  readonly rust_0_7_calloc: (a: number, b: number) => number;
  readonly rustsecp256k1_v0_12_context_create: (a: number) => number;
  readonly rustsecp256k1_v0_12_context_destroy: (a: number) => void;
  readonly rustsecp256k1_v0_12_default_illegal_callback_fn: (a: number, b: number) => void;
  readonly rustsecp256k1_v0_12_default_error_callback_fn: (a: number, b: number) => void;
  readonly rustsecp256k1zkp_v0_10_0_default_illegal_callback_fn: (a: number, b: number) => void;
  readonly rustsecp256k1zkp_v0_10_0_default_error_callback_fn: (a: number, b: number) => void;
  readonly rustsecp256k1_v0_10_0_context_create: (a: number) => number;
  readonly rustsecp256k1_v0_10_0_context_destroy: (a: number) => void;
  readonly rustsecp256k1_v0_10_0_default_illegal_callback_fn: (a: number, b: number) => void;
  readonly rustsecp256k1_v0_10_0_default_error_callback_fn: (a: number, b: number) => void;
  readonly __wbindgen_malloc: (a: number, b: number) => number;
  readonly __wbindgen_realloc: (a: number, b: number, c: number, d: number) => number;
  readonly __wbindgen_exn_store: (a: number) => void;
  readonly __externref_table_alloc: () => number;
  readonly __wbindgen_export_4: WebAssembly.Table;
  readonly __wbindgen_export_5: WebAssembly.Table;
  readonly __externref_table_dealloc: (a: number) => void;
  readonly __wbindgen_free: (a: number, b: number, c: number) => void;
  readonly __externref_drop_slice: (a: number, b: number) => void;
  readonly closure2952_externref_shim: (a: number, b: number, c: any) => void;
  readonly wasm_bindgen__convert__closures_____invoke__h3c25c7484968f562: (a: number, b: number) => void;
  readonly closure2019_externref_shim: (a: number, b: number, c: any) => void;
  readonly wasm_bindgen__convert__closures_____invoke__he4358746220713bc: (a: number, b: number) => void;
  readonly closure3821_externref_shim: (a: number, b: number, c: any, d: any) => void;
  readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;
/**
* Instantiates the given `module`, which can either be bytes or
* a precompiled `WebAssembly.Module`.
*
* @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
*
* @returns {InitOutput}
*/
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
* If `module_or_path` is {RequestInfo} or {URL}, makes a request and
* for everything else, calls `WebAssembly.instantiate` directly.
*
* @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
*
* @returns {Promise<InitOutput>}
*/
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
