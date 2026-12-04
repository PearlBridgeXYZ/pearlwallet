// v0.8 — persistent scan checkpoints (services/scan-checkpoint.ts +
// services/pearl-rpc fetchPrlUtxos).
//
// The invariant: a walk that resumes from a checkpoint returns exactly what
// a walk from index 0 returns over the same history — same coins, values,
// scripts, spentBy, droppedNoScript, used, degraded. Every way a
// checkpoint can be wrong (reorg, shorter history, -5, expiry, corrupt
// record, other RPC) must fall back to that full walk.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  fetchPrlUtxos as fetchPrlUtxosRaw,
  pearlRpcTrustKey,
  _clearChainTipCacheForTests,
  _flushCheckpointSavesForTests,
  _checkpointSavePendingForTests,
  type PrlUtxoSet,
} from "../src/services/pearl-rpc";

/** A walk plus its background checkpoint verification/save. */
async function fetchPrlUtxos(...args: Parameters<typeof fetchPrlUtxosRaw>): Promise<PrlUtxoSet> {
  try {
    return await fetchPrlUtxosRaw(...args);
  } finally {
    await _flushCheckpointSavesForTests();
  }
}
import { SCAN_GEN_KEY, type ScanGenRecord } from "../src/storage/scan-gen";
import {
  _setCheckpointStoreForTests,
  _setCheckpointsDisabledForTests,
  CHECKPOINT_MAX_AGE_MS,
  CHECKPOINT_MIN_CONFIRMATIONS,
  checkpointKey,
  clearScanCheckpoints,
  loadCheckpoint,
  replaces,
  type CheckpointStore,
} from "../src/services/scan-checkpoint";
import type { ScanCheckpointRecord } from "../src/storage/db";
import { clearBalanceMemory } from "../src/state/balance-memory";
import { useUI } from "../src/state/ui-store";

const ADDR = "prl1pcheckpointtestaddress000000000000000000000000000000000";
const SCRIPT = "5120" + "ab".repeat(32);

interface Tx {
  txid: string;
  blockhash?: string;
  confirmations: number;
  vin: Array<{ txid?: string; vout?: number }>;
  vout: Array<{ value: number; n: number; scriptPubKey: { address?: string; hex?: string } }>;
}

// ── deterministic PRNG ────────────────────────────────────────────────────
function rng(seed: number) {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 4294967296;
  };
}
let hexSeq = 0;
const TAG: Record<string, string> = { b: "b1", t: "a1", f: "f1" };
const hex64 = (tag: string) => (TAG[tag]! + (++hexSeq).toString(16).padStart(60, "0")).padStart(64, "0");

/** A chain-ordered history for ADDR: blocks, then a mempool tail. Spends
 *  only outputs that appear earlier (topological). */
function makeHistory(
  seed: number,
  nTx: number,
  mempool = 0,
  tipHeight = 10_000,
  noScriptRate = 0,
): { txs: Tx[]; heights: number[]; expected: Set<string> } {
  const r = rng(seed);
  const txs: Tx[] = [];
  const heights: number[] = [];
  const unspent: string[] = [];
  const noScriptOuts = new Set<string>();
  let height = tipHeight - Math.max(nTx, 1) - 5;
  let blockhash = hex64("b");
  for (let i = 0; i < nTx + mempool; i++) {
    const inMempool = i >= nTx;
    if (!inMempool && r() < 0.4) {
      height++;
      blockhash = hex64("b");
    }
    const txid = hex64("t");
    const vin: Tx["vin"] = [];
    if (r() < 0.2) vin.push({}); // coinbase-like
    const nIn = Math.floor(r() * 3);
    for (let k = 0; k < nIn; k++) {
      if (unspent.length > 0 && r() < 0.6) {
        const at = Math.floor(r() * unspent.length);
        const [t, v] = unspent.splice(at, 1)[0]!.split(":");
        vin.push({ txid: t, vout: Number(v) });
      } else {
        vin.push({ txid: hex64("f"), vout: Math.floor(r() * 4) });
      }
    }
    const vout: Tx["vout"] = [];
    const nOut = 1 + Math.floor(r() * 3);
    for (let n = 0; n < nOut; n++) {
      const ours = r() < 0.7;
      const value = Math.floor(r() * 5_000_000_000) / 1e8 + 0.00000001;
      const noScript = ours && r() < noScriptRate;
      if (noScript) noScriptOuts.add(`${txid}:${n}`);
      vout.push({
        value,
        n,
        scriptPubKey: ours ? (noScript ? { address: ADDR } : { address: ADDR, hex: SCRIPT }) : { address: "prl1pother", hex: SCRIPT },
      });
      if (ours) unspent.push(`${txid}:${n}`);
    }
    txs.push(
      inMempool
        ? { txid, confirmations: 0, vin, vout }
        : { txid, blockhash, confirmations: 0, vin, vout },
    );
    heights.push(inMempool ? -1 : height);
  }
  setTip(txs, heights, tipHeight);
  // Independent oracle: the generator's own unspent set (minus outputs the
  // wallet can't spend for lack of a script), not the wallet's fold.
  const expected = new Set(unspent.filter((o) => !noScriptOuts.has(o)));
  return { txs, heights, expected };
}

function setTip(txs: Tx[], heights: number[], tip: number): void {
  txs.forEach((t, i) => {
    t.confirmations = heights[i]! < 0 ? 0 : tip - heights[i]! + 1;
  });
}

// ── fake node ─────────────────────────────────────────────────────────────
let history: Tx[] = [];
let requests: number[] = []; // skips requested
let failNext: ((skip: number) => unknown) | null = null;
let urls: string[] = [];
let failUrl: ((url: string, body: { method: string; params: unknown[] }) => boolean) | null = null;
// Chain tip the fake node reports; getblockhash(h) = blockAt(h) unless reorged.
let tipHeight = 50_000;
let reorgedBelow = -1; // heights <= this return a different hash
let onChainCall: ((method: string) => void) | null = null;
const orphaned = new Set<string>();
const blockAt = (h: number) => (h <= reorgedBelow ? "e" : "d") + h.toString(16).padStart(63, "0");

function jsonResp(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function installNode(): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { method: string; params: unknown[]; id: unknown };
      urls.push(String(url));
      if (failUrl && failUrl(String(url), body)) return new Response("busy", { status: 503 });
      if (body.method === "getblockchaininfo") {
        onChainCall?.(body.method);
        return jsonResp({ result: { blocks: tipHeight, bestblockhash: blockAt(tipHeight) }, error: null, id: body.id });
      }
      if (body.method === "getblockheader") {
        onChainCall?.(body.method);
        const h = body.params[0] as string;
        // Main-chain membership: blocks of the node's CURRENT history only.
        if (!history.some((t) => t.blockhash === h) || orphaned.has(h)) {
          return jsonResp({ result: null, error: { code: -32603, message: "block is not in the main chain" }, id: body.id });
        }
        return jsonResp({ result: { hash: h, confirmations: 1 }, error: null, id: body.id });
      }
      if (body.method === "getblockhash") {
        onChainCall?.(body.method);
        return jsonResp({ result: blockAt(body.params[0] as number), error: null, id: body.id });
      }
      if (body.method !== "searchrawtransactions") return jsonResp({ result: null, error: null, id: body.id });
      const skip = body.params[2] as number;
      const count = body.params[3] as number;
      requests.push(skip);
      if (failNext) {
        const out = failNext(skip);
        if (out !== undefined) return jsonResp(out);
      }
      if (history.length === 0 || skip >= history.length) {
        if (history.length === 0) {
          return jsonResp({ result: null, error: { code: -5, message: "No information available about address" }, id: body.id });
        }
        return jsonResp({ result: [], error: null, id: body.id });
      }
      return jsonResp({ result: structuredClone(history.slice(skip, skip + count)), error: null, id: body.id });
    }),
  );
}

// ── in-memory checkpoint store ────────────────────────────────────────────
let mem = new Map<string, ScanCheckpointRecord | ScanGenRecord>();
let storeFails = false;
let genSeq = 0;
const memStore: CheckpointStore = {
  get: async (k) => {
    if (storeFails) throw new Error("E_STORE");
    return mem.has(k) ? structuredClone(mem.get(k)) : undefined;
  },
  // Same rule as the IndexedDB store: generation token + stored wallet.
  readFence: async () => fence(true),
  putIfFence: async (rec, f, invalidates) => {
    if (storeFails) throw new Error("E_STORE");
    const now = fence(false);
    if (now === null || now !== f) return false;
    if (!replaces(mem.get(rec.key), rec, invalidates ?? null)) return false;
    mem.set(rec.key, structuredClone(rec));
    return true;
  },
  deleteIfAnchor: async (k, anchor) => {
    const row = mem.get(k) as ScanCheckpointRecord | undefined;
    if (row && row.v === 1 && row.anchorTxid === anchor) mem.delete(k);
  },
  clear: async () => {
    mem.clear();
    mem.set(SCAN_GEN_KEY, { key: SCAN_GEN_KEY, v: 0, token: `g${++genSeq}`, owner: storedWallet ?? undefined });
  },
};
let storedWallet: string | null = "prl1pwallet";
function fence(claim: boolean): string | null {
  if (storeFails) throw new Error("E_STORE");
  let g = mem.get(SCAN_GEN_KEY) as ScanGenRecord | undefined;
  if (!storedWallet) {
    if (claim) {
      mem.clear();
      mem.set(SCAN_GEN_KEY, { key: SCAN_GEN_KEY, v: 0, token: `g${++genSeq}` });
    }
    return null;
  }
  if (claim && (!g || g.owner !== storedWallet)) {
    mem.clear();
    g = { key: SCAN_GEN_KEY, v: 0, token: `g${++genSeq}`, owner: storedWallet };
    mem.set(SCAN_GEN_KEY, g);
  }
  return JSON.stringify([g?.token ?? "", storedWallet]);
}
/** Checkpoint rows only (the generation row excluded). */
const rows = () => [...mem.keys()].filter((k) => k !== SCAN_GEN_KEY).length;
const cpRec = (k: string) => mem.get(k) as ScanCheckpointRecord | undefined;

const KEY = () => checkpointKey(pearlRpcTrustKey(), ADDR);

/** Order-independent view of a result for equality checks. */
function norm(r: PrlUtxoSet) {
  return {
    utxos: r.utxos.map((u) => `${u.txid}:${u.vout}=${u.valueGrains}/${u.scriptHex}`).sort(),
    degraded: r.degraded,
    droppedNoScript: r.droppedNoScript,
    used: r.used,
    spentBy: [...(r.spentBy ?? new Map())].map(([k, v]) => `${k}>${v}`).sort(),
  };
}

async function fullWalk(opts: { maxPages?: number } = {}): Promise<PrlUtxoSet> {
  _setCheckpointsDisabledForTests(true);
  try {
    return await fetchPrlUtxos(ADDR, opts);
  } finally {
    _setCheckpointsDisabledForTests(false);
  }
}

beforeEach(() => {
  mem = new Map();
  storeFails = false;
  storedWallet = "prl1pwallet";
  failNext = null;
  history = [];
  requests = [];
  tipHeight = 50_000;
  reorgedBelow = -1;
  onChainCall = null;
  orphaned.clear();
  urls = [];
  failUrl = null;
  useUI.setState({ pearlRpcOverride: "" });
  _clearChainTipCacheForTests();
  _setCheckpointStoreForTests(memStore);
  _setCheckpointsDisabledForTests(false);
  installNode();
});
afterEach(async () => {
  // No background save may leak into the next test.
  await _flushCheckpointSavesForTests();
  _setCheckpointStoreForTests(undefined);
  vi.unstubAllGlobals();
});

describe("checkpoint resume equals a full walk", () => {
  it("randomized histories: save, grow, resume — identical results, far fewer requests", async () => {
    for (let seed = 1; seed <= 40; seed++) {
      mem.clear();
      const nTx = 200 + Math.floor(rng(seed * 7)() * 900);
      const { txs, heights, expected } = makeHistory(seed, nTx + 150, 3);
      // First visit: only the first nTx confirmed txs exist (+ mempool tail).
      history = txs.slice(0, nTx);
      setTip(history, heights, heights[nTx - 1]! + 2);
      const first = await fetchPrlUtxos(ADDR, { maxPages: 200 });
      expect(norm(first)).toEqual(norm(await fullWalk({ maxPages: 200 })));
      const saved = cpRec(KEY());
      expect(saved, `seed ${seed}`).toBeDefined();
      // Never caches the last MIN_CONFIRMATIONS-1 blocks.
      const tipNow = heights[nTx - 1]! + 2;
      for (let i = 0; i < saved!.count; i++) {
        expect(tipNow - heights[i]! + 1).toBeGreaterThanOrEqual(CHECKPOINT_MIN_CONFIRMATIONS);
      }

      // Later visit: the chain grew, old mempool confirmed, new mempool.
      history = txs;
      setTip(history, heights, heights[txs.length - 4]! + 1);
      requests = [];
      const resumed = await fetchPrlUtxos(ADDR, { maxPages: 200 });
      const resumedSkips = requests;
      requests = [];
      const full = await fullWalk({ maxPages: 200 });
      expect(norm(resumed), `seed ${seed}`).toEqual(norm(full));
      // And both match the generator's own model of the history.
      expect(new Set(resumed.utxos.map((u) => `${u.txid}:${u.vout}`)), `seed ${seed} oracle`).toEqual(expected);
      // Resumed from the anchor, never re-read from the start.
      expect(resumedSkips[0]).toBe(saved!.count - 1);
      expect(resumedSkips).not.toContain(0);
      expect(resumedSkips.length).toBeLessThanOrEqual(Math.ceil((txs.length - saved!.count + 1) / 100) + 1);
      expect(cpRec(KEY())!.count).toBeGreaterThanOrEqual(saved!.count);
    }
  });

  it("a 6,000-tx address resumes in one request when nothing changed", async () => {
    const { txs } = makeHistory(99, 6_000, 0);
    history = txs;
    await fetchPrlUtxos(ADDR, { maxPages: 200 });
    expect(cpRec(KEY())!.count).toBe(6_000);
    requests = [];
    const again = await fetchPrlUtxos(ADDR, { maxPages: 200 });
    expect(requests).toEqual([5_999]);
    expect(norm(again)).toEqual(norm(await fullWalk({ maxPages: 200 })));
  });

  it("the page cap no longer hides coins for good: each capped walk extends the checkpoint", async () => {
    const { txs } = makeHistory(5, 450, 0);
    history = txs;
    const full = await fullWalk({ maxPages: 200 });
    const r1 = await fetchPrlUtxos(ADDR, { maxPages: 2 });
    expect(r1.degraded).toBe(true);
    expect(cpRec(KEY())!.count).toBe(200);
    const r2 = await fetchPrlUtxos(ADDR, { maxPages: 2 });
    expect(r2.degraded).toBe(true);
    expect(cpRec(KEY())!.count).toBe(399);
    const r3 = await fetchPrlUtxos(ADDR, { maxPages: 2 });
    expect(r3.degraded).toBe(false);
    expect(norm(r3)).toEqual(norm(full));
  });

  it("histories under one page are never checkpointed (same single request as before)", async () => {
    const { txs } = makeHistory(3, 99, 0);
    history = txs;
    await fetchPrlUtxos(ADDR);
    expect(rows()).toBe(0);
    expect(requests).toEqual([0]);
  });

  it("unsettled and mempool txs never enter a checkpoint", async () => {
    const { txs, heights } = makeHistory(8, 300, 5);
    history = txs;
    const tip = heights[299]! + 1; // last block has 1 confirmation
    setTip(history, heights, tip);
    await fetchPrlUtxos(ADDR, { maxPages: 200 });
    const cp = cpRec(KEY())!;
    const lastIn = history[cp.count - 1]!;
    expect(lastIn.confirmations).toBeGreaterThanOrEqual(CHECKPOINT_MIN_CONFIRMATIONS);
    expect(history[cp.count]!.confirmations).toBeLessThan(CHECKPOINT_MIN_CONFIRMATIONS);
    expect(cp.anchorTxid).toBe(lastIn.txid);
  });
});

describe("recent and mempool txs are folded in together", () => {
  it("a mempool spend listed BEFORE its funding tx, across a page boundary, still spends it", async () => {
    const { txs } = makeHistory(41, 250, 0);
    history = txs.slice(0, 199);
    const fundId = "c1".padEnd(64, "0");
    const spendId = "c2".padEnd(64, "0");
    // Node order: the spend at index 199 (last of page 2), its funding tx at 200 (page 3).
    history.push({ txid: spendId, confirmations: 0, vin: [{ txid: fundId, vout: 0 }], vout: [] });
    history.push({ txid: fundId, confirmations: 0, vin: [], vout: [{ value: 5, n: 0, scriptPubKey: { address: ADDR, hex: SCRIPT } }] });
    for (const walk of [() => fullWalk({ maxPages: 200 }), () => fetchPrlUtxos(ADDR, { maxPages: 200 }), () => fetchPrlUtxos(ADDR, { maxPages: 200 })]) {
      const r = await walk();
      expect(r.utxos.find((u) => u.txid === fundId)).toBeUndefined();
      expect(r.spentBy?.get(`${fundId}:0`)).toBe(spendId);
    }
  });
});

describe("a wrong checkpoint falls back to the full walk", () => {
  async function seeded() {
    const { txs, heights } = makeHistory(21, 400, 0);
    history = txs;
    setTip(history, heights, heights[399]! + 20);
    await fetchPrlUtxos(ADDR, { maxPages: 200 });
    const cp = cpRec(KEY())!;
    expect(cp.count).toBe(400);
    return { txs, heights, cp };
  }

  it("reorg: the anchor's block changed → walked from 0, new checkpoint", async () => {
    const { cp } = await seeded();
    history = structuredClone(history);
    history[cp.count - 1]!.blockhash = "cd".repeat(32);
    history[cp.count - 1]!.vout[0]!.value = 77; // different content after the reorg
    requests = [];
    const r = await fetchPrlUtxos(ADDR, { maxPages: 200 });
    expect(requests[0]).toBe(cp.count - 1);
    expect(requests[1]).toBe(0);
    expect(norm(r)).toEqual(norm(await fullWalk({ maxPages: 200 })));
    expect(cpRec(KEY())!.anchorBlockhash).toBe("cd".repeat(32));
  });

  it("anchor replaced by another tx at the same position → walked from 0", async () => {
    const { cp } = await seeded();
    history = structuredClone(history);
    history[cp.count - 1]!.txid = "ef".repeat(32);
    const r = await fetchPrlUtxos(ADDR, { maxPages: 200 });
    expect(norm(r)).toEqual(norm(await fullWalk({ maxPages: 200 })));
  });

  it("anchor unconfirmed (deep reorg put it back in the mempool) → walked from 0", async () => {
    const { cp } = await seeded();
    history = structuredClone(history);
    history[cp.count - 1]!.confirmations = 0;
    requests = [];
    await fetchPrlUtxos(ADDR, { maxPages: 200 });
    expect(requests[1]).toBe(0);
  });

  it("history now shorter than the checkpoint → walked from 0", async () => {
    await seeded();
    history = history.slice(0, 150);
    const r = await fetchPrlUtxos(ADDR, { maxPages: 200 });
    expect(norm(r)).toEqual(norm(await fullWalk({ maxPages: 200 })));
    expect(cpRec(KEY())!.count).toBe(150);
  });

  it("node knows no history (-5) → walked from 0, reported unused", async () => {
    await seeded();
    history = [];
    const r = await fetchPrlUtxos(ADDR, { maxPages: 200 });
    expect(r).toMatchObject({ utxos: [], used: false, degraded: false });
    expect(mem.has(KEY())).toBe(false);
  });

  it("an oversized resume page is not trusted → walked from 0, nothing saved from it", async () => {
    const { cp } = await seeded();
    failNext = (skip) =>
      skip === cp.count - 1 ? { result: Array.from({ length: 600 }, () => history[cp.count - 1]), error: null } : undefined;
    requests = [];
    await fetchPrlUtxos(ADDR, { maxPages: 200 });
    expect(requests[1]).toBe(0);
  });

  it("expired (full walk older than 30 days) → walked from 0; resumes keep the original full-walk time", async () => {
    const { cp } = await seeded();
    const t0 = cp.fullScanAt;
    // A resume that grows the checkpoint keeps fullScanAt.
    const more = makeHistory(22, 200, 0, 30_000).txs;
    history = [...history, ...more];
    setTip(history, history.map((_, i) => i), history.length + 20);
    await fetchPrlUtxos(ADDR, { maxPages: 200 });
    expect(cpRec(KEY())!.fullScanAt).toBe(t0);
    // Age it past the limit.
    const rec = cpRec(KEY())!;
    mem.set(KEY(), { ...rec, fullScanAt: Date.now() - CHECKPOINT_MAX_AGE_MS - 1, savedAt: Date.now() - 1 });
    requests = [];
    await fetchPrlUtxos(ADDR, { maxPages: 200 });
    expect(requests[0]).toBe(0);
    expect(cpRec(KEY())!.fullScanAt).toBeGreaterThan(Date.now() - 60_000);
  });

  it("corrupt or tampered records are ignored", async () => {
    const { cp } = await seeded();
    const bad: Array<Partial<ScanCheckpointRecord>> = [
      { v: 2 as 1 },
      { count: 5 },
      { anchorTxid: "zz" },
      { utxos: [["x", "1", SCRIPT]] },
      { utxos: [[`${"aa".repeat(32)}:0`, "-1", SCRIPT]] },
      { utxos: [[`${"aa".repeat(32)}:0`, "1", "nothex"]] },
      { spentBy: [[cp.utxos[0]?.[0] ?? `${"aa".repeat(32)}:0`, "bb".repeat(32)]], utxos: cp.utxos.length ? cp.utxos : [[`${"aa".repeat(32)}:0`, "1", SCRIPT]] },
      { savedAt: Date.now() + 60_000 },
      { fullScanAt: cp.savedAt + 1 },
    ];
    for (const patch of bad) {
      mem.set(KEY(), { ...cp, ...patch } as ScanCheckpointRecord);
      expect((await loadCheckpoint(KEY())).checkpoint, JSON.stringify(Object.keys(patch))).toBeNull();
    }
  });

  it("a checkpoint saved through another RPC endpoint set is never used", () => {
    expect(checkpointKey("https://rpc.pearlbridge.xyz/", ADDR)).not.toBe(
      checkpointKey("https://my-node.example/ https://rpc.pearlbridge.xyz/", ADDR),
    );
    expect(KEY()).toContain(pearlRpcTrustKey());
  });
});

describe("review r1 (gpt-6-astra F2–F4): what a save requires", () => {
  async function heavy(seed: number) {
    const { txs } = makeHistory(seed, 300, 0);
    history = txs;
    return txs;
  }

  it("F2: a reorg at or below the starting tip during the walk → nothing saved", async () => {
    await heavy(51);
    failNext = (skip) => {
      if (skip === 100) reorgedBelow = tipHeight; // the block at the start tip changes
      return undefined;
    };
    const r = await fetchPrlUtxos(ADDR, { maxPages: 200 });
    expect(r.utxos.length).toBeGreaterThan(0);
    expect(rows()).toBe(0);
  });

  it("F2: the tip moved more than MIN_CONFIRMATIONS-1 blocks during the walk → nothing saved", async () => {
    await heavy(52);
    failNext = (skip) => {
      if (skip === 200) tipHeight += CHECKPOINT_MIN_CONFIRMATIONS;
      return undefined;
    };
    await fetchPrlUtxos(ADDR, { maxPages: 200 });
    expect(rows()).toBe(0);
    // A quiet chain saves (tip moved less than the margin).
    failNext = (skip) => {
      if (skip === 200) tipHeight += CHECKPOINT_MIN_CONFIRMATIONS - 1;
      return undefined;
    };
    await fetchPrlUtxos(ADDR, { maxPages: 200 });
    expect(rows()).toBe(1);
  });

  it("F2: the chain checks failing (node can't answer them) → nothing saved, scan unaffected", async () => {
    await heavy(53);
    failUrl = (_u, b) => b.method === "getblockhash";
    const r = await fetchPrlUtxos(ADDR, { maxPages: 200 });
    failUrl = null;
    expect(norm(r)).toEqual(norm(await fullWalk({ maxPages: 200 })));
    expect(rows()).toBe(0);
  });

  it("F3: changing the RPC setting mid-walk does not change the walk's endpoints", async () => {
    await heavy(54);
    failNext = (skip) => {
      if (skip === 100) useUI.setState({ pearlRpcOverride: "https://pearlbridge.xyz/" });
      return undefined;
    };
    await fetchPrlUtxos(ADDR, { maxPages: 200 });
    expect(new Set(urls)).toEqual(new Set(["https://rpc.pearlbridge.xyz/"]));
    expect(cpRec(checkpointKey("https://rpc.pearlbridge.xyz/", ADDR))).toBeDefined();
    expect(rows()).toBe(1);
  });

  it("F3: pages answered by two endpoints (failover mid-walk) → nothing saved", async () => {
    useUI.setState({ pearlRpcOverride: "https://pearlbridge.xyz/" });
    await heavy(55);
    failUrl = (u, b) => u.startsWith("https://pearlbridge.xyz") && b.method === "searchrawtransactions" && b.params[2] === 100;
    const r = await fetchPrlUtxos(ADDR, { maxPages: 200 });
    expect(new Set(urls).size).toBe(2);
    expect(r.utxos.length).toBeGreaterThan(0);
    expect(rows()).toBe(0);
  });

  it("F4: Rescan from scratch while a walk runs → that walk saves nothing", async () => {
    await heavy(56);
    await clearScanCheckpoints(); // a generation exists
    let cleared: Promise<void> | null = null;
    failNext = (skip) => {
      if (skip === 100) cleared = clearScanCheckpoints();
      return undefined;
    };
    await fetchPrlUtxos(ADDR, { maxPages: 200 });
    await cleared;
    expect(rows()).toBe(0);
    // The next walk (new generation read at its start) saves again.
    failNext = null;
    await fetchPrlUtxos(ADDR, { maxPages: 200 });
    expect(rows()).toBe(1);
  });

  it("F4: a wipe (keystore row deleted, table cleared) during the walk → nothing saved", async () => {
    await heavy(57);
    failNext = (skip) => {
      if (skip === 100) {
        mem.clear();
        storedWallet = null;
      }
      return undefined;
    };
    await fetchPrlUtxos(ADDR, { maxPages: 200 });
    expect(rows()).toBe(0);
  });

  it("F4: another tab replaced the wallet during the walk → nothing saved", async () => {
    await heavy(59);
    failNext = (skip) => {
      if (skip === 100) storedWallet = "prl1panotherwallet";
      return undefined;
    };
    await fetchPrlUtxos(ADDR, { maxPages: 200 });
    expect(rows()).toBe(0);
  });

  it("no wallet stored → never saved, and rows left behind are neither used nor kept", async () => {
    await heavy(60);
    await fetchPrlUtxos(ADDR, { maxPages: 200 });
    expect(rows()).toBe(1);
    storedWallet = null; // e.g. wiped by an older build that can't see the table
    requests = [];
    await fetchPrlUtxos(ADDR, { maxPages: 200 });
    expect(requests[0]).toBe(0);
    expect(rows()).toBe(0);
  });

  it("a store reporting no wallet never hands out a checkpoint, even if a row is still there", async () => {
    await heavy(72);
    await fetchPrlUtxos(ADDR, { maxPages: 200 });
    expect(rows()).toBe(1);
    _setCheckpointStoreForTests({ ...memStore, readFence: async () => null });
    expect(await loadCheckpoint(KEY())).toEqual({ checkpoint: null, generation: null });
  });

  it("a failing chain-tip read doesn't hold up the walk and isn't retried by every walk", async () => {
    await heavy(71);
    failUrl = (_u, b) => b.method === "getblockchaininfo";
    let tipCalls = 0;
    const realFail = failUrl;
    failUrl = (u, b) => {
      if (b.method === "getblockchaininfo") tipCalls++;
      return realFail(u, b);
    };
    const r1 = await fetchPrlUtxos(ADDR, { maxPages: 200 });
    const afterFirst = tipCalls;
    await fetchPrlUtxos(ADDR, { maxPages: 200 });
    expect(tipCalls).toBe(afterFirst); // second walk used the cached failure
    expect(norm(r1)).toEqual(norm(await fullWalk({ maxPages: 200 })));
    expect(rows()).toBe(0);
  });

  it("F1: a confirmed spend listed before its funding tx inside one walk still spends it", async () => {
    const { txs } = makeHistory(58, 250, 0);
    const fund = { ...txs[120]!, vout: [{ value: 3, n: 0, scriptPubKey: { address: ADDR, hex: SCRIPT } }] };
    const spend = { ...txs[119]!, vin: [{ txid: fund.txid, vout: 0 }] };
    // Put the spend on page 1 and the funding tx on page 2, both settled.
    const h = [...txs];
    h[99] = spend;
    h[119] = txs[99]!;
    h[120] = fund;
    history = h;
    const r = await fetchPrlUtxos(ADDR, { maxPages: 200 });
    expect(r.utxos.find((u) => u.txid === fund.txid && u.vout === 0)).toBeUndefined();
    expect(r.spentBy?.get(`${fund.txid}:0`)).toBe(spend.txid);
  });
});

describe("review r1 (gpt-6.2-sol): second round", () => {
  it("histories with scriptless outputs: resume == full walk == oracle; the prefix stops before them", async () => {
    for (let seed = 70; seed < 80; seed++) {
      mem.clear();
      const { txs, expected } = makeHistory(seed, 600, 2, 10_000, 0.01);
      history = txs;
      const a = await fetchPrlUtxos(ADDR, { maxPages: 200 });
      const b = await fetchPrlUtxos(ADDR, { maxPages: 200 });
      expect(norm(b)).toEqual(norm(a));
      expect(norm(a)).toEqual(norm(await fullWalk({ maxPages: 200 })));
      expect(new Set(a.utxos.map((u) => `${u.txid}:${u.vout}`))).toEqual(expected);
      const cp = cpRec(KEY());
      if (cp) expect(cp.noScript).toEqual([]);
    }
  });

  it("M: an output that came back without its script stays outside the checkpoint; a later full answer restores the coin", async () => {
    const { txs } = makeHistory(61, 300, 0, 10_000, 0);
    history = structuredClone(txs);
    const victim = history[20]!;
    const k = victim.vout.findIndex((o) => o.scriptPubKey.address === ADDR);
    victim.vout = victim.vout.map((o, i) => (i === Math.max(k, 0) ? { ...o, scriptPubKey: { address: ADDR } } : o));
    await fetchPrlUtxos(ADDR, { maxPages: 200 });
    expect(cpRec(KEY())?.count ?? 0).toBeLessThanOrEqual(20);
    history = txs; // the node now returns the script
    const warm = await fetchPrlUtxos(ADDR, { maxPages: 200 });
    expect(norm(warm)).toEqual(norm(await fullWalk({ maxPages: 200 })));
    expect(warm.droppedNoScript).toBe(0);
  });

  it("M: rows of another wallet (e.g. left by an older build's wipe) are cleared on the next scan", async () => {
    const { txs } = makeHistory(62, 300, 0);
    history = txs;
    storedWallet = "prl1pwalletX";
    await fetchPrlUtxos(ADDR, { maxPages: 200 });
    expect(rows()).toBe(1);
    storedWallet = "prl1pwalletY"; // wiped by a v0.7 tab and restored as Y
    requests = [];
    await fetchPrlUtxos(ADDR, { maxPages: 200 });
    expect(requests[0]).toBe(0); // X's checkpoint was not used
    expect((mem.get(SCAN_GEN_KEY) as ScanGenRecord).owner).toBe("prl1pwalletY");
  });

  it("L: a page with more rows than requested saves nothing", async () => {
    const { txs } = makeHistory(63, 400, 0);
    history = txs;
    failNext = (skip) => (skip === 100 ? { result: txs.slice(100, 250), error: null } : undefined);
    await fetchPrlUtxos(ADDR, { maxPages: 200 });
    expect(rows()).toBe(0);
  });

  it("L: a storage read that never answers falls back to a plain walk", async () => {
    const { txs } = makeHistory(64, 300, 0);
    history = txs;
    _setCheckpointStoreForTests({ ...memStore, readFence: () => new Promise(() => {}) });
    const t = Date.now();
    const r = await fetchPrlUtxos(ADDR, { maxPages: 200 });
    expect(Date.now() - t).toBeLessThan(5_000);
    expect(norm(r)).toEqual(norm(await fullWalk({ maxPages: 200 })));
    expect(rows()).toBe(0);
  }, 10_000);

  it("L: a save that never answers doesn't hang the walk", async () => {
    const { txs } = makeHistory(66, 300, 0);
    history = txs;
    _setCheckpointStoreForTests({ ...memStore, putIfFence: () => new Promise(() => {}) });
    const t = Date.now();
    const r = await fetchPrlUtxos(ADDR, { maxPages: 200 });
    expect(Date.now() - t).toBeLessThan(5_000);
    expect(norm(r)).toEqual(norm(await fullWalk({ maxPages: 200 })));
  }, 10_000);

  it("M: a walk aborted after its last page was delivered rejects and saves nothing", async () => {
    const { txs } = makeHistory(65, 250, 0);
    history = txs;
    const ac = new AbortController();
    failNext = (skip) => {
      if (skip === 200) ac.abort();
      return undefined;
    };
    await expect(fetchPrlUtxos(ADDR, { maxPages: 200, signal: ac.signal })).rejects.toBeTruthy();
    expect(rows()).toBe(0);
  });

  it("r2 R2-1: the node switched chains and back during the walk (A → B → A) → nothing saved", async () => {
    const { txs } = makeHistory(67, 300, 0);
    // Page 1 is served from fork B: same positions, B's blocks and content.
    const forkB = structuredClone(txs.slice(0, 100)).map((t) => ({ ...t, blockhash: t.blockhash!.replace("b1", "b9") }));
    forkB[10]!.vout = [{ value: 42, n: 0, scriptPubKey: { address: ADDR, hex: SCRIPT } }];
    history = txs;
    failNext = (skip) => (skip === 0 ? { result: forkB, error: null } : undefined);
    await fetchPrlUtxos(ADDR, { maxPages: 200 });
    expect(rows()).toBe(0);
    // Same schedule without the fork saves (the check isn't simply failing).
    failNext = null;
    await fetchPrlUtxos(ADDR, { maxPages: 200 });
    expect(rows()).toBe(1);
  });

  it("r2 R2-1: extending a checkpoint whose anchor block was orphaned meanwhile → nothing saved", async () => {
    const { txs, heights } = makeHistory(68, 400, 0);
    history = txs.slice(0, 300);
    setTip(history, heights, heights[299]! + 20);
    await fetchPrlUtxos(ADDR, { maxPages: 200 });
    const before = cpRec(KEY())!;
    history = txs;
    setTip(history, heights, heights[399]! + 20);
    orphaned.add(before.anchorBlockhash);
    failNext = (skip) => {
      // Resume page sees the anchor; the block leaves the main chain right after.
      return undefined;
    };
    await fetchPrlUtxos(ADDR, { maxPages: 200 });
    expect(cpRec(KEY())!.count).toBe(before.count);
  });

  it("r2 R2-2: a delete that never answers doesn't stall anchor-mismatch recovery", async () => {
    const { txs } = makeHistory(69, 300, 0);
    history = txs;
    await fetchPrlUtxos(ADDR, { maxPages: 200 });
    history = structuredClone(txs);
    history[cpRec(KEY())!.count - 1]!.blockhash = "cd".repeat(32);
    _setCheckpointStoreForTests({ ...memStore, deleteIfAnchor: () => new Promise(() => {}) });
    const t = Date.now();
    const r = await fetchPrlUtxosRaw(ADDR, { maxPages: 200 });
    expect(Date.now() - t).toBeLessThan(5_000);
    expect(norm(r)).toEqual(norm(await fullWalk({ maxPages: 200 })));
  }, 10_000);
});

describe("background verify + save (delta review 4857f3a, sonnet-5.5)", () => {
  it("the walk returns without waiting for the background checks", async () => {
    const { txs } = makeHistory(81, 300, 0);
    history = txs;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    // Hold every getblockheader until released.
    const realFetch = globalThis.fetch;
    vi.stubGlobal("fetch", async (u: string, init?: RequestInit) => {
      if (String(init?.body).includes("getblockheader")) await gate;
      return realFetch(u, init);
    });
    const t = Date.now();
    const r = await fetchPrlUtxosRaw(ADDR, { maxPages: 200 });
    expect(Date.now() - t).toBeLessThan(2_000);
    expect(r.utxos.length).toBeGreaterThan(0);
    expect(_checkpointSavePendingForTests(KEY())).toBe(true);
    expect(rows()).toBe(0);
    release();
    await _flushCheckpointSavesForTests();
    expect(rows()).toBe(1);
  });

  it("a lock or wipe while the background checks run → nothing saved", async () => {
    const { txs } = makeHistory(82, 300, 0);
    history = txs;
    let once = false;
    onChainCall = (m) => {
      if (m === "getblockheader" && !once) {
        once = true;
        clearBalanceMemory();
      }
    };
    await fetchPrlUtxos(ADDR, { maxPages: 200 });
    expect(rows()).toBe(0);
  });

  it("background checks answered by another endpoint (failover) → nothing saved", async () => {
    useUI.setState({ pearlRpcOverride: "https://pearlbridge.xyz/" });
    const { txs } = makeHistory(83, 300, 0);
    history = txs;
    failUrl = (u, b) => u.startsWith("https://pearlbridge.xyz") && b.method === "getblockheader";
    await fetchPrlUtxos(ADDR, { maxPages: 200 });
    expect(urls.some((u) => u.startsWith("https://rpc.pearlbridge.xyz"))).toBe(true);
    expect(rows()).toBe(0);
  });

  it("two walks of one address while a save is verifying start one verification", async () => {
    const { txs } = makeHistory(84, 300, 0);
    history = txs;
    let headers = 0;
    onChainCall = (m) => {
      if (m === "getblockheader") headers++;
    };
    await Promise.all([fetchPrlUtxosRaw(ADDR, { maxPages: 200 }), fetchPrlUtxosRaw(ADDR, { maxPages: 200 })]);
    await _flushCheckpointSavesForTests();
    expect(headers).toBe(3); // 3 pages, verified once
    expect(rows()).toBe(1);
  });

  it("a shorter checkpoint replaces a longer one only if its walk rejected that row, or the row expired", () => {
    const now = 10 * 24 * 3600 * 1000;
    const base = { key: "k", v: 1 as const, anchorTxid: "a".repeat(64), anchorBlockhash: "b".repeat(64), utxos: [], spentBy: [], noScript: [], savedAt: now - 2 };
    const long = { ...base, count: 400, fullScanAt: now - 5 };
    const short = { ...base, anchorTxid: "c".repeat(64), count: 150, fullScanAt: now - 1 };
    expect(replaces(long, { ...base, count: 300, fullScanAt: now - 5 }, null, now)).toBe(false);
    expect(replaces(long, { ...base, count: 400, fullScanAt: now - 5 }, null, now)).toBe(true);
    expect(replaces(long, { ...base, count: 500, fullScanAt: now - 5 }, null, now)).toBe(true);
    // rc1 sol: a later, shallower independent cold walk no longer wins.
    expect(replaces(long, short, null, now)).toBe(false);
    expect(replaces(long, short, "a".repeat(64), now)).toBe(true);
    expect(replaces(long, short, "f".repeat(64), now)).toBe(false);
    expect(replaces({ ...long, fullScanAt: now - CHECKPOINT_MAX_AGE_MS - 1 }, short, null, now)).toBe(true);
    expect(replaces(undefined, short, null, now)).toBe(true);
  });
});

describe("rc2 synthesis (fable-5.2)", () => {
  it("a rejected anchor block doesn't block the same tx re-mined in another block", async () => {
    const { dropCheckpoint } = await import("../src/services/scan-checkpoint");
    const { txs } = makeHistory(111, 300, 0);
    history = txs;
    await fetchPrlUtxos(ADDR, { maxPages: 200 });
    const rec = cpRec(KEY())!;
    await dropCheckpoint(KEY(), rec.anchorTxid, "cd".repeat(32)); // the old block, rejected
    mem.set(KEY(), rec); // same txid, its current (valid) block
    expect((await loadCheckpoint(KEY())).checkpoint?.anchorTxid).toBe(rec.anchorTxid);
  });

  it("sweepOrphanCheckpoints drops rows when no wallet is stored", async () => {
    const { sweepOrphanCheckpoints } = await import("../src/services/scan-checkpoint");
    const { txs } = makeHistory(112, 300, 0);
    history = txs;
    await fetchPrlUtxos(ADDR, { maxPages: 200 });
    expect(rows()).toBe(1);
    storedWallet = null;
    await sweepOrphanCheckpoints();
    expect(rows()).toBe(0);
  });
});

describe("pre-prod review (sonnet-5.5)", () => {
  it("F-1: a malformed row on a resumed first page is a malformed-response error, not a raw TypeError", async () => {
    const { txs } = makeHistory(121, 300, 0);
    history = txs;
    await fetchPrlUtxos(ADDR, { maxPages: 200 });
    const cp = cpRec(KEY())!;
    failNext = (skip) => (skip === cp.count - 1 ? { result: [history[cp.count - 1], 7], error: null } : undefined);
    await expect(fetchPrlUtxosRaw(ADDR, { maxPages: 200 })).rejects.toThrow(/malformed/);
  });

  it("F-2: a checkpoint re-saved with the same anchor after a miss is used again this session", async () => {
    const { dropCheckpoint } = await import("../src/services/scan-checkpoint");
    const { txs } = makeHistory(122, 300, 0);
    history = txs;
    await fetchPrlUtxos(ADDR, { maxPages: 200 });
    const rec = cpRec(KEY())!;
    await dropCheckpoint(KEY(), rec.anchorTxid, rec.anchorBlockhash); // transient miss
    expect((await loadCheckpoint(KEY())).checkpoint).toBeNull();
    await fetchPrlUtxos(ADDR, { maxPages: 200 }); // full walk, same anchor, saved
    expect((await loadCheckpoint(KEY())).checkpoint?.anchorTxid).toBe(rec.anchorTxid);
  });
});

describe("rc1 review (gpt-6-astra) RC1-2", () => {
  it("a zero-value output in the settled history doesn't stop the checkpoint; resume == full walk", async () => {
    const { txs } = makeHistory(91, 300, 0);
    history = structuredClone(txs);
    history[50]!.vout.push({ value: 0, n: history[50]!.vout.length, scriptPubKey: { address: ADDR, hex: SCRIPT } });
    const a = await fetchPrlUtxos(ADDR, { maxPages: 200 });
    expect(rows()).toBe(1);
    expect(a.utxos.some((u) => u.valueGrains === 0n)).toBe(true);
    const b = await fetchPrlUtxos(ADDR, { maxPages: 200 });
    expect(norm(b)).toEqual(norm(a));
    expect(norm(a)).toEqual(norm(await fullWalk({ maxPages: 200 })));
  });
});

describe("rc1 reviews (gpt-6.2-sol, sonnet-5.5): lows", () => {
  it("a silent chain-tip method can't hold up the first history page beyond its deadline", async () => {
    const { txs } = makeHistory(101, 300, 0);
    history = txs;
    const realFetch = globalThis.fetch;
    vi.stubGlobal("fetch", (u: string, init?: RequestInit) => {
      if (String(init?.body).includes("getblockchaininfo")) {
        return new Promise((_, reject) =>
          init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))),
        );
      }
      return realFetch(u, init);
    });
    const t = Date.now();
    const r = await fetchPrlUtxos(ADDR, { maxPages: 200 });
    expect(Date.now() - t).toBeLessThan(6_000);
    expect(r.utxos.length).toBeGreaterThan(0);
    expect(rows()).toBe(0);
  }, 15_000);

  it("an already-aborted signal returns from the checkpoint read at once", async () => {
    _setCheckpointStoreForTests({ ...memStore, readFence: () => new Promise(() => {}) });
    const ac = new AbortController();
    ac.abort();
    const t = Date.now();
    expect(await loadCheckpoint(KEY(), Date.now(), ac.signal)).toEqual({ checkpoint: null, generation: null });
    expect(Date.now() - t).toBeLessThan(500);
  });

  it("a 'no history' answer that lands after abort rejects instead of reporting an unused address", async () => {
    history = [];
    const ac = new AbortController();
    failNext = () => {
      ac.abort();
      return undefined;
    };
    await expect(fetchPrlUtxos(ADDR, { maxPages: 200, signal: ac.signal })).rejects.toBeTruthy();
  });

  it("a page that isn't an array of transactions is an error, not an empty address", async () => {
    history = makeHistory(102, 50, 0).txs;
    failNext = (skip) => (skip === 0 ? { result: { length: 0 }, error: null } : undefined);
    await expect(fetchPrlUtxosRaw(ADDR, { maxPages: 200 })).rejects.toBeTruthy();
  });

  it("a page with more rows than requested marks the walk degraded", async () => {
    const { txs } = makeHistory(103, 400, 0);
    history = txs;
    failNext = (skip) => (skip === 100 ? { result: txs.slice(100, 250), error: null } : undefined);
    const r = await fetchPrlUtxos(ADDR, { maxPages: 200 });
    expect(r.degraded).toBe(true);
  });

  it("an anchor miss deletes only the row it rejected, never one another tab wrote meanwhile", async () => {
    const { txs } = makeHistory(104, 300, 0);
    history = txs;
    await fetchPrlUtxos(ADDR, { maxPages: 200 });
    const stale = cpRec(KEY())!;
    history = structuredClone(txs);
    history[stale.count - 1]!.blockhash = "cd".repeat(32);
    // Another tab replaces the row with a different anchor before our delete lands.
    _setCheckpointStoreForTests({
      ...memStore,
      deleteIfAnchor: async (k, a) => {
        mem.set(k, { ...stale, anchorTxid: "ee".repeat(32) });
        return memStore.deleteIfAnchor(k, a);
      },
    });
    await fetchPrlUtxosRaw(ADDR, { maxPages: 200 });
    expect(cpRec(KEY())!.anchorTxid).toBe("ee".repeat(32));
  });

  it("a rejected row whose delete failed is not tried again this session; the new walk's save replaces it", async () => {
    const { txs } = makeHistory(105, 300, 0);
    history = txs;
    await fetchPrlUtxos(ADDR, { maxPages: 200 });
    const stale = cpRec(KEY())!;
    history = structuredClone(txs).slice(0, 250);
    history[stale.count - 1 > 249 ? 249 : stale.count - 1]!.blockhash = "cd".repeat(32);
    _setCheckpointStoreForTests({ ...memStore, deleteIfAnchor: async () => { throw new Error("E_STORE"); } });
    await fetchPrlUtxos(ADDR, { maxPages: 200 });
    // The shorter, valid checkpoint replaced the longer rejected one.
    expect(cpRec(KEY())!.count).toBeLessThan(stale.count);
    requests = [];
    _setCheckpointStoreForTests({ ...memStore, deleteIfAnchor: async () => { throw new Error("E_STORE"); } });
    mem.set(KEY(), stale); // the stale row comes back (delete never worked)
    await dropAndReload();
    async function dropAndReload() {
      // Simulate: same session, the walk already rejected `stale` once.
      const { dropCheckpoint } = await import("../src/services/scan-checkpoint");
      await dropCheckpoint(KEY(), stale.anchorTxid, stale.anchorBlockhash);
      expect((await loadCheckpoint(KEY())).checkpoint).toBeNull();
    }
  });
});

describe("saving is conservative and never breaks a scan", () => {
  it("storage failure: the walk still returns the full result", async () => {
    const { txs } = makeHistory(31, 300, 0);
    history = txs;
    storeFails = true;
    const r = await fetchPrlUtxos(ADDR, { maxPages: 200 });
    storeFails = false;
    expect(norm(r)).toEqual(norm(await fullWalk({ maxPages: 200 })));
    expect(rows()).toBe(0);
  });

  it("a lock / wipe during the walk saves nothing", async () => {
    const { txs } = makeHistory(32, 300, 0);
    history = txs;
    failNext = (skip) => {
      if (skip === 100) clearBalanceMemory();
      return undefined;
    };
    await fetchPrlUtxos(ADDR, { maxPages: 200 });
    expect(rows()).toBe(0);
  });

  it("an oversized page anywhere in the walk taints it: nothing saved", async () => {
    const { txs } = makeHistory(33, 300, 0);
    history = txs;
    failNext = (skip) => (skip === 100 ? { result: Array.from({ length: 600 }, (_, i) => txs[i % 300]), error: null } : undefined);
    const r = await fetchPrlUtxos(ADDR, { maxPages: 200 });
    expect(r.degraded).toBe(true);
    expect(rows()).toBe(0);
  });

  it("an aborted walk saves nothing", async () => {
    const { txs } = makeHistory(34, 300, 0);
    history = txs;
    const ac = new AbortController();
    failNext = (skip) => {
      if (skip === 100) ac.abort();
      return undefined;
    };
    await expect(fetchPrlUtxos(ADDR, { maxPages: 200, signal: ac.signal })).rejects.toBeTruthy();
    expect(rows()).toBe(0);
  });

  it("Rescan from scratch: clearScanCheckpoints forgets everything", async () => {
    const { txs } = makeHistory(35, 300, 0);
    history = txs;
    await fetchPrlUtxos(ADDR, { maxPages: 200 });
    expect(rows()).toBe(1);
    await clearScanCheckpoints();
    expect(rows()).toBe(0);
    requests = [];
    await fetchPrlUtxos(ADDR, { maxPages: 200 });
    expect(requests[0]).toBe(0);
  });
});
