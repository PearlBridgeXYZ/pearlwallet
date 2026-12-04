// v0.8.1 — asset names follow the wrapped token's on-chain symbol().
// Before the rename: PRL / WPRL. When symbol() returns "WPEARL": PEARL / WPEARL.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { encodeAbiParameters } from "viem";
import {
  AFTER,
  BEFORE,
  TICKERS_STORAGE_KEY,
  _resetTickersForTests,
  setRenamed,
  subscribeTickers,
  tickers,
  tk,
  withTickers,
} from "../src/lib/tickers";
import { applySymbol, readWrappedSymbol, startTickerSwitch } from "../src/services/ticker-switch";
import { factAt, COMPOSE_FACTS } from "../src/services/compose-watch";
import { TIP_POLICY_TEXT } from "../src/chains/pearl/tip";

function memStorage() {
  const m = new Map<string, string>();
  return {
    getItem: (k: string) => (m.has(k) ? m.get(k)! : null),
    setItem: (k: string, v: string) => void m.set(k, String(v)),
    removeItem: (k: string) => void m.delete(k),
    clear: () => m.clear(),
    key: (i: number) => [...m.keys()][i] ?? null,
    get length() {
      return m.size;
    },
  };
}

beforeEach(() => {
  vi.stubGlobal("localStorage", memStorage());
  _resetTickersForTests();
});
afterEach(() => {
  vi.unstubAllGlobals();
  _resetTickersForTests();
});

describe("ticker names", () => {
  it("start as PRL / WPRL; the switch changes both together, persists, and survives a reload", () => {
    expect(tickers()).toEqual(BEFORE);
    expect([tk.native, tk.wrapped]).toEqual(["PRL", "WPRL"]);
    let calls = 0;
    subscribeTickers(() => calls++);
    setRenamed(true);
    expect(tickers()).toEqual(AFTER);
    expect([tk.native, tk.wrapped]).toEqual(["PEARL", "WPEARL"]);
    expect(localStorage.getItem(TICKERS_STORAGE_KEY)).toBe("renamed");
    expect(calls).toBe(1);
    setRenamed(true); // no change, no notification
    expect(calls).toBe(1);
    _resetTickersForTests(); // a reload
    expect(tickers()).toEqual(AFTER);
    setRenamed(false);
    expect(tickers()).toEqual(BEFORE);
    expect(localStorage.getItem(TICKERS_STORAGE_KEY)).toBeNull();
  });

  it("withTickers rewrites whole words only, never addresses or hex", () => {
    const s = "Send 1 PRL and 2 WPRL to prl1pspr7jpw2a6ed0mw0h03 (txid 0xPRLdeadWPRL), WPRLx PRLs";
    expect(withTickers(s)).toBe(s); // before the rename: unchanged
    setRenamed(true);
    expect(withTickers(s)).toBe("Send 1 PEARL and 2 WPEARL to prl1pspr7jpw2a6ed0mw0h03 (txid 0xPRLdeadWPRL), WPRLx PRLs");
  });

  it("the tip policy and the facts are shown with the current names", () => {
    setRenamed(true);
    expect(withTickers(TIP_POLICY_TEXT)).toContain("1 PEARL");
    expect(withTickers(TIP_POLICY_TEXT)).not.toMatch(/\bPRL\b/);
    const all = COMPOSE_FACTS.map((_, i) => factAt(i * 7_000, 0)).join(" ");
    expect(all).not.toMatch(/\bW?PRL\b/);
    expect(all).toContain("1 PEARL is 100,000,000 grains");
  });
});

describe("the switch follows symbol()", () => {
  it("WPEARL renames, WPRL reverts, anything else or a failed read changes nothing", () => {
    expect(applySymbol("WPEARL")).toBe("renamed");
    expect(tickers()).toEqual(AFTER);
    expect(applySymbol(null)).toBe("unchanged");
    expect(applySymbol("wpearl")).toBe("unchanged");
    expect(applySymbol("SOMETHING")).toBe("unchanged");
    expect(tickers()).toEqual(AFTER);
    expect(applySymbol("WPRL")).toBe("before");
    expect(tickers()).toEqual(BEFORE);
  });

  it("reads symbol() from the wrapped token through the Ethereum client", async () => {
    for (const sym of ["WPRL", "WPEARL"]) {
      const calls: { to?: string; data?: string }[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (_u: string, init?: RequestInit) => {
          const body = JSON.parse(String(init?.body));
          const reqs = Array.isArray(body) ? body : [body];
          const res = reqs.map((r: { id: number; method: string; params: [{ to: string; data: string }] }) => {
            if (r.method === "eth_call") {
              calls.push(r.params[0]);
              return { jsonrpc: "2.0", id: r.id, result: encodeAbiParameters([{ type: "string" }], [sym]) };
            }
            return { jsonrpc: "2.0", id: r.id, result: "0x1" };
          });
          return new Response(JSON.stringify(Array.isArray(body) ? res : res[0]), { headers: { "content-type": "application/json" } });
        }),
      );
      expect(await readWrappedSymbol("mainnet")).toBe(sym);
      expect(calls[0]?.to?.toLowerCase()).toBe("0x07696dcab55e62cfef953666b29fe1970518cb00");
      expect(calls[0]?.data?.slice(0, 10)).toBe("0x95d89b41"); // symbol()
    }
  });

  it("an RPC failure reads as null (names unchanged)", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("down", { status: 503 })));
    expect(await readWrappedSymbol("mainnet")).toBeNull();
  }, 60_000);
});

describe("names are display only", () => {
  it("signing, payload, key, transaction, bridge and storage code never imports the names", () => {
    const forbidden = [
      "src/crypto",
      "src/lib/offline-signing/payload.ts",
      "src/services/pearl-tx.ts",
      "src/services/pearl-consolidate.ts",
      "src/services/pearl-rpc.ts",
      "src/services/bridge.ts",
      "src/services/bridge-v1.ts",
      "src/services/multisig.ts",
      "src/services/pending-spends.ts",
      "src/services/scan-checkpoint.ts",
      "src/storage",
      "src/chains",
    ];
    const files: string[] = [];
    const walk = (p: string) => {
      if (statSync(p).isDirectory()) for (const f of readdirSync(p)) walk(join(p, f));
      else if (/\.(ts|tsx)$/.test(p)) files.push(p);
    };
    for (const f of forbidden) walk(f);
    const offenders = files.filter((f) => /lib\/tickers|ticker-switch/.test(readFileSync(f, "utf8")));
    expect(offenders).toEqual([]);
  });
});

describe("poller lifecycle (review gpt-6-astra, medium)", () => {
  function fakeDom() {
    const listeners = new Map<string, Set<() => void>>();
    const doc = {
      hidden: false,
      addEventListener: (t: string, fn: () => void) => void (listeners.get(t) ?? listeners.set(t, new Set()).get(t)!).add(fn),
      removeEventListener: (t: string, fn: () => void) => void listeners.get(t)?.delete(fn),
      fire: (t: string) => listeners.get(t)?.forEach((fn) => fn()),
      count: (t: string) => listeners.get(t)?.size ?? 0,
    };
    vi.stubGlobal("window", {});
    vi.stubGlobal("document", doc);
    return doc;
  }
  function slowSymbolNode(sym: string) {
    const pending: Array<() => void> = [];
    let fetches = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn((_u: string, init?: RequestInit) => {
        fetches++;
        const body = JSON.parse(String(init?.body));
        const reqs = Array.isArray(body) ? body : [body];
        const res = reqs.map((r: { id: number; method: string }) => ({
          jsonrpc: "2.0",
          id: r.id,
          result: r.method === "eth_call" ? encodeAbiParameters([{ type: "string" }], [sym]) : "0x1",
        }));
        return new Promise<Response>((resolve) =>
          pending.push(() =>
            resolve(new Response(JSON.stringify(Array.isArray(body) ? res : res[0]), { headers: { "content-type": "application/json" } })),
          ),
        );
      }),
    );
    return { release: () => pending.splice(0).forEach((f) => f()), fetches: () => fetches };
  }
  const tick = () => new Promise((r) => setTimeout(r, 20));

  it("stopping while a check is in flight: its answer is discarded and no further request leaves", async () => {
    const doc = fakeDom();
    const node = slowSymbolNode("WPEARL");
    const stop = startTickerSwitch("mainnet");
    await tick();
    expect(node.fetches()).toBe(1);
    stop(); // e.g. the user turns Ethereum off
    expect(doc.count("visibilitychange")).toBe(0);
    node.release();
    await tick();
    await tick();
    expect(tickers()).toEqual(BEFORE);
    expect(node.fetches()).toBe(1);
  });

  it("refocusing while a check runs never starts a second one; the answer applies once it lands", async () => {
    const doc = fakeDom();
    const node = slowSymbolNode("WPEARL");
    const stop = startTickerSwitch("mainnet");
    await tick();
    doc.fire("visibilitychange");
    doc.fire("visibilitychange");
    await tick();
    expect(node.fetches()).toBe(1);
    node.release();
    await tick();
    await tick();
    expect(tickers()).toEqual(AFTER);
    stop();
  });

  it("text stored with the old names (unresolved-send record, offline summary) is shown with the current ones", () => {
    setRenamed(true);
    expect(withTickers("WPRL transfer")).toBe("WPEARL transfer");
    expect(withTickers("burn tx reverted on-chain — WPRL not spent")).toBe("burn tx reverted on-chain — WPEARL not spent");
    expect(withTickers("Send 1.5 PRL to prl1pabc…")).toBe("Send 1.5 PEARL to prl1pabc…");
  });
});

describe("encoded offline payload summary keeps the canonical names (review r1 sign request)", () => {
  it("the summary text written into the offline payload never uses the live names", () => {
    const src = readFileSync("src/ui/pages/OfflineSign.tsx", "utf8");
    const blocks = [...src.matchAll(/summary:\s*([\s\S]*?)\n\s*(pool|feeGrains|[a-zA-Z]+):/g)].map((m) => m[1]);
    expect(blocks.length).toBeGreaterThanOrEqual(2);
    for (const b of blocks) {
      expect(b).not.toMatch(/tk\.|withTickers/);
      expect(b).toMatch(/PRL/);
    }
  });
});
