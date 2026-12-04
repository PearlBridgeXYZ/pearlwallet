// v0.8: what the Send preview shows while it gathers coins, and when it
// gives up. Presentation + a stall watchdog; nothing here signs, selects
// coins or changes a request.
//
// "Moving" = some Pearl RPC request answered recently. Slow pages, queued
// requests and retries are normal on a big wallet; only a long stretch with
// NO answer at all means the network or node is not coming back soon.

import { subscribePearlRpcActivity, type PearlRpcActivity } from "./pearl-rpc";
import { withTickers } from "../lib/tickers";

/** No answer for this long: tell the user it is slow (still retrying). */
export const COMPOSE_SLOW_AFTER_MS = 20_000;
/** No answer for this long: stop and show an error with Retry. */
export const COMPOSE_STALL_ABORT_MS = 90_000;

export type ComposeHealth = "moving" | "slow" | "stalled";

export function composeHealth(lastAnswerAt: number, now: number): ComposeHealth {
  const quiet = now - lastAnswerAt;
  if (quiet >= COMPOSE_STALL_ABORT_MS) return "stalled";
  if (quiet >= COMPOSE_SLOW_AFTER_MS) return "slow";
  return "moving";
}

export class ComposeStalledError extends Error {
  readonly code = "E_COMPOSE_STALLED" as const;
  constructor(readonly quietMs: number) {
    super("E_COMPOSE_STALLED");
    this.name = "ComposeStalledError";
  }
}

/**
 * Runs `fn` with a signal that is also aborted when no Pearl RPC request
 * has answered for COMPOSE_STALL_ABORT_MS; the call then rejects with
 * ComposeStalledError (instead of a bare abort). The outer signal still
 * cancels as before.
 */
export async function withComposeWatchdog<T>(
  outer: AbortSignal | undefined,
  fn: (signal: AbortSignal) => Promise<T>,
  opts: { now?: () => number; tickMs?: number; abortAfterMs?: number } = {},
): Promise<T> {
  const now = opts.now ?? Date.now;
  const abortAfter = opts.abortAfterMs ?? COMPOSE_STALL_ABORT_MS;
  const ctrl = new AbortController();
  let lastAnswerAt = now();
  let stalled: ComposeStalledError | null = null;
  const onOuter = () => ctrl.abort(outer?.reason);
  if (outer?.aborted) ctrl.abort(outer.reason);
  outer?.addEventListener("abort", onOuter, { once: true });
  const unsubscribe = subscribePearlRpcActivity((a: PearlRpcActivity) => {
    if (a.kind === "ok") lastAnswerAt = now();
  });
  const tickMs = opts.tickMs ?? 1_000;
  let lastTick = now();
  const timer = setInterval(() => {
    const t = now();
    // A tick far later than scheduled means the device slept (lid shut,
    // tab frozen): time asleep isn't the network's silence. Restart the
    // quiet clock instead of declaring a stall on wake.
    if (t - lastTick > Math.max(5_000, tickMs * 5)) lastAnswerAt = t;
    lastTick = t;
    const quiet = t - lastAnswerAt;
    if (quiet >= abortAfter && !ctrl.signal.aborted) {
      stalled = new ComposeStalledError(quiet);
      ctrl.abort(stalled);
    }
  }, tickMs);
  try {
    return await fn(ctrl.signal);
  } catch (err) {
    if (stalled) throw stalled;
    throw err;
  } finally {
    clearInterval(timer);
    unsubscribe();
    outer?.removeEventListener("abort", onOuter);
  }
}

/** Shown one at a time while the preview is composed. Sources: the Pearl
 *  node repository README (github.com/pearl-research-labs/pearl), block
 *  spacing measured on mainnet (Nov 2026), and this wallet's own code. */
export const COMPOSE_FACTS: readonly string[] = [
  "Pearl is a layer-1 blockchain secured by Proof-of-Useful-Work.",
  "On Pearl, mining is a by-product of matrix multiplication, the same arithmetic that runs AI models.",
  "Pearl miners run on GPUs. The reference miner is built on vLLM, an engine for serving AI models.",
  "Pearl's full node began as a fork of btcd, the Go implementation of a Bitcoin node.",
  "Pearl addresses start with prl1p. They are Taproot addresses, like Bitcoin's bc1p.",
  "A new Pearl block arrives roughly every three minutes.",
  "1 PRL is 100,000,000 grains, the smallest unit this wallet counts in.",
  "Pearl's repository includes a zero-knowledge circuit and verifier for its proof of work.",
  "Your balance is a set of separate coins. A send gathers enough of them to cover the amount.",
  "Many small coins make a send bigger and slower to prepare. Combine small coins merges them into one.",
  "Your keys never leave this browser. Nothing is signed until you press Send.",
  "For addresses with long histories, this wallet remembers how far it has read, so the next visit reads only what's new.",
];

/** Fact for a given elapsed time: changes every `everyMs`, starting from a
 *  per-visit offset so repeat visitors don't always see the same first one. */
export function factAt(elapsedMs: number, offset: number, everyMs = 7_000): string {
  const n = COMPOSE_FACTS.length;
  const i = (((Math.floor(Math.max(0, elapsedMs) / everyMs) + offset) % n) + n) % n;
  return withTickers(COMPOSE_FACTS[i]!);
}

/** Fixed-width ASCII bar, e.g. "[#######.............]". */
export function asciiBar(done: number, total: number, width = 20): string {
  const f = total > 0 ? Math.max(0, Math.min(1, done / total)) : 0;
  const filled = Math.round(f * width);
  return `[${"#".repeat(filled)}${".".repeat(width - filled)}]`;
}
