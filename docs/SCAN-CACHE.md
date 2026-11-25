# Scan checkpoints (v0.8): residual risks

The wallet saves, per address and RPC endpoint list, the walk state after
the settled part of an address's history (transactions at least 10 blocks
deep) and resumes later scans from it. See `src/services/scan-checkpoint.ts`
and `fetchPrlUtxos` in `src/services/pearl-rpc.ts` for the mechanism and
the checks that run before any save.

## Accepted residual risks (owner decision, 2026-11-25)

1. **Checkpoint lifetime: 30 days.** Coin data in a checkpoint is not
   re-verified until the next full walk from index 0, at most 30 days
   after the last one, or until the user presses *Clear saved scan progress*.
   Bad data from an RPC can persist for that long.
2. **Plaintext at rest.** Checkpoints (unspent coins, spend history) are
   stored unencrypted in IndexedDB and kept while the wallet is locked.
   The wallet already stores its addresses in plaintext; the same data
   is public on the chain for anyone who has them.
3. **Mixed-fork checkpoint under repeated deep reorgs or inconsistent
   backends** (final reviews gpt-6-astra RC1-1, gpt-6.2-sol rc1 High).
   Each verification call proves its block was on the main chain when it
   answered, not that all blocks belong to one chain. A node flipping
   between deep forks during verification, or one RPC URL fronting
   backends with different chain views, can get a checkpoint mixing two
   forks saved. **Consequence:** later scans resume from it, so the
   wallet shows a wrong balance (coins from the orphaned fork, or missing
   coins of the real chain) and Send / Combine may pick coins the node
   then rejects as missing or spent; no funds move on a rejected send.
   Bounded by (1). As of 2026-11-24 the default RPC hostname is served by
   a single node. `network.ts` calls the hostname a load balancer
   because it is designed to front a pool later; adding backends behind
   it would widen this risk. Closing it fully needs header-chain
   (SPV-style) verification in the browser.

## Rollout edge (rc1 review gpt-6.2-sol, confirmed in Chromium)

A tab still running v0.7.1 when v0.8 upgrades the database can wipe the
wallet with its old transaction, which can't see the checkpoint table, so
rows survive the wipe. Mitigations in v0.8: the app drops all rows when it
starts with no wallet stored; a scan under a different stored wallet
clears the table (owner claim). Restoring the SAME wallet before either
runs reuses its own checkpoints, which are that wallet's public chain
data and still pass every resume check. No wrong balance results. Only
until v0.7.1 tabs are gone.

## Known, pre-existing (also in v0.7.1)

- The node lists mempool transactions in a different order per request,
  so offset pagination over a large unconfirmed set can skip one.

## Behaviour changes to know about

- Page caps bound the requests of one call. With a checkpoint, a later
  call continues where the last stopped, so a heavy address completes
  over several loads; a warm call can be complete where a cold call with
  the same cap was not.
- Verification and saving run in the background after the scan returns.
  Closing the tab before they finish (first visit of a heavy wallet: up
  to a couple of minutes) means nothing is saved and the next load is a
  full scan again.
