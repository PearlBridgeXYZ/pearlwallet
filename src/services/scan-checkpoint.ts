// Persistent scan checkpoints: a per-address cache of the SETTLED start of
// its history, so a reload reads only what changed since the last visit.
//
// The node returns an address's history oldest-first
// (searchrawtransactions skip/count, btcd addrindex order), mempool last.
// A checkpoint is the walk state after the first `count` transactions,
// all of them at least CHECKPOINT_MIN_CONFIRMATIONS deep when saved:
//   - the address's unspent outputs at that point (outpoint, value, script),
//   - outpoints seen paying the address and spent within the prefix
//     (outpoint → spender txid), for spentBy,
//   - outputs dropped for a missing script (count and outpoints),
//   - the anchor: txid and block hash of transaction `count - 1`.
//
// Resuming (services/pearl-rpc fetchPrlUtxos) re-reads from skip
// `count - 1`: the first transaction returned must be the anchor, in the
// same block, still confirmed. A block still on the main chain fixes every
// earlier block, so the prefix is unchanged. Any mismatch discards the
// checkpoint and walks the address from the start.
//
// Nothing here is secret: the wallet already stores its addresses in
// plaintext (keystore publicData) and this is public chain data for them.
// Wipe and replacing the wallet clear the table (storage/db.ts). Keyed by
// the RPC endpoint list, so a custom RPC never shares checkpoints with the
// default one. Storage failures never fail a scan: no checkpoint is read
// and nothing is saved.

import type { ScanCheckpointRecord } from "../storage/db";
import { SCAN_GEN_KEY, scanGenRecord, type ScanGenRecord } from "../storage/scan-gen";

/** Depth a transaction needs before it can enter a checkpoint. */
export const CHECKPOINT_MIN_CONFIRMATIONS = 10;
/** Checkpoints older than this are ignored (full walk, then re-saved). */
export const CHECKPOINT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
/** Only histories at least one full page long are worth a checkpoint:
 *  shorter ones are read in one request either way. */
export const CHECKPOINT_MIN_TXS = 100;

export interface ScanCheckpoint {
  count: number;
  anchorTxid: string;
  anchorBlockhash: string;
  /** "txid:vout" → unspent output paying the address. */
  utxos: Map<string, { valueGrains: bigint; scriptHex: string }>;
  /** "txid:vout" (lowercase) → spender txid (lowercase); outputs that paid
   *  the address and were spent within the prefix. */
  spentBy: Map<string, string>;
  /** Outputs paying the address that had no usable script. */
  noScript: Set<string>;
  savedAt: number;
  /** Start of the last walk from index 0 this checkpoint descends from;
   *  CHECKPOINT_MAX_AGE_MS counts from here, so a poisoned or stale prefix
   *  is re-read from scratch at least monthly. */
  fullScanAt: number;
}

export interface CheckpointStore {
  get(key: string): Promise<ScanCheckpointRecord | ScanGenRecord | undefined>;
  /** The current fence: generation token ("" = no row) and stored wallet
   *  (keystore primary address), as one string; null when no wallet is
   *  stored (nothing may be saved). */
  readFence(): Promise<string | null>;
  /** Writes `rec` only while readFence() still equals `fence`, checked in
   *  the same read-write transaction as the write. */
  putIfFence(rec: ScanCheckpointRecord, fence: string, invalidates?: string | null): Promise<boolean>;
  /** Deletes the row only if it still has this anchor (not a row another
   *  tab wrote after this walk rejected the old one). */
  deleteIfAnchor(key: string, anchorTxid: string): Promise<void>;
  /** Deletes every checkpoint and writes a new generation token. */
  clear(): Promise<void>;
}

// Loaded lazily: storage/db imports modules that import pearl-rpc, which
// imports this file.
const dexie = async () => (await import("../storage/db")).db;
type Db = Awaited<ReturnType<typeof dexie>>;
async function fenceOf(db: Db): Promise<string | null> {
  const g = (await db.scanCheckpoints.get(SCAN_GEN_KEY)) as ScanGenRecord | undefined;
  const wallet = (await db.keystore.get("primary"))?.publicData?.pearlAddress;
  if (typeof wallet !== "string" || wallet === "") return null;
  return JSON.stringify([g?.token ?? "", wallet]);
}
const dexieStore: CheckpointStore = {
  get: async (key) => (await dexie()).scanCheckpoints.get(key),
  readFence: async () => {
    const db = await dexie();
    return db.transaction("rw", [db.keystore, db.scanCheckpoints], async () => {
      const wallet = (await db.keystore.get("primary"))?.publicData?.pearlAddress;
      const g = (await db.scanCheckpoints.get(SCAN_GEN_KEY)) as ScanGenRecord | undefined;
      if (typeof wallet !== "string" || wallet === "") {
        // No wallet stored (e.g. wiped by an older build that can't see
        // this table): nothing here belongs to anyone — drop the rows.
        if (g?.owner !== undefined || (await db.scanCheckpoints.count()) > (g ? 1 : 0)) {
          await db.scanCheckpoints.clear();
          await db.scanCheckpoints.put(scanGenRecord());
        }
        return null;
      }
      if (!g || g.owner !== wallet) {
        // Rows of another (or an unknown) wallet: drop them and claim.
        await db.scanCheckpoints.clear();
        await db.scanCheckpoints.put(scanGenRecord(wallet));
      }
      return fenceOf(db);
    });
  },
  putIfFence: async (rec, fence, invalidates) => {
    const db = await dexie();
    return db.transaction("rw", [db.keystore, db.scanCheckpoints], async () => {
      const now = await fenceOf(db);
      if (now === null || now !== fence) return false;
      const existing = await db.scanCheckpoints.get(rec.key);
      if (!replaces(existing, rec, invalidates ?? null)) return false;
      await db.scanCheckpoints.put(rec);
      return true;
    });
  },
  deleteIfAnchor: async (key, anchorTxid) => {
    const db = await dexie();
    await db.transaction("rw", db.scanCheckpoints, async () => {
      const row = (await db.scanCheckpoints.get(key)) as ScanCheckpointRecord | undefined;
      if (row && row.v === 1 && row.anchorTxid === anchorTxid) await db.scanCheckpoints.delete(key);
    });
  },
  clear: async () => {
    const db = await dexie();
    await db.transaction("rw", [db.keystore, db.scanCheckpoints], async () => {
      const wallet = (await db.keystore.get("primary"))?.publicData?.pearlAddress;
      await db.scanCheckpoints.clear();
      await db.scanCheckpoints.put(scanGenRecord(typeof wallet === "string" && wallet ? wallet : undefined));
    });
  },
};

let store: CheckpointStore = dexieStore;
let disabled = false;

/** Test hook: swap the backing store (undefined → IndexedDB); also
 *  forgets this session's rejected rows. */
export function _setCheckpointStoreForTests(s?: CheckpointStore): void {
  store = s ?? dexieStore;
  rejected.clear();
}

/** Test hook / kill switch: when true no checkpoint is read or written. */
export function _setCheckpointsDisabledForTests(v: boolean): void {
  disabled = v;
}

/** Background saves can land out of order: a record replaces a stored one
 *  only if it is at least as long, or descends from a newer full walk
 *  (a re-walk after a failed anchor). Checked inside the write txn. */
export function replaces(
  existing: ScanCheckpointRecord | ScanGenRecord | undefined,
  rec: ScanCheckpointRecord,
  invalidates: string | null = null,
  now: number = Date.now(),
): boolean {
  if (!existing || existing.v !== 1) return true;
  // The walk that wrote `rec` rejected this very row (anchor mismatch).
  if (invalidates !== null && existing.anchorTxid === invalidates) return true;
  // An expired row is no longer used; anything fresh replaces it.
  if (now - existing.fullScanAt > CHECKPOINT_MAX_AGE_MS) return true;
  return rec.count >= existing.count;
}

// Rows this session already rejected (anchor mismatch), in case deleting
// them failed: not tried again until the page reloads.
const rejected = new Set<string>();

export function checkpointKey(trustKey: string, address: string): string {
  return `v1|${trustKey}|${address}`;
}

const HEX64 = /^[0-9a-f]{64}$/;
const OUTPOINT = /^[0-9a-f]{64}:\d{1,6}$/;
const SCRIPT = /^[0-9a-f]+$/;
const GRAINS = /^\d{1,20}$/;

/** Parses a stored record; null on any shape problem (treated as absent). */
export function parseCheckpoint(raw: ScanCheckpointRecord | ScanGenRecord | undefined, now: number): ScanCheckpoint | null {
  if (!raw || raw.v !== 1) return null;
  const rec = raw;
  if (!Number.isSafeInteger(rec.count) || rec.count < CHECKPOINT_MIN_TXS) return null;
  if (!Number.isFinite(rec.savedAt) || rec.savedAt > now) return null;
  if (!Number.isFinite(rec.fullScanAt) || rec.fullScanAt > rec.savedAt || now - rec.fullScanAt > CHECKPOINT_MAX_AGE_MS) return null;
  if (typeof rec.anchorTxid !== "string" || !HEX64.test(rec.anchorTxid)) return null;
  if (typeof rec.anchorBlockhash !== "string" || !HEX64.test(rec.anchorBlockhash)) return null;
  if (!Array.isArray(rec.utxos) || !Array.isArray(rec.spentBy) || !Array.isArray(rec.noScript)) return null;
  const utxos = new Map<string, { valueGrains: bigint; scriptHex: string }>();
  for (const u of rec.utxos) {
    if (!Array.isArray(u) || u.length !== 3) return null;
    const [op, grains, script] = u;
    if (typeof op !== "string" || !OUTPOINT.test(op)) return null;
    if (typeof grains !== "string" || !GRAINS.test(grains)) return null;
    if (typeof script !== "string" || !SCRIPT.test(script)) return null;
    const valueGrains = BigInt(grains);
    // Zero is a real output value the walk keeps (rc1 review RC1-2).
    if (valueGrains < 0n || utxos.has(op)) return null;
    utxos.set(op, { valueGrains, scriptHex: script });
  }
  const spentBy = new Map<string, string>();
  for (const s of rec.spentBy) {
    if (!Array.isArray(s) || s.length !== 2) return null;
    const [op, spender] = s;
    if (typeof op !== "string" || !OUTPOINT.test(op)) return null;
    if (typeof spender !== "string" || !HEX64.test(spender)) return null;
    if (utxos.has(op)) return null; // spent and unspent at once
    spentBy.set(op, spender);
  }
  const noScript = new Set<string>();
  for (const op of rec.noScript) {
    if (typeof op !== "string" || !OUTPOINT.test(op)) return null;
    noScript.add(op);
  }
  return {
    count: rec.count,
    anchorTxid: rec.anchorTxid,
    anchorBlockhash: rec.anchorBlockhash,
    utxos,
    spentBy,
    noScript,
    savedAt: rec.savedAt,
    fullScanAt: rec.fullScanAt,
  };
}

export interface LoadedCheckpoint {
  checkpoint: ScanCheckpoint | null;
  /** Fence (generation + stored wallet) at load time; null = storage
   *  unreadable or no wallet stored (never save). */
  generation: string | null;
}

/** Reads the generation token, then the checkpoint. A scan captures both
 *  BEFORE its first page, so a clear at any later point fences its save. */
/** Storage is optional: a read that hasn't answered by then (blocked
 *  IndexedDB open, busy transaction) is treated as no checkpoint. */
export const CHECKPOINT_READ_TIMEOUT_MS = 2_000;

export async function loadCheckpoint(
  key: string,
  now: number = Date.now(),
  signal?: AbortSignal,
): Promise<LoadedCheckpoint> {
  const none: LoadedCheckpoint = { checkpoint: null, generation: null };
  if (disabled || signal?.aborted) return none;
  const read = (async (): Promise<LoadedCheckpoint> => {
    const generation = await store.readFence();
    // No fence (no wallet stored): no checkpoint is used either.
    if (generation === null) return none;
    const checkpoint = parseCheckpoint(await store.get(key), now);
    if (checkpoint && rejected.has(`${key}#${checkpoint.anchorTxid}#${checkpoint.anchorBlockhash}`)) {
      return { checkpoint: null, generation };
    }
    return { checkpoint, generation };
  })().catch(() => none);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const fallback = new Promise<LoadedCheckpoint>((resolve) => {
    timer = setTimeout(() => resolve(none), CHECKPOINT_READ_TIMEOUT_MS);
    onAbort = () => resolve(none);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([read, fallback]);
  } finally {
    clearTimeout(timer);
    if (onAbort) signal?.removeEventListener("abort", onAbort);
  }
}

/** Saves `cp` unless the table was cleared (new generation) since the
 *  scan read `generation`. Returns whether it was written. */
export async function saveCheckpoint(
  key: string,
  cp: Omit<ScanCheckpoint, "savedAt">,
  generation: string | null,
  now: number = Date.now(),
  invalidates: string | null = null,
): Promise<boolean> {
  if (disabled || generation === null || cp.count < CHECKPOINT_MIN_TXS) return false;
  const rec: ScanCheckpointRecord = {
    key,
    v: 1,
    count: cp.count,
    anchorTxid: cp.anchorTxid,
    anchorBlockhash: cp.anchorBlockhash,
    utxos: [...cp.utxos].map(([op, u]) => [op, u.valueGrains.toString(), u.scriptHex]),
    spentBy: [...cp.spentBy],
    noScript: [...cp.noScript],
    savedAt: now,
    fullScanAt: cp.fullScanAt,
  };
  // Never store what we could not read back.
  if (!parseCheckpoint(rec, now)) return false;
  try {
    // Bounded like the read: a write still pending when this gives up can
    // only commit if its own transaction still sees the same fence.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const gaveUp = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), CHECKPOINT_READ_TIMEOUT_MS);
    });
    try {
      const saved = await Promise.race([store.putIfFence(rec, generation, invalidates), gaveUp]);
      // A row this session rejected earlier and has now re-verified and
      // saved is usable again (e.g. same anchor after a transient miss).
      if (saved) rejected.delete(`${key}#${rec.anchorTxid}#${rec.anchorBlockhash}`);
      return saved;
    } finally {
      clearTimeout(timer);
    }
  } catch {
    // Storage full / private mode / no IndexedDB: nothing new is saved (an
    // older checkpoint, if any, stays and is verified as usual).
    return false;
  }
}

export async function dropCheckpoint(key: string, anchorTxid: string, anchorBlockhash: string): Promise<void> {
  if (disabled) return;
  // Keyed by txid AND block: after a reorg the same tx can come back in a
  // new block, and that new checkpoint is valid.
  rejected.add(`${key}#${anchorTxid}#${anchorBlockhash}`);
  try {
    await store.deleteIfAnchor(key, anchorTxid);
  } catch {
    // ignore: `rejected` keeps this session from retrying the row
  }
}

/** App start with no wallet stored: drop any rows left behind (e.g. a
 *  wipe by an older build that can't see this table). Best-effort. */
export async function sweepOrphanCheckpoints(): Promise<void> {
  if (disabled) return;
  try {
    await store.readFence(); // no wallet → clears the table
  } catch {
    // optional storage
  }
}

/** Settings → "Clear saved scan progress": forget every checkpoint. */
export async function clearScanCheckpoints(): Promise<void> {
  await store.clear();
}
