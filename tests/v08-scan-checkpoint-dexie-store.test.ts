// v0.8 — the IndexedDB checkpoint store's generation fence (review r1
// gpt-6-astra F4), exercised through the real dexieStore code against a
// Map-backed fake of storage/db (no IndexedDB in the node test runner).

import { describe, it, expect, vi, beforeEach } from "vitest";

const rows = new Map<string, Record<string, unknown>>();
const order: string[] = [];
const wallet = vi.hoisted(() => ({ current: "prl1pwallet" as string | null }));
vi.mock("../src/storage/db", () => {
  const scanCheckpoints = {
    get: async (k: string) => (rows.has(k) ? structuredClone(rows.get(k)) : undefined),
    put: async (r: Record<string, unknown>) => {
      order.push(`put:${String(r.key)}`);
      rows.set(String(r.key), structuredClone(r));
    },
    delete: async (k: string) => {
      rows.delete(k);
    },
    clear: async () => {
      order.push("clear");
      rows.clear();
    },
    count: async () => rows.size,
  };
  const keystore = {
    get: async (k: string) => (k === "primary" && wallet.current ? { id: "primary", publicData: { pearlAddress: wallet.current } } : undefined),
  };
  // Serialised like IndexedDB read-write transactions on one store.
  let chain: Promise<unknown> = Promise.resolve();
  const transaction = (_mode: string, _tables: unknown, fn: () => Promise<unknown>) => {
    const run = chain.then(fn);
    chain = run.catch(() => undefined);
    return run;
  };
  return { db: { scanCheckpoints, keystore, transaction } };
});

import { saveCheckpoint, loadCheckpoint, clearScanCheckpoints, checkpointKey, dropCheckpoint } from "../src/services/scan-checkpoint";
import { SCAN_GEN_KEY } from "../src/storage/scan-gen";

const KEY = checkpointKey("https://rpc.pearlbridge.xyz/", "prl1pdexietest");
const cp = () => ({
  count: 150,
  anchorTxid: "aa".repeat(32),
  anchorBlockhash: "bb".repeat(32),
  utxos: new Map([[`${"cc".repeat(32)}:0`, { valueGrains: 5n, scriptHex: "5120" + "dd".repeat(32) }]]),
  spentBy: new Map<string, string>(),
  noScript: new Set<string>(),
  fullScanAt: Date.now() - 1000,
});

beforeEach(() => {
  wallet.current = "prl1pwallet";
  rows.clear();
  order.length = 0;
});

describe("dexieStore generation fence", () => {
  it("saves while the generation is unchanged; reads it back", async () => {
    const { generation } = await loadCheckpoint(KEY);
    expect(JSON.parse(generation!)[1]).toBe("prl1pwallet");
    expect(await saveCheckpoint(KEY, cp(), generation)).toBe(true);
    expect((await loadCheckpoint(KEY)).checkpoint?.count).toBe(150);
  });

  it("a clear after the scan read its generation fences the save", async () => {
    const { generation } = await loadCheckpoint(KEY);
    await clearScanCheckpoints();
    expect(rows.get(SCAN_GEN_KEY)).toMatchObject({ v: 0 });
    expect(await saveCheckpoint(KEY, cp(), generation)).toBe(false);
    expect(rows.has(KEY)).toBe(false);
  });

  it("a clear queued before the save's transaction wins, whatever the await order", async () => {
    await clearScanCheckpoints();
    const { generation } = await loadCheckpoint(KEY);
    const c = clearScanCheckpoints();
    const s = saveCheckpoint(KEY, cp(), generation);
    await c;
    expect(await s).toBe(false);
    expect(rows.has(KEY)).toBe(false);
  });

  it("clear writes a fresh token every time and deletes the rows", async () => {
    const { generation: g0 } = await loadCheckpoint(KEY);
    await saveCheckpoint(KEY, cp(), g0);
    await clearScanCheckpoints();
    const t1 = (rows.get(SCAN_GEN_KEY) as { token: string }).token;
    await clearScanCheckpoints();
    const t2 = (rows.get(SCAN_GEN_KEY) as { token: string }).token;
    expect(t1).toMatch(/^[0-9a-f]{32}$/);
    expect(t2).not.toBe(t1);
    expect([...rows.keys()]).toEqual([SCAN_GEN_KEY]);
  });

  it("a wipe (keystore gone) or another wallet stored after the scan started fences the save", async () => {
    const { generation } = await loadCheckpoint(KEY);
    wallet.current = null;
    expect(await saveCheckpoint(KEY, cp(), generation)).toBe(false);
    wallet.current = "prl1pother";
    expect(await saveCheckpoint(KEY, cp(), generation)).toBe(false);
    wallet.current = "prl1pwallet";
    expect(await saveCheckpoint(KEY, cp(), generation)).toBe(true);
  });

  it("a scan under another stored wallet clears the previous wallet's rows and claims the table", async () => {
    const { generation } = await loadCheckpoint(KEY);
    expect(await saveCheckpoint(KEY, cp(), generation)).toBe(true);
    wallet.current = "prl1pother";
    const next = await loadCheckpoint(KEY);
    expect(next.checkpoint).toBeNull();
    expect(rows.has(KEY)).toBe(false);
    expect(rows.get(SCAN_GEN_KEY)).toMatchObject({ owner: "prl1pother" });
  });

  it("the IndexedDB store refuses to replace a longer checkpoint with a shorter one (sonnet rc1 L-1)", async () => {
    const { generation } = await loadCheckpoint(KEY);
    expect(await saveCheckpoint(KEY, { ...cp(), count: 400 }, generation)).toBe(true);
    expect(await saveCheckpoint(KEY, { ...cp(), count: 200 }, generation)).toBe(false);
    expect((rows.get(KEY) as { count: number }).count).toBe(400);
    // ...unless the walk rejected that very row.
    expect(await saveCheckpoint(KEY, { ...cp(), count: 200, anchorTxid: "ef".repeat(32) }, generation, Date.now(), "aa".repeat(32))).toBe(true);
  });

  it("dropping a rejected checkpoint deletes only that row (sol rc1: not another tab's newer one)", async () => {
    const { generation } = await loadCheckpoint(KEY);
    await saveCheckpoint(KEY, cp(), generation);
    await dropCheckpoint(KEY, "ab".repeat(32), "bb".repeat(32)); // some other anchor
    expect(rows.has(KEY)).toBe(true);
    await dropCheckpoint(KEY, "aa".repeat(32), "bb".repeat(32)); // the stored one
    expect(rows.has(KEY)).toBe(false);
  });

  it("no wallet stored: generation null, no checkpoint returned, leftover rows dropped", async () => {
    const { generation } = await loadCheckpoint(KEY);
    await saveCheckpoint(KEY, cp(), generation);
    wallet.current = null;
    const r = await loadCheckpoint(KEY);
    expect(r).toEqual({ checkpoint: null, generation: null });
    expect(rows.has(KEY)).toBe(false);
  });

  it("an unreadable store gives generation null, and null never saves", async () => {
    expect(await saveCheckpoint(KEY, cp(), null)).toBe(false);
    expect(rows.size).toBe(0);
  });
});
