// v0.8 — Send preview waiting state: RPC activity feed, stall watchdog,
// facts and progress helpers (services/compose-watch.ts).

import { describe, it, expect, vi, afterEach } from "vitest";
import {
  asciiBar,
  composeHealth,
  ComposeStalledError,
  COMPOSE_FACTS,
  COMPOSE_SLOW_AFTER_MS,
  COMPOSE_STALL_ABORT_MS,
  factAt,
  withComposeWatchdog,
} from "../src/services/compose-watch";
import { callPearlRpc, subscribePearlRpcActivity, type PearlRpcActivity } from "../src/services/pearl-rpc";

function jsonResp(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("RPC activity feed", () => {
  it("announces answers with row counts, chain-level errors as answers, and retries", async () => {
    let n = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_u: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as { method: string };
        n++;
        if (body.method === "getblockcount") return n === 1 ? new Response("busy", { status: 503 }) : jsonResp({ result: 7, error: null });
        if (body.method === "searchrawtransactions") return jsonResp({ result: [{}, {}, {}], error: null });
        return jsonResp({ result: null, error: { code: -5, message: "No information available about address" } });
      }),
    );
    const seen: PearlRpcActivity[] = [];
    const off = subscribePearlRpcActivity((a) => seen.push(a));
    await callPearlRpc("getblockcount", []);
    await callPearlRpc("searchrawtransactions", ["a", 1, 0, 100]);
    await expect(callPearlRpc("getrawtransaction", ["x"])).rejects.toBeTruthy();
    off();
    await callPearlRpc("searchrawtransactions", ["a", 1, 0, 100]);
    expect(seen.map((a) => a.kind)).toEqual(["retry", "ok", "ok", "ok"]);
    expect(seen[0]).toMatchObject({ kind: "retry", method: "getblockcount", attempt: 1, reason: "HTTP 503" });
    expect(seen[2]).toMatchObject({ kind: "ok", method: "searchrawtransactions", rows: 3 });
    expect(seen[3]).toMatchObject({ kind: "ok", method: "getrawtransaction", rows: null });
  });

  it("a throwing listener never affects the request", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResp({ result: 1, error: null })));
    const off = subscribePearlRpcActivity(() => {
      throw new Error("ui bug");
    });
    await expect(callPearlRpc("getblockcount", [])).resolves.toBe(1);
    off();
  });
});

describe("stall watchdog", () => {
  it("moving → slow → stalled by time since the last answer", () => {
    expect(composeHealth(0, COMPOSE_SLOW_AFTER_MS - 1)).toBe("moving");
    expect(composeHealth(0, COMPOSE_SLOW_AFTER_MS)).toBe("slow");
    expect(composeHealth(0, COMPOSE_STALL_ABORT_MS)).toBe("stalled");
  });

  it("aborts with ComposeStalledError when nothing answers for the limit", async () => {
    let t = 0;
    const p = withComposeWatchdog(
      undefined,
      (signal) =>
        new Promise((_, reject) => {
          signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
        }),
      { now: () => t, tickMs: 5, abortAfterMs: 1_000 },
    );
    t = 1_001;
    await expect(p).rejects.toBeInstanceOf(ComposeStalledError);
  });

  it("RPC answers keep it alive; a normal result passes through", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResp({ result: 1, error: null })));
    let t = 0;
    const r = await withComposeWatchdog(
      undefined,
      async () => {
        for (let i = 0; i < 5; i++) {
          t += 600; // each step < limit after the previous answer
          await callPearlRpc("getblockcount", []);
          await new Promise((res) => setTimeout(res, 15));
        }
        return "done";
      },
      { now: () => t, tickMs: 5, abortAfterMs: 1_000 },
    );
    expect(r).toBe("done");
  });

  it("the caller's own abort still surfaces as itself, not as a stall", async () => {
    const outer = new AbortController();
    const p = withComposeWatchdog(outer.signal, (signal) =>
      new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason))),
    );
    outer.abort(new Error("user left"));
    await expect(p).rejects.toThrow("user left");
  });
});

describe("rc2 synthesis (fable-5.2): watchdog after sleep", () => {
  it("a long gap between ticks (device asleep) restarts the quiet clock instead of stalling", async () => {
    let t = 0;
    let resolveFn!: (v: string) => void;
    const p = withComposeWatchdog(
      undefined,
      (signal) =>
        new Promise<string>((res, reject) => {
          resolveFn = res;
          signal.addEventListener("abort", () => reject(signal.reason));
        }),
      { now: () => t, tickMs: 5, abortAfterMs: 1_000 },
    );
    await new Promise((r) => setTimeout(r, 20));
    t = 60_000; // woke up a minute later: first tick sees the gap
    await new Promise((r) => setTimeout(r, 30));
    resolveFn("ok");
    await expect(p).resolves.toBe("ok");
  });

  it("facts never index negatively in the first second", () => {
    expect(factAt(-500, 0)).toBe(COMPOSE_FACTS[0]);
  });
});

describe("waiting-screen helpers", () => {
  it("facts rotate on a fixed cadence from a per-visit offset and never run out", () => {
    expect(factAt(0, 0)).toBe(COMPOSE_FACTS[0]);
    expect(factAt(7_000, 0)).toBe(COMPOSE_FACTS[1]);
    expect(factAt(0, 3)).toBe(COMPOSE_FACTS[3]);
    expect(factAt(7_000 * COMPOSE_FACTS.length, 0)).toBe(COMPOSE_FACTS[0]);
    expect(new Set(COMPOSE_FACTS).size).toBe(COMPOSE_FACTS.length);
    for (const f of COMPOSE_FACTS) expect(f.length).toBeLessThanOrEqual(120);
  });

  it("ASCII bar is fixed-width and clamped", () => {
    expect(asciiBar(0, 10, 10)).toBe("[..........]");
    expect(asciiBar(5, 10, 10)).toBe("[#####.....]");
    expect(asciiBar(12, 10, 10)).toBe("[##########]");
    expect(asciiBar(3, 0, 10)).toBe("[..........]");
  });
});

describe("pacing and lock constants (sonnet rc1 L-2, L-3)", () => {
  it("auto-lock is 15 minutes", async () => {
    const { AUTO_LOCK_MS } = await import("../src/state/wallet-store");
    expect(AUTO_LOCK_MS).toBe(15 * 60 * 1000);
  });

  it("drain() empties the bucket: the next request waits for a refill", async () => {
    const { TokenBucket } = await import("../src/services/rpc-limiter");
    let t = 0;
    const b = new TokenBucket({ ratePerSec: 2, burst: 5, now: () => t });
    await b.take();
    b.drain();
    let got = false;
    const p = b.take().then(() => (got = true));
    await Promise.resolve();
    expect(got).toBe(false);
    t = 600;
    await new Promise((r) => setTimeout(r, 520));
    await p;
    expect(got).toBe(true);
  });
});
