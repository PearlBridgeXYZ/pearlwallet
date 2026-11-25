// Thin JSON-RPC client for the Pearl sentry endpoint. Only methods
// the public sentry allowlist exposes are used (see
// docs/SENTRY-RPC-REQUIREMENTS.md). PRL balance is computed by
// walking searchrawtransactions and folding inputs/outputs into a
// UTXO set keyed by `${txid}:${vout}`.

import * as btc from "@scure/btc-signer";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils";
import { PEARL_RPC_POOL, pearlParams } from "../chains/pearl/network";
import { encodeTaprootAddress } from "../chains/pearl/address";
import { useUI } from "../state/ui-store";
import { TokenBucket, sleep, type RpcPriority } from "./rpc-limiter";
import { memoryEpoch, onBalanceMemoryClear } from "../state/balance-memory";
import {
  CHECKPOINT_MIN_CONFIRMATIONS,
  CHECKPOINT_MIN_TXS,
  checkpointKey,
  dropCheckpoint,
  loadCheckpoint,
  saveCheckpoint,
} from "./scan-checkpoint";

interface RpcResult<T> {
  jsonrpc?: string;
  result: T | null;
  error: { code: number; message: string } | null;
  id: number | string | null;
}

interface RawTxVout {
  value: number; // PRL as float — converted via toFixed(8) to avoid IEEE drift
  n: number;
  scriptPubKey: {
    address?: string;
    addresses?: string[];
    // Raw scriptPubKey bytes as hex. btcd-derived sentries include this.
    // The signer needs it as the witnessUtxo.script of every input
    // (taproot signing binds the prevout script into the sighash).
    hex?: string;
  };
}

interface RawTxVin {
  txid?: string; // absent on coinbase
  vout?: number;
}

export interface RawTx {
  txid: string;
  vin: RawTxVin[];
  vout: RawTxVout[];
  confirmations?: number;
  /** Containing block (verbose result; absent for mempool txs). */
  blockhash?: string;
  time?: number;
  blocktime?: number;
}

// v0.2.5: per-endpoint failure tracking. An endpoint whose backoff budget
// was exhausted is parked for COOLDOWN_MS so the rotation tries healthy
// candidates first on the next call. Module-scope so a single tab's open
// requests share the health view.
const ENDPOINT_COOLDOWN_MS = 60_000;
const endpointUnhealthyUntil = new Map<string, number>();

// ─── Transport tuning ─────────────────────────────────────────────────────
// v0.7: one shared pacing + backoff policy for every Pearl RPC request.
// Origin limit, measured live 2026-10-07 with fixed-rate request trains
// after a 60 s idle: 1 req/s x30 → all 200; 1.5 req/s → first 503 at
// request 31; 2 req/s → first 503 at request 21, then every other request
// (i.e. exactly 1 req/s gets through). That is nginx limit_req with
// rate ≈ 1 r/s and burst ≈ 10 per client; an earlier "~4 req/s" reading
// was the burst being spent, not the sustained rate. 503s carry no
// Retry-After. We stayed under it — 0.9 req/s, burst 8 — applied to EVERY
// request including consecutive pages of one address walk.
// v0.8: the origin limit was raised 2026-10-12 to 300 r/m (5 r/s) with
// burst 100 per client IP. Measured live 2026-11-25: 90
// requests at 3 r/s right after a 60-request burst → all 200. We now use
// 2.5 req/s, burst 20: half the limit, leaving room for a second tab or
// several wallets behind one IP. A wallet of ~40 addresses walks in about
// 10 s instead of ~40 s.
export interface PearlRpcTuning {
  /** Token-bucket refill rate shared by all Pearl RPC requests. */
  ratePerSec: number;
  /** Token-bucket capacity. */
  burst: number;
  /** First backoff delay after a transient failure; doubles each retry. */
  backoffBaseMs: number;
  /** Largest single backoff delay (also caps an honoured Retry-After). */
  backoffMaxMs: number;
  /** Retries per endpoint after the first attempt (0.5,1,2,4,8 s = 5). */
  maxRetries: number;
  /** Wall-clock budget per request per endpoint, including backoff. */
  retryBudgetMs: number;
  /** Per-attempt fetch timeout for read calls. */
  requestTimeoutMs: number;
  /** Per-attempt fetch timeout for sendrawtransaction. Generous on
   *  purpose; a timeout here is reported as "status unknown", never as
   *  a failure. */
  broadcastTimeoutMs: number;
  /** Retry budget for sendrawtransaction (longer than reads so one
   *  timed-out attempt can still be followed by an idempotent retry). */
  broadcastRetryBudgetMs: number;
  /** Addresses walked in parallel by a pool scan. The token bucket still
   *  bounds the aggregate request rate. */
  scanConcurrency: number;
  /** After a broadcast whose outcome is open, a "node doesn't have it"
   *  probe is repeated once after this delay before it counts as absent
   *  (the node may still be admitting the tx we just sent). */
  probeRecheckDelayMs: number;
}

const MIN_ATTEMPT_TIMEOUT_MS = 3_000;

export const DEFAULT_PEARL_RPC_TUNING: Readonly<PearlRpcTuning> = Object.freeze({
  ratePerSec: 2.5,
  burst: 20,
  backoffBaseMs: 500,
  backoffMaxMs: 8_000,
  maxRetries: 5,
  retryBudgetMs: 20_000,
  requestTimeoutMs: 12_000,
  broadcastTimeoutMs: 20_000,
  broadcastRetryBudgetMs: 30_000,
  scanConcurrency: 3,
  probeRecheckDelayMs: 3_000,
});

let tuning: PearlRpcTuning = { ...DEFAULT_PEARL_RPC_TUNING };
let limiter = new TokenBucket({ ratePerSec: tuning.ratePerSec, burst: tuning.burst });

/** Current transport tuning (read-only copy). */
export function pearlRpcTuning(): Readonly<PearlRpcTuning> {
  return tuning;
}

/** Test hook: override tuning (and rebuild the shared limiter). Passing
 *  no argument restores production defaults. */
export function _setPearlRpcTuningForTests(patch?: Partial<PearlRpcTuning>): void {
  tuning = patch ? { ...tuning, ...patch } : { ...DEFAULT_PEARL_RPC_TUNING };
  limiter = new TokenBucket({ ratePerSec: tuning.ratePerSec, burst: tuning.burst });
}

/** The module-level limiter every Pearl RPC request draws from. */
export function pearlRpcLimiter(): TokenBucket {
  return limiter;
}

// Test hook: reset module state. Not exported in production type — keep
// the surface area small.
export function _resetPearlRpcHealthForTests(): void {
  endpointUnhealthyUntil.clear();
}

function isEndpointHealthy(url: string, now: number): boolean {
  const until = endpointUnhealthyUntil.get(url) ?? 0;
  return now >= until;
}

function markEndpointUnhealthy(url: string, now: number): void {
  endpointUnhealthyUntil.set(url, now + ENDPOINT_COOLDOWN_MS);
}

/**
 * Returns the candidate endpoint list, in priority order, for a single
 * call(). When an override is set it is tried FIRST (user-explicit choice
 * wins), then the pool falls through in declared order. The override URL
 * is also re-validated against the allowlist; if it doesn't validate we
 * silently skip it and fall back to the pool — defense in depth against
 * a tampered localStorage that bypassed the setter's check.
 */
function candidateEndpoints(): string[] {
  const override = useUI.getState().pearlRpcOverride.trim();
  const resolvedOverride = override ? pearlParams("mainnet", override).rpcUrl : "";
  // pearlParams returns the canonical default when the override fails
  // validation, so a literally-equal-to-default override is a no-op.
  const overrideIsCustom = !!override && resolvedOverride !== PEARL_RPC_POOL[0];
  const seen = new Set<string>();
  const out: string[] = [];
  if (overrideIsCustom) {
    out.push(resolvedOverride);
    seen.add(resolvedOverride);
  }
  for (const url of PEARL_RPC_POOL) {
    if (seen.has(url)) continue;
    seen.add(url);
    out.push(url);
  }
  return out;
}

/**
 * Returns the endpoint that should be tried first this call. Healthy
 * candidates win over cooled-down ones; if every endpoint is currently
 * cooled down we still try them (in priority order) because the cooldown
 * is a soft signal — better to take a chance on a maybe-recovered host
 * than refuse the user's request outright.
 */
/** Identifies the endpoint set a walk reads from (custom RPC first, then
 *  the pool). Scan checkpoints are keyed by it: data read through a custom
 *  RPC never resumes a default-RPC walk, or the reverse. */
export function pearlRpcTrustKey(): string {
  return candidateEndpoints().join(" ");
}

function orderedAttempts(candidates: string[], now: number): string[] {
  const healthy: string[] = [];
  const cooled: string[] = [];
  for (const url of candidates) {
    if (isEndpointHealthy(url, now)) healthy.push(url);
    else cooled.push(url);
  }
  return healthy.length > 0 ? [...healthy, ...cooled] : cooled;
}

/**
 * Classifies an error/response as "back off and retry" vs "this endpoint
 * is fine, the request itself is wrong." 5xx, 408, 429, network errors
 * (TypeError on fetch) and client timeouts are transient. Other 4xx are
 * hard errors — retrying a malformed/disallowed request won't help.
 *
 * The `body.error` returned for valid JSON-RPC errors (e.g. -5 "No
 * information about address") is NOT retry-worthy — that's the chain
 * speaking, not the endpoint failing.
 */
function isTransientHttpStatus(status: number): boolean {
  if (status >= 500 && status < 600) return true;
  if (status === 408 || status === 429) return true;
  return false;
}

/** Transport-level HTTP failure. Carries the status and any Retry-After
 *  hint (ms) so the backoff loop can honour it. */
export class PearlRpcHttpError extends Error {
  constructor(
    readonly status: number,
    readonly retryAfterMs: number | null,
  ) {
    super(`rpc http ${status}`);
    this.name = "PearlRpcHttpError";
  }
}

/** A 2xx response whose body is not a usable JSON-RPC answer (invalid or
 *  truncated JSON, not an object, null result). The request DID reach a
 *  server that answered "OK" — for a broadcast the outcome is unknown,
 *  never a plain failure. */
export class PearlRpcMalformedResponseError extends Error {
  constructor(readonly detail: string) {
    super(detail === "null result" ? "rpc null result" : `rpc malformed response: ${detail}`);
    this.name = "PearlRpcMalformedResponseError";
  }
}

/** The client gave up waiting for a response. The request may still have
 *  reached the node — callers that are not idempotent must treat this as
 *  "outcome unknown". */
export class PearlRpcTimeoutError extends Error {
  constructor(readonly timeoutMs: number) {
    super(`rpc timeout after ${timeoutMs}ms`);
    this.name = "PearlRpcTimeoutError";
  }
}

/** Parses a Retry-After header (delta-seconds or HTTP date) into ms. */
export function parseRetryAfterMs(value: string | null, now: number = Date.now()): number | null {
  if (!value) return null;
  const v = value.trim();
  if (/^\d+(\.\d+)?$/.test(v)) return Math.round(Number(v) * 1000);
  const at = Date.parse(v);
  if (Number.isNaN(at)) return null;
  return Math.max(0, at - now);
}

/**
 * One transport attempt against a single endpoint. Returns the parsed
 * result on success; throws on any failure. Caller decides whether to
 * back off and retry, rotate, or surface to the user.
 *
 * Classification of throws:
 *   • `TypeError` — fetch() rejected (DNS, CORS, TLS, partition). Transient.
 *   • `PearlRpcTimeoutError` — no answer within the timeout. Transient.
 *   • `PearlRpcHttpError` 5xx / 408 / 429 — endpoint speaking, ill. Transient.
 *   • `PearlRpcHttpError` (other 4xx) — request malformed/disallowed. Hard.
 *   • `Error("rpc N: msg")` — chain-level JSON-RPC error. Hard (endpoint is fine).
 *   • `PearlRpcMalformedResponseError` — 2xx with an unusable body
 *     (invalid JSON, null result, malformed error object). Hard for reads;
 *     a broadcast treats it as "status unknown". A connection dropped
 *     while reading the body is a `TypeError` (transient), not this.
 */
async function fetchOnce<T>(
  url: string,
  method: string,
  params: unknown[],
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<T> {
  const ctrl = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ctrl.abort();
  }, timeoutMs);
  const onOuterAbort = () => ctrl.abort();
  signal?.addEventListener("abort", onOuterAbort, { once: true });
  try {
    let res: Response;
    try {
      res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", method, params, id: 1 }),
        signal: ctrl.signal,
      });
    } catch (err) {
      if (timedOut) throw new PearlRpcTimeoutError(timeoutMs);
      if (signal?.aborted) throw err;
      // Normalise every other fetch rejection to TypeError (transient).
      throw err instanceof TypeError ? err : new TypeError(String((err as Error)?.message ?? err));
    }
    if (!res.ok) {
      // Every 5xx (including a proxy's own 503 page, which can't be told
      // apart from an intercepted upstream 503) may have been forwarded.
      throw new PearlRpcHttpError(res.status, parseRetryAfterMs(res.headers.get("retry-after")));
    }
    let text: string;
    try {
      text = await res.text();
    } catch (err) {
      if (timedOut) throw new PearlRpcTimeoutError(timeoutMs);
      if (signal?.aborted) throw err;
      // The connection dropped mid-body: a network failure (transient,
      // retried like any fetch rejection), not a malformed answer. A
      // broadcast still counts it as "may have been delivered".
      if (err instanceof TypeError) throw err;
      throw new PearlRpcMalformedResponseError("unreadable body");
    }
    let body: RpcResult<T>;
    try {
      body = JSON.parse(text) as RpcResult<T>;
    } catch {
      throw new PearlRpcMalformedResponseError("invalid JSON");
    }
    if (!body || typeof body !== "object") throw new PearlRpcMalformedResponseError("not an object");
    if (body.error !== null && body.error !== undefined) {
      const e = body.error as unknown;
      // Only a well-formed JSON-RPC error {code: integer, message: string}
      // is the chain speaking. Anything else (a bare string, an object
      // without a numeric code) is an unusable answer — for a broadcast,
      // "status unknown", never a plain failure.
      if (
        !e ||
        typeof e !== "object" ||
        !Number.isInteger((e as { code?: unknown }).code) ||
        typeof (e as { message?: unknown }).message !== "string"
      ) {
        throw new PearlRpcMalformedResponseError("malformed error object");
      }
      // Chain-level error (-5 zero-activity, -32601 method-not-found).
      // Endpoint is fine; surface directly so caller can swallow as needed.
      throw new Error(`rpc ${body.error.code}: ${body.error.message}`);
    }
    if (body.result === null || body.result === undefined) throw new PearlRpcMalformedResponseError("null result");
    return body.result;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onOuterAbort);
  }
}

/** True if the error means "this same endpoint might still work — retry." */
function isRetryableSameEndpoint(err: unknown): boolean {
  if (err instanceof TypeError) return true;
  if (err instanceof PearlRpcTimeoutError) return true;
  if (err instanceof PearlRpcHttpError) return isTransientHttpStatus(err.status);
  return false;
}

/** True if the error is a JSON-RPC body error — never rotate, never retry. */
function isChainLevelError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  // `rpc <signed-int>: <message>` is the chain's voice. `rpc http <code>`
  // and `rpc null result` are transport voices.
  return /^rpc -?\d+:/.test(err.message);
}

/** Exponential backoff with jitter: base·2^n scaled by a random factor in
 *  [0.5, 1.0], capped at backoffMaxMs. A Retry-After hint wins when
 *  present (still capped). */
function backoffDelayMs(retryIndex: number, err: unknown): number {
  if (err instanceof PearlRpcHttpError && err.retryAfterMs !== null) {
    return Math.min(err.retryAfterMs, tuning.backoffMaxMs);
  }
  const raw = Math.min(tuning.backoffBaseMs * 2 ** retryIndex, tuning.backoffMaxMs);
  return Math.round(raw * (0.5 + Math.random() * 0.5));
}

export interface PearlCallOptions {
  /** Token-bucket lane. Activity uses "low" so balance/Send go first. */
  priority?: RpcPriority;
  /** Per-attempt timeout; defaults to tuning.requestTimeoutMs. */
  timeoutMs?: number;
  /** Per-endpoint retry budget; defaults to tuning.retryBudgetMs. */
  retryBudgetMs?: number;
  /** Cancels waiting/backoff/in-flight fetch. */
  signal?: AbortSignal;
  /** Observer for every attempt outcome (broadcast uses it to decide
   *  whether an earlier attempt may have reached the node). */
  onAttemptError?: (err: unknown) => void;
  /** Fixed candidate list for this call (a scan pins the list it started
   *  with, so a Settings change mid-scan can't mix endpoints into one
   *  saved checkpoint). Default: the current override + pool. */
  endpoints?: readonly string[];
  /** Called with the endpoint that answered (a result or a chain-level
   *  error). */
  onServedBy?: (url: string) => void;
  /** Optional request: its failure never cools the endpoint down for the
   *  requests that matter (Send, broadcast). */
  soft?: boolean;
}

/**
 * Shared JSON-RPC call used by every Pearl RPC consumer (balance walk,
 * activity scan, Send, broadcast).
 *
 *   1. Every attempt first takes a token from the shared limiter.
 *   2. Transient failures (5xx/408/429/network/timeout) back off
 *      exponentially with jitter (≈0.5,1,2,4,8 s, honouring Retry-After)
 *      and retry the SAME request on the same endpoint, up to maxRetries
 *      or retryBudgetMs, whichever comes first.
 *   3. Only once that budget is exhausted is the endpoint marked unhealthy
 *      and the next candidate (override → pool) tried.
 *   4. Chain-level errors and hard 4xx surface immediately.
 */
export async function callPearlRpc<T>(
  method: string,
  params: unknown[],
  opts: PearlCallOptions = {},
): Promise<T> {
  const priority = opts.priority ?? "high";
  const timeoutMs = opts.timeoutMs ?? tuning.requestTimeoutMs;
  const budgetMs = opts.retryBudgetMs ?? tuning.retryBudgetMs;
  const attempts = orderedAttempts(opts.endpoints ? [...opts.endpoints] : candidateEndpoints(), Date.now());
  let lastErr: unknown;
  for (const url of attempts) {
    // Budget = time spent in attempts + backoff sleeps. Time queued in the
    // limiter is NOT counted: a low-priority request that waited behind a
    // balance scan still gets its full retry allowance.
    let spent = 0;
    for (let attempt = 0; ; attempt++) {
      await limiter.take(priority, opts.signal);
      // A retry never runs past the budget: its timeout shrinks to what
      // is left (floor MIN_ATTEMPT_TIMEOUT_MS so it can still succeed).
      const attemptTimeout = attempt === 0
        ? timeoutMs
        : Math.max(MIN_ATTEMPT_TIMEOUT_MS, Math.min(timeoutMs, budgetMs - spent));
      const attemptStart = Date.now();
      try {
        const result = await fetchOnce<T>(url, method, params, attemptTimeout, opts.signal);
        opts.onServedBy?.(url);
        announce({ kind: "ok", method, rows: Array.isArray(result) ? result.length : null, at: Date.now() });
        return result;
      } catch (err) {
        spent += Date.now() - attemptStart;
        lastErr = err;
        if (opts.signal?.aborted) throw err;
        if (isChainLevelError(err)) {
          opts.onServedBy?.(url);
          // The node answered (e.g. "no history"): that is progress too.
          announce({ kind: "ok", method, rows: null, at: Date.now() });
        }
        opts.onAttemptError?.(err);
        // Chain answered (endpoint healthy) or the request itself is
        // wrong: surface without parking the endpoint.
        if (isChainLevelError(err) || !isRetryableSameEndpoint(err)) throw err;
        if (err instanceof PearlRpcHttpError && (err.status === 503 || err.status === 429)) limiter.drain();
        if (attempt >= tuning.maxRetries) break;
        const delay = backoffDelayMs(attempt, err);
        if (spent + delay > budgetMs) break;
        announce({
          kind: "retry",
          method,
          attempt: attempt + 1,
          reason: err instanceof PearlRpcHttpError ? `HTTP ${err.status}` : err instanceof PearlRpcTimeoutError ? "timeout" : "network",
          at: Date.now(),
        });
        await sleep(delay, opts.signal);
        spent += delay;
      }
    }
    if (!opts.soft) markEndpointUnhealthy(url, Date.now());
    announce({ kind: "failover", method, at: Date.now() });
  }
  throw lastErr ?? new Error("rpc pool exhausted");
}

// ─── Activity feed ────────────────────────────────────────────────────────
// v0.8: every Pearl RPC answer and every retry is announced here, so a
// waiting screen can show real progress ("1,240 transactions read") and
// tell "slow but moving" from "stuck". Presentation only: listeners can't
// influence a request, and a throwing listener is ignored.
export type PearlRpcActivity =
  | { kind: "ok"; method: string; rows: number | null; at: number }
  | { kind: "retry"; method: string; attempt: number; reason: string; at: number }
  | { kind: "failover"; method: string; at: number };
const activityListeners = new Set<(a: PearlRpcActivity) => void>();

/** Subscribe to Pearl RPC activity; returns the unsubscribe function. */
export function subscribePearlRpcActivity(fn: (a: PearlRpcActivity) => void): () => void {
  activityListeners.add(fn);
  return () => activityListeners.delete(fn);
}

function announce(a: PearlRpcActivity): void {
  for (const fn of activityListeners) {
    try {
      fn(a);
    } catch {
      /* presentation only */
    }
  }
}

async function call<T>(method: string, params: unknown[], opts?: PearlCallOptions): Promise<T> {
  return callPearlRpc<T>(method, params, opts);
}

// PRL float → grains. Round via toFixed(8) string to dodge float drift.
// A malicious or buggy sentry could send NaN/Infinity (toFixed throws),
// or a negative value (would poison the running total in the pool walk).
// Reject those at the boundary so a single bad vout can't crash a 20-
// address walk or under-report balance.
function prlToGrains(value: number): bigint {
  if (!Number.isFinite(value) || value < 0) {
    throw new Error("E_INVALID_RPC_VALUE");
  }
  const [whole, frac = ""] = value.toFixed(8).split(".");
  const fracPadded = (frac + "00000000").slice(0, 8);
  return BigInt(whole) * 100_000_000n + BigInt(fracPadded);
}

function voutPaysAddress(vout: RawTxVout, address: string): boolean {
  if (vout.scriptPubKey.address === address) return true;
  return Array.isArray(vout.scriptPubKey.addresses) &&
    vout.scriptPubKey.addresses.includes(address);
}

// Default pagination depth. A hostile or buggy sentry that returns
// `page.length === PAGE` on every request (looping cursor, dummy data,
// reorg replay) would otherwise spin the tab indefinitely — 100% CPU,
// memory growth, no observable error.
//
// v0.3.1: raised from 20 → 60. The old 2000-tx ceiling was masking
// spendable funds on high-activity wallets — balance walks would
// degrade and Send would throw E_INSUFFICIENT_FUNDS even though the
// chain held more coins than the cap-truncated walk found. Callers
// that *need* to go deeper (e.g. a Send retry after E_INSUFFICIENT_FUNDS
// on a degraded walk) can pass a higher `maxPages` to ratchet up to
// MAX_UTXO_WALK_PAGES_HARD before we genuinely give up.
export const MAX_UTXO_WALK_PAGES = 60;

// Hard ceiling. Callers passing larger maxPages are clamped here.
// 200 pages × 100 = 20,000 txs per address. At 20 addresses in the
// pool that's 400k txs — beyond which we refuse to spin further to
// keep the tab responsive even on a hostile-sentry tarpit. A retail
// wallet hitting this number genuinely needs a desktop client.
export const MAX_UTXO_WALK_PAGES_HARD = 200;

// Per-page item cap. A sentry that returns 50k entries in a single page
// (intentional flood, JSON-RPC misconfig) would blow the worker heap
// even before we hit MAX_UTXO_WALK_PAGES. Hard-reject anything 5×
// the requested page size — that's a server bug, not a tx history.
export const MAX_RPC_PAGE_LENGTH = 500;

export interface PrlBalanceResult {
  grains: bigint;
  // `true` when the walk hit MAX_UTXO_WALK_PAGES / MAX_RPC_PAGE_LENGTH
  // before exhausting the address history. The returned grain total is
  // a best-effort partial sum; the caller should surface a "partial"
  // label so the user doesn't act on under-reported funds.
  degraded: boolean;
}

/**
 * Returns the confirmed + mempool balance (in grains) for `address`.
 *
 * v0.3.1: now a thin wrapper around fetchPrlUtxos so balance and spend
 * walks can never diverge. Previously balance walked one way and Send
 * walked another; a sentry returning some vouts without scriptPubKey.hex
 * (which Send can't sign against) would inflate the displayed balance
 * over what was actually spendable, producing the mysterious "500k PRL
 * displayed but Send says insufficient" failure mode.
 *
 * `degraded` here means either the walk hit the page cap OR at least
 * one vout was dropped for missing scriptHex. Either way the displayed
 * total is not the chain's real balance: a dropped vout makes it low,
 * and a capped walk (oldest-first) can count receipts whose spends lie
 * beyond the cap, making it high.
 */
export async function fetchPrlBalanceGrains(
  address: string,
  opts: FetchUtxosOptions = {},
): Promise<PrlBalanceResult> {
  const { utxos, degraded, droppedNoScript } = await fetchPrlUtxos(address, opts);
  let total = 0n;
  for (const u of utxos) total += u.valueGrains;
  return { grains: total, degraded: degraded || droppedNoScript > 0 };
}

// ─── Complete-history cache (activity reuse) ───────────────────────────
// When a balance walk sees an address's ENTIRE history in its first page
// (or the address has no history at all), keep those raw txs briefly so
// the activity scan can classify them without asking the RPC again. This
// roughly halves dashboard RPC traffic for a typical wallet. Display-only consumer; never used for coin selection.
export interface AddressHistory {
  txs: readonly RawTx[];
  at: number;
}
const historyCache = new Map<string, AddressHistory>();
const HISTORY_CACHE_MAX = 200;

function rememberCompleteHistory(address: string, txs: RawTx[], epoch: number): void {
  // A read that started before a lock / wipe / wallet switch must not
  // repopulate the cache that clear just emptied.
  if (epoch !== memoryEpoch()) return;
  if (historyCache.size >= HISTORY_CACHE_MAX) {
    const oldest = historyCache.keys().next().value;
    if (oldest !== undefined) historyCache.delete(oldest);
  }
  historyCache.delete(address);
  historyCache.set(address, { txs, at: Date.now() });
}

/** Complete raw history of `address` captured by a recent balance walk,
 *  or undefined if none is fresher than `maxAgeMs`. */
export function getFreshAddressHistory(address: string, maxAgeMs: number): AddressHistory | undefined {
  const h = historyCache.get(address);
  if (!h || Date.now() - h.at > maxAgeMs) return undefined;
  return h;
}

/** Drops every cached address history (lock / wipe / wallet switch). */
export function clearAddressHistory(): void {
  historyCache.clear();
}
onBalanceMemoryClear(clearAddressHistory);

/** Test hook. */
export function _clearAddressHistoryForTests(): void {
  historyCache.clear();
}

/** Test hook: number of cached address histories. */
export function _addressHistorySizeForTests(): number {
  return historyCache.size;
}

export interface PrlUtxo {
  txid: string;
  vout: number;
  valueGrains: bigint;
  scriptHex: string;
}

export interface PrlUtxoSet {
  utxos: PrlUtxo[];
  degraded: boolean;
  /** Number of vouts dropped because scriptPubKey.hex was missing/invalid.
   *  When nonzero the visible chain balance exceeds spendable — the UI
   *  surfaces it so a "500k displayed but Send says insufficient" gap
   *  becomes legible instead of mysterious. */
  droppedNoScript: number;
  /** True when the address has ANY transaction history (spent or not).
   *  Address discovery uses this as "used" for the BIP-44 gap limit; an
   *  address the node reports as "No information available" (-5) or with
   *  an empty first page is unused. */
  used: boolean;
  /** outpoint ("txid:vout") → txid of the transaction the walk saw
   *  spending it, for outputs the walk saw paying this address (so the
   *  funding tx is known to the node too). Positive evidence that a coin
   *  moved, unlike its mere absence from `utxos` (an evicted unconfirmed
   *  funding tx also drops it). */
  spentBy?: ReadonlyMap<string, string>;
}

export interface FetchUtxosOptions {
  /** Override the default walk depth. Clamped to MAX_UTXO_WALK_PAGES_HARD.
   *  Use this when a previous walk came back `degraded:true` and the
   *  caller wants to dig deeper before throwing E_INSUFFICIENT_FUNDS. */
  maxPages?: number;
  /** Token-bucket lane for this walk's requests (default "high"). */
  priority?: RpcPriority;
  /** Cancels the walk between/within pages. */
  signal?: AbortSignal;
  /** Session epoch (memoryEpoch()) of the scan this walk belongs to,
   *  captured once when that scan started. The history cache is written
   *  only while it is still current, so an address a pre-clear scan
   *  launches after a lock / wipe can't refill it. Default: now. */
  epoch?: number;
}

/**
 * Like fetchPrlBalanceGrains but returns the full UTXO set instead of a
 * grain sum — needed by the send flow so the signer knows which prev-
 * outs to consume and bind into the taproot sighash. Same two-pass
 * walk, same MAX_UTXO_WALK_PAGES / MAX_RPC_PAGE_LENGTH guards, same
 * degraded fallback. Returns `degraded:true` rather than throwing on
 * cap-hit so a hostile sentry can't deny the user spending capability
 * — they'll spend what they can prove instead of nothing.
 *
 * Any vout missing scriptPubKey.hex is silently dropped: the signer
 * can't bind it into the sighash without the script, and sending a
 * tx with a fabricated scriptPubKey would simply be rejected by the
 * mempool. Visible-balance numbers diverging from spendable-utxo
 * numbers is the safer failure mode (user notices, sentry is asked
 * for full data) than silently broadcasting an invalid tx.
 */
export async function fetchPrlUtxos(
  address: string,
  opts: FetchUtxosOptions = {},
): Promise<PrlUtxoSet> {
  const PAGE = 100;
  const maxPages = Math.min(
    Math.max(1, opts.maxPages ?? MAX_UTXO_WALK_PAGES),
    MAX_UTXO_WALK_PAGES_HARD,
  );
  // Session epoch of the scan (or of this walk's start; see
  // rememberCompleteHistory). Also gates the checkpoint write.
  const epoch = opts.epoch ?? memoryEpoch();
  type Held = { valueGrains: bigint; scriptHex: string };

  // v0.8 scan checkpoint (services/scan-checkpoint.ts): the settled start
  // of this address's history from an earlier walk. Resume reads from its
  // last transaction (the anchor) onward; the anchor must come back first,
  // in the same block, confirmed — otherwise the checkpoint is dropped and
  // the address is walked from the start.
  //
  // A save also requires (checked in the background after the walk
  // returns): every page and chain check answered by ONE endpoint of a
  // list pinned for this walk; the checkpoint generation and stored wallet
  // unchanged since the walk started (reset / wipe / replace fence it);
  // the block of the last settled tx of every page read, and of a resumed
  // checkpoint's anchor, on the main chain at save time
  // (blocksOnMainChain); and the tip seen before the first page still on
  // the main chain, at most MIN_CONFIRMATIONS-1 blocks back.
  //
  // Why one block per page suffices — relies on the Pearl/btcd node:
  // searchrawtransactions answers from one address-index read (a single
  // DB.View), lists confirmed txs in ascending block order, and fails the
  // whole response if any tx's block is not on its main chain. So a page
  // is one chain view, and its last settled block on the final main chain
  // puts every settled tx of the page on that chain's ancestry. Folding is
  // order-independent within a walk (apply: spent outputs never re-added);
  // across a checkpoint boundary it assumes that same ascending order.
  //
  // Residual risk, accepted by the owner (docs/SCAN-CACHE.md): each
  // header check proves its block was on the main chain WHEN it answered,
  // not that all of them sit on one chain. A node that keeps flipping
  // between deep forks during verification, or one URL fronting backends
  // with different chain views, can still get a mixed checkpoint saved.
  // It persists until 'Clear saved scan progress' or the 30-day full re-walk.
  // The same bound covers wrong decoded values with truthful block
  // hashes: the anchor check proves position, not content.
  //
  // Page caps (maxPages, MAX_UTXO_WALK_PAGES*) bound the requests of ONE
  // call. With a checkpoint a later call continues where the last stopped,
  // so a heavy address completes over several loads and a warm call can be
  // complete (degraded:false) where a cold call with the same cap was not.
  const endpoints = candidateEndpoints();
  const cpKey = checkpointKey(endpoints.join(" "), address);
  const { checkpoint: cp, generation } = await loadCheckpoint(cpKey, Date.now(), opts.signal);
  const served = new Set<string>();
  const callOpts = { priority: opts.priority, signal: opts.signal, endpoints, onServedBy: (u: string) => served.add(u) };
  const chainAtStart = generation === null ? null : await chainTip(endpoints, callOpts);
  if (opts.signal?.aborted) throw opts.signal.reason ?? new Error("aborted");

  let utxo = new Map<string, Held>();
  let seenOutputs = new Set<string>();
  let spenders = new Map<string, string>();
  let droppedNoScript = 0;
  let noScriptKeys = new Set<string>();
  let skip = 0;
  let pageCount = 0;
  let degraded = false;
  // Checkpoint bookkeeping: `settled` leading txs (all ≥ MIN_CONFIRMATIONS
  // deep, contiguous from index 0) have been applied; `snap` is the walk
  // state right after them, taken when the first unsettled tx appears.
  let resuming = false;
  let settled = 0;
  let settledOpen = true;
  let anchor: { txid: string; blockhash: string } | null = null;
  let snap: CheckpointSnap | null = null;
  // Block of the last settled tx of every page that fed the snapshot (and
  // of a resumed checkpoint's anchor). One page is one chain view; if its
  // last block is on the main chain at save time, every settled tx of that
  // page is on the final chain's ancestry. Checked before any save.
  let pageBlocks = new Set<string>();
  let rejectedAnchor: string | null = null;
  let tainted = false; // a page failed a sanity check: save nothing
  let fullScanAt = Date.now();

  if (cp) {
    resuming = true;
    utxo = new Map(cp.utxos);
    seenOutputs = new Set([...cp.utxos.keys(), ...cp.spentBy.keys(), ...cp.noScript]);
    spenders = new Map(cp.spentBy);
    noScriptKeys = new Set(cp.noScript);
    droppedNoScript = cp.noScript.size;
    skip = cp.count - 1;
    settled = cp.count;
    anchor = { txid: cp.anchorTxid, blockhash: cp.anchorBlockhash };
    fullScanAt = cp.fullScanAt;
  }
  const restartFromScratch = async () => {
    // Best-effort and never awaited: optional storage can't stall the walk.
    // Only the row this walk rejected is dropped (not one another tab
    // wrote meanwhile), and a later save may replace it even if longer.
    if (cp) {
      rejectedAnchor = cp.anchorTxid;
      void dropCheckpoint(cpKey, cp.anchorTxid, cp.anchorBlockhash);
    }
    resuming = false;
    utxo = new Map();
    seenOutputs = new Set();
    spenders = new Map();
    noScriptKeys = new Set();
    droppedNoScript = 0;
    skip = 0;
    pageCount = 0;
    settled = 0;
    settledOpen = true;
    anchor = null;
    snap = null;
    pageBlocks = new Set();
    fullScanAt = Date.now();
  };

  // Folds a run of consecutive history txs into the walk state: outputs
  // paying the address first, then the inputs that spend them (same order
  // the pre-checkpoint walk used per page).
  const apply = (txs: readonly RawTx[]) => {
    for (const tx of txs) {
      for (const vout of tx.vout) {
        if (!voutPaysAddress(vout, address)) continue;
        const key = `${tx.txid}:${vout.n}`;
        if (seenOutputs.has(key)) continue;
        seenOutputs.add(key);
        const scriptHex = vout.scriptPubKey.hex;
        if (!scriptHex || !/^[0-9a-fA-F]+$/.test(scriptHex)) {
          droppedNoScript++;
          noScriptKeys.add(key);
          continue;
        }
        // An output whose spend was already seen (listed before it, e.g.
        // mempool txs out of dependency order) is not unspent.
        if (spenders.has(key)) continue;
        utxo.set(key, { valueGrains: prlToGrains(vout.value), scriptHex });
      }
    }
    for (const tx of txs) {
      for (const vin of tx.vin) {
        if (!vin.txid || vin.vout === undefined) continue;
        utxo.delete(`${vin.txid}:${vin.vout}`);
        if (typeof tx.txid === "string") spenders.set(`${vin.txid}:${vin.vout}`, tx.txid.toLowerCase());
      }
    }
  };
  const takeSnap = (): CheckpointSnap => {
    const spentBy = new Map<string, string>();
    for (const [k, v] of spenders) if (seenOutputs.has(k)) spentBy.set(k, v);
    return { utxos: new Map(utxo), spentBy, noScript: new Set(noScriptKeys) };
  };

  while (true) {
    if (pageCount >= maxPages) {
      degraded = true;
      break;
    }
    let page: RawTx[];
    try {
      // A transient failure (503/429/timeout) on this page is retried
      // with backoff INSIDE call(), so the walk resumes at the same
      // `skip` with everything gathered so far intact — one busy page no
      // longer throws away the whole address.
      page = await call<RawTx[]>("searchrawtransactions", [address, 1, skip, PAGE], callOpts);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("No information available about address")) {
        if (resuming && pageCount === 0) {
          // The node knows no history where the checkpoint has 100+ txs.
          await restartFromScratch();
          continue;
        }
        if (pageCount === 0) {
          if (opts.signal?.aborted) throw opts.signal.reason ?? new Error("aborted");
          rememberCompleteHistory(address, [], epoch);
          return { utxos: [], degraded: false, droppedNoScript: 0, used: false, spentBy: new Map() };
        }
        // -5 after earlier non-empty pages: history ended exactly at a
        // page boundary. Keep what the walk already gathered.
        break;
      }
      throw err;
    }
    // Shape first, on every page (a resumed first page too): anything but
    // an array of objects is no answer.
    if (page !== null && page !== undefined && (!Array.isArray(page) || page.some((t) => !t || typeof t !== "object"))) {
      throw new PearlRpcMalformedResponseError("searchrawtransactions page");
    }
    if (resuming && pageCount === 0) {
      const a = Array.isArray(page) ? page[0] : undefined;
      if (
        !a ||
        page.length > MAX_RPC_PAGE_LENGTH ||
        a.txid !== anchor!.txid ||
        a.blockhash !== anchor!.blockhash ||
        !(typeof a.confirmations === "number" && a.confirmations >= 1)
      ) {
        await restartFromScratch();
        continue;
      }
    } else {
      if (!page || page.length === 0) {
        if (pageCount === 0) rememberCompleteHistory(address, [], epoch);
        break;
      }
      if (pageCount === 0 && page.length < PAGE) {
        rememberCompleteHistory(address, page, epoch);
      }
    }
    const rawLength = page.length;
    // More rows than requested: the walk continues, reports itself
    // degraded, and saves nothing.
    if (rawLength > PAGE) {
      tainted = true;
      degraded = true;
    }
    if (page.length > MAX_RPC_PAGE_LENGTH) {
      degraded = true;
      tainted = true;
      page = page.slice(0, MAX_RPC_PAGE_LENGTH);
    }
    // The verified anchor was already applied (it is the checkpoint's last tx).
    const fresh = resuming && pageCount === 0 ? page.slice(1) : page;

    if (settledOpen) {
      let j = 0;
      while (j < fresh.length && isSettledTx(fresh[j]!, address)) j++;
      apply(fresh.slice(0, j));
      settled += j;
      if (j > 0) {
        anchor = { txid: fresh[j - 1]!.txid, blockhash: fresh[j - 1]!.blockhash! };
        pageBlocks.add(anchor.blockhash);
      }
      if (j < fresh.length) {
        settledOpen = false;
        snap = takeSnap();
        apply(fresh.slice(j));
      }
    } else {
      apply(fresh);
    }

    pageCount++;
    if (degraded) break;
    if (rawLength < PAGE) break;
    skip += rawLength;
  }

  // Every applied tx was settled (history ended, or the page cap hit while
  // still inside settled history): the final state is the prefix state.
  if (settledOpen) snap = takeSnap();
  if (
    !tainted &&
    snap &&
    anchor &&
    settled >= CHECKPOINT_MIN_TXS &&
    (!cp || !resuming || settled > cp.count) &&
    epoch === memoryEpoch() &&
    !opts.signal?.aborted &&
    chainAtStart !== null
  ) {
    if (resuming && cp) pageBlocks.add(cp.anchorBlockhash);
    const blocks = [...pageBlocks];
    const toSave = { count: settled, anchorTxid: anchor.txid, anchorBlockhash: anchor.blockhash, ...snap, fullScanAt };
    // Verified and saved in the background: the result is returned now. The
    // checks are not tied to the caller's signal; they run on the low lane
    // through the same pinned endpoints and still count toward `served`.
    const bg = { priority: "low" as const, endpoints, onServedBy: callOpts.onServedBy };
    trackCheckpointSave(
      cpKey,
      async () => {
        if (!(await blocksOnMainChain(blocks, bg))) return;
        if (!(await chainUnchangedSince(chainAtStart, bg))) return;
        if (served.size !== 1 || epoch !== memoryEpoch()) return;
        await saveCheckpoint(cpKey, toSave, generation, Date.now(), rejectedAnchor);
      },
    );
  }
  // A cancelled walk never resolves with a result, even if the save ran.
  if (opts.signal?.aborted) throw opts.signal.reason ?? new Error("aborted");

  const out: PrlUtxo[] = [];
  for (const [key, held] of utxo) {
    const [txid, voutStr] = key.split(":");
    out.push({
      txid: txid!,
      vout: Number(voutStr),
      valueGrains: held.valueGrains,
      scriptHex: held.scriptHex,
    });
  }
  const spentBy = new Map<string, string>();
  for (const [key, spender] of spenders) if (seenOutputs.has(key)) spentBy.set(key.toLowerCase(), spender);
  return { utxos: out, degraded, droppedNoScript, used: pageCount > 0, spentBy };
}

interface CheckpointSnap {
  utxos: Map<string, { valueGrains: bigint; scriptHex: string }>;
  spentBy: Map<string, string>;
  noScript: Set<string>;
}

// One background verify+save per checkpoint key at a time: a Send that
// walks while the dashboard's save is still verifying doesn't start a
// second, duplicate verification.
const pendingCheckpointSaves = new Map<string, Promise<void>>();
function trackCheckpointSave(key: string, start: () => Promise<void>): void {
  if (pendingCheckpointSaves.has(key)) return;
  const p = start().catch(() => undefined);
  pendingCheckpointSaves.set(key, p);
  void p.finally(() => {
    if (pendingCheckpointSaves.get(key) === p) pendingCheckpointSaves.delete(key);
  });
}

/** Test hook: is a background save running for this key? */
export function _checkpointSavePendingForTests(key: string): boolean {
  return pendingCheckpointSaves.has(key);
}

/** Test hook: wait for background checkpoint verification + saves. */
export async function _flushCheckpointSavesForTests(): Promise<void> {
  while (pendingCheckpointSaves.size > 0) await Promise.all([...pendingCheckpointSaves.values()]);
}

/** True when every block is on the node's main chain now (verbose
 *  getblockheader answers only for main-chain blocks: btcd/Pearl
 *  handleGetBlockHeader → BlockHeightByHash). */
async function blocksOnMainChain(blocks: readonly string[], opts: ChainCallOpts): Promise<boolean> {
  try {
    for (const hash of blocks) {
      const h = await call<{ hash?: unknown; confirmations?: unknown }>("getblockheader", [hash, true], opts);
      if (h?.hash !== hash || typeof h.confirmations !== "number" || h.confirmations < 1) return false;
    }
    return true;
  } catch {
    return false;
  }
}

// Chain tip snapshot for checkpoint consistency, reused for a few minutes
// per endpoint list: an older snapshot only widens the window it covers.
const CHAIN_TIP_REUSE_MS = 5 * 60 * 1000;
const chainTipCache = new Map<string, { height: number; hash: string; at: number }>();
const chainTipFailedUntil = new Map<string, number>();
const CHAIN_TIP_FAIL_MS = 60_000;
const CHAIN_TIP_BUDGET_MS = 3_000;

/** Test hook. */
export function _clearChainTipCacheForTests(): void {
  chainTipCache.clear();
  chainTipFailedUntil.clear();
}

type ChainCallOpts = PearlCallOptions & { endpoints: readonly string[] };

/** Best block (height, hash) through `opts.endpoints`; null on any failure
 *  (the walk then saves no checkpoint). */
async function chainTip(endpoints: readonly string[], opts: ChainCallOpts): Promise<{ height: number; hash: string } | null> {
  const key = endpoints.join(" ");
  const hit = chainTipCache.get(key);
  if (hit && Date.now() - hit.at < CHAIN_TIP_REUSE_MS) return hit;
  // Optional: a failed read is not retried by every walk for a minute, and
  // never holds up the first page for long.
  if ((chainTipFailedUntil.get(key) ?? 0) > Date.now()) return null;
  const fail = () => {
    chainTipFailedUntil.set(key, Date.now() + CHAIN_TIP_FAIL_MS);
    return null;
  };
  try {
    // Hard deadline for the whole optional read (queue, first attempt,
    // retries): history reading never waits longer than this for it.
    const ctrl = new AbortController();
    const deadline = setTimeout(() => ctrl.abort(new Error("E_TIP_DEADLINE")), CHAIN_TIP_BUDGET_MS);
    const onOuter = () => ctrl.abort(opts.signal?.reason);
    opts.signal?.addEventListener("abort", onOuter, { once: true });
    let info: { blocks?: unknown; bestblockhash?: unknown };
    try {
      info = await call<{ blocks?: unknown; bestblockhash?: unknown }>("getblockchaininfo", [], {
        ...opts,
        signal: ctrl.signal,
        soft: true,
        retryBudgetMs: CHAIN_TIP_BUDGET_MS,
        timeoutMs: CHAIN_TIP_BUDGET_MS,
      });
    } finally {
      clearTimeout(deadline);
      opts.signal?.removeEventListener("abort", onOuter);
    }
    const height = info?.blocks;
    const hash = info?.bestblockhash;
    if (typeof height !== "number" || !Number.isSafeInteger(height) || height < 0) return fail();
    if (typeof hash !== "string" || !/^[0-9a-f]{64}$/.test(hash)) return fail();
    const tip = { height, hash, at: Date.now() };
    chainTipCache.set(key, tip);
    return tip;
  } catch (err) {
    if (opts.signal?.aborted) throw err;
    return fail();
  }
}

/** True when the block at `start.height` is still `start.hash` and the
 *  tip has moved at most CHECKPOINT_MIN_CONFIRMATIONS-1 blocks: every tx
 *  read with ≥ MIN_CONFIRMATIONS then sits at or below `start`, on the
 *  chain the walk ends on. */
async function chainUnchangedSince(start: { height: number; hash: string }, opts: ChainCallOpts): Promise<boolean> {
  const ok = await chainUnchangedSinceUncached(start, opts);
  // A snapshot that no longer qualifies is re-read on the next walk.
  if (!ok) chainTipCache.delete(opts.endpoints.join(" "));
  return ok;
}

async function chainUnchangedSinceUncached(start: { height: number; hash: string }, opts: ChainCallOpts): Promise<boolean> {
  try {
    const info = await call<{ blocks?: unknown }>("getblockchaininfo", [], opts);
    const h1 = info?.blocks;
    if (typeof h1 !== "number" || !Number.isSafeInteger(h1)) return false;
    if (h1 < start.height || h1 - start.height > CHECKPOINT_MIN_CONFIRMATIONS - 1) return false;
    const hash = await call<unknown>("getblockhash", [start.height], opts);
    return hash === start.hash;
  } catch {
    return false;
  }
}

/** A tx deep enough to enter a checkpoint (and to anchor one). */
function isSettledTx(tx: RawTx, address: string): boolean {
  // An output paying the address without a usable script stays outside the
  // checkpoint: it is re-read every time, so a node that later returns the
  // script makes the coin spendable again (it is not stored as dropped).
  for (const vout of tx.vout ?? []) {
    if (voutPaysAddress(vout, address) && !(vout.scriptPubKey.hex && /^[0-9a-fA-F]+$/.test(vout.scriptPubKey.hex))) return false;
  }
  return (
    typeof tx.confirmations === "number" &&
    tx.confirmations >= CHECKPOINT_MIN_CONFIRMATIONS &&
    typeof tx.blockhash === "string" &&
    /^[0-9a-f]{64}$/.test(tx.blockhash) &&
    typeof tx.txid === "string" &&
    /^[0-9a-f]{64}$/.test(tx.txid)
  );
}

/**
 * Thrown when a broadcast's outcome cannot be determined: the request may
 * or may not have reached the node (timeout, dropped connection, gateway
 * error after send). The UI must NOT present this as a failure — the tx
 * may be in the mempool. Re-broadcasting the same raw tx is safe (the node
 * answers "already have transaction", which we treat as success).
 */
export class BroadcastStatusUnknownError extends Error {
  readonly code = "E_BROADCAST_STATUS_UNKNOWN" as const;
  constructor(
    readonly txid: string | null,
    readonly cause: unknown,
  ) {
    super(
      `E_BROADCAST_STATUS_UNKNOWN: broadcast status unknown — check the explorer` +
        (txid ? ` for txid ${txid}` : "") +
        ` before retrying`,
    );
    this.name = "BroadcastStatusUnknownError";
  }
}

// btcd: "already have transaction <id>" (mempool) / "transaction already
// exists" (mined). Core-style nodes: "txn-already-in-mempool",
// "txn-already-known", "transaction already in block chain".
const ALREADY_KNOWN_RE =
  /already have transaction|transaction already exists|txn-already-(in-mempool|known)|already in (the )?(mempool|block ?chain)/i;

/** True when a sendrawtransaction rejection means the node already holds
 *  this exact transaction — i.e. the broadcast effectively succeeded. */
export function isAlreadyKnownBroadcastError(err: unknown): boolean {
  return err instanceof Error && /^rpc -?\d+:/.test(err.message) && ALREADY_KNOWN_RE.test(err.message);
}

function parseRawTx(rawHex: string): btc.Transaction | null {
  try {
    return btc.Transaction.fromRaw(hexToBytes(rawHex), {
      allowUnknownOutputs: true,
      allowUnknownInputs: true,
      disableScriptCheck: true,
    });
  } catch {
    return null;
  }
}

/** Local txid of a raw tx (non-witness double-SHA256), or null if it
 *  can't be parsed. Used to report "already known" as success and to
 *  give the user an explorer handle when the outcome is unknown. */
export function rawTxId(rawHex: string): string | null {
  const tx = parseRawTx(rawHex);
  if (!tx) return null;
  try {
    return tx.id;
  } catch {
    return null;
  }
}

/** Outpoints a raw tx spends, or null if it can't be parsed. */
export function rawTxInputs(rawHex: string): { txid: string; vout: number }[] | null {
  const tx = parseRawTx(rawHex);
  if (!tx || tx.inputsLength === 0) return null;
  const out: { txid: string; vout: number }[] = [];
  for (let i = 0; i < tx.inputsLength; i++) {
    const inp = tx.getInput(i);
    if (!inp.txid || inp.index === undefined) return null;
    let hex = "";
    for (const b of inp.txid) hex += b.toString(16).padStart(2, "0");
    out.push({ txid: hex, vout: inp.index });
  }
  return out;
}

/** Pearl address of a P2TR output script (hex); null for any other script. */
export function p2trScriptAddress(scriptHex: string): string | null {
  if (!/^5120[0-9a-f]{64}$/i.test(scriptHex)) return null;
  try {
    return encodeTaprootAddress(hexToBytes(scriptHex.slice(4).toLowerCase()), pearlParams());
  } catch {
    return null;
  }
}

/** Outputs of a raw tx (address null for a non-P2TR script), or null if
 *  it can't be parsed. */
export function rawTxOutputs(rawHex: string): { address: string | null; amountGrains: bigint }[] | null {
  const tx = parseRawTx(rawHex);
  if (!tx || tx.outputsLength === 0) return null;
  const out: { address: string | null; amountGrains: bigint }[] = [];
  for (let i = 0; i < tx.outputsLength; i++) {
    const o = tx.getOutput(i);
    if (!o.script || o.amount === undefined) return null;
    out.push({ address: p2trScriptAddress(bytesToHex(o.script)), amountGrains: o.amount });
  }
  return out;
}

/** The node's copy of `txid`, only if it really hashes to `txid`; null
 *  for anything else (absent, odd answer, transport failure). */
export async function fetchVerifiedRawTx(txid: string): Promise<string | null> {
  const want = txid.toLowerCase();
  try {
    const raw = await call<unknown>("getrawtransaction", [want, 0], { priority: "high" });
    return typeof raw === "string" && /^[0-9a-f]+$/i.test(raw) && rawTxId(raw) === want ? raw : null;
  } catch {
    return null;
  }
}

export type PearlTxProbe = "found" | "absent" | "unknown";

// btcd: "No information available about transaction"; Core-style: "No such
// mempool or blockchain transaction". Both are code -5.
const NO_TX_INFO_RE = /^rpc -5:.*(no information available about transaction|no such mempool (or blockchain )?transaction)/i;

/**
 * Asks the node whether it holds `txid` (mempool or chain) via
 * getrawtransaction. "found" only when the returned raw tx really hashes
 * to `txid`; "absent" only on the node's explicit "no such transaction";
 * anything else (transport failure, odd answer) is "unknown".
 */
export async function probePearlTx(txid: string | null, opts: { signal?: AbortSignal } = {}): Promise<PearlTxProbe> {
  if (!txid || !/^[0-9a-f]{64}$/i.test(txid)) return "unknown";
  const want = txid.toLowerCase();
  try {
    const raw = await call<unknown>("getrawtransaction", [want, 0], {
      priority: "high",
      signal: opts.signal,
    });
    if (typeof raw === "string" && /^[0-9a-f]+$/i.test(raw) && rawTxId(raw) === want) return "found";
    return "unknown";
  } catch (err) {
    if (opts.signal?.aborted) throw err;
    if (err instanceof Error && NO_TX_INFO_RE.test(err.message)) return "absent";
    return "unknown";
  }
}

export type BroadcastRejectionClass = "deterministic" | "state-dependent";

// Rejections that depend on what the node already holds — and so can be
// CAUSED by our own earlier, possibly delivered attempt of the very same
// bytes: inputs missing or already spent (by our tx in its mempool or a
// block), orphan / missing parents, mempool conflicts and replacement
// rules, finality / sequence locks, mempool chain or capacity limits.
const STATE_DEPENDENT_REJECTION_RE =
  /missingorspent|missing[- ]?inputs?|already spent|fully[- ]spent|spent by|orphan|missing (parent|reference)|conflict|replacement|insufficient fee|rbf|non-?final|not final|sequence ?lock|bip68|too-long-mempool-chain|ancestor|descendant|mempool (is )?full|mempool min fee/i;

// Rejections decided by the transaction's own content, the same on every
// node and at every moment: fee below the relay floor, dust, script or
// signature failure, non-standard or oversized, value errors.
const DETERMINISTIC_REJECTION_RE =
  /min relay fee|under the required amount|insufficient priority|dust|script|signature|sig-?op|not standard|non-?standard|scriptpubkey|bare-multisig|multi-op-return|tx-size|too (big|large)|oversize|absurdly-high-fee|max-fee-exceeded|bad-txns-(vout|vin|in-belowout|txouttotal|inputvalues|fee)|less than the amount spent|negative|version|decode/i;

/**
 * Classifies a definite sendrawtransaction rejection. "deterministic"
 * only when the reason is about the transaction's own content; state
 * reasons — and anything unrecognised — are "state-dependent": after an
 * attempt that may have reached the node they can be the echo of our own
 * accepted transaction and never prove it absent. A non-transient HTTP
 * status (401/403/413… from a proxy or WAF) proves only that THIS request
 * was refused; it says nothing about whether an earlier attempt of the
 * same bytes was delivered, so it is never "deterministic" — after a
 * possibly delivered attempt it resolves to found or status unknown.
 */
export function classifyBroadcastRejection(err: unknown): BroadcastRejectionClass {
  if (err instanceof PearlRpcHttpError) return "state-dependent";
  const msg = err instanceof Error ? err.message : String(err);
  if (STATE_DEPENDENT_REJECTION_RE.test(msg)) return "state-dependent";
  if (DETERMINISTIC_REJECTION_RE.test(msg)) return "deterministic";
  return "state-dependent";
}

/** probePearlTx, but an "absent" answer is only trusted once a second
 *  probe after tuning.probeRecheckDelayMs agrees (the node may still be
 *  admitting a tx we just submitted). */
async function probeWithRecheck(txid: string | null): Promise<PearlTxProbe> {
  const first = await probePearlTx(txid);
  if (first !== "absent") return first;
  await sleep(tuning.probeRecheckDelayMs);
  return probePearlTx(txid);
}

const TXID_HEX_RE = /^[0-9a-f]{64}$/i;

/**
 * Broadcasts a signed raw transaction. Returns the txid on success.
 *
 * Broadcast is idempotent (same raw tx ⇒ same txid; the node answers
 * "already have transaction" for a duplicate), so transient failures are
 * retried with the shared backoff. Outcome rules:
 *   • node returns this tx's txid (64 hex, equal to the local txid)
 *                                                → success
 *   • node returns anything else as its result   → probed: found → success,
 *                                                  else status unknown
 *   • node says it already has this transaction → success (local txid)
 *   • node rejects on the FIRST contact          → failure (thrown as-is)
 *   • node rejects AFTER an earlier attempt that may have reached it →
 *     the local txid is probed (getrawtransaction, an "absent" re-probed
 *     once after a short delay): found → success; absent on both probes
 *     AND a content-deterministic reason (fee floor, dust, script…) → the
 *     rejection stands (plain failure); anything else — including every
 *     state-dependent reason (inputs missing/spent, orphan, conflict),
 *     an unrecognised one, or a non-transient HTTP status (a refusal of
 *     that request, not a verdict on the tx) — → BroadcastStatusUnknownError
 *   • 2xx with an unusable body (invalid/truncated JSON, null result,
 *     malformed error object) → probed: found → success, else
 *     BroadcastStatusUnknownError
 *   • every attempt failed transiently (and at least one may have been
 *     delivered)                                 → BroadcastStatusUnknownError
 *   • only 429 refusals (refused before forwarding) → failure; any 5xx
 *     may have been forwarded (a proxy's 503 page is not trusted)
 * A client timeout is never reported as a plain failure.
 */
export async function broadcastPearlTx(rawHex: string): Promise<string> {
  const localTxid = rawTxId(rawHex);
  let maybeReachedNode = false;
  let result: unknown;
  try {
    result = await call<unknown>("sendrawtransaction", [rawHex], {
      priority: "high",
      timeoutMs: tuning.broadcastTimeoutMs,
      retryBudgetMs: tuning.broadcastRetryBudgetMs,
      onAttemptError: (err) => {
        // 429 means the request was refused before forwarding. Everything
        // else transient (timeout, network drop, any 5xx) may have been
        // delivered.
        if (err instanceof PearlRpcHttpError && err.status === 429) return;
        if (isRetryableSameEndpoint(err) || err instanceof PearlRpcMalformedResponseError) maybeReachedNode = true;
      },
    });
  } catch (err) {
    if (isAlreadyKnownBroadcastError(err)) {
      if (localTxid) return localTxid;
      throw new BroadcastStatusUnknownError(null, err);
    }
    if (err instanceof PearlRpcMalformedResponseError) {
      // A server answered 2xx: the node may well have accepted the tx.
      if ((await probeWithRecheck(localTxid)) === "found") return localTxid!;
      throw new BroadcastStatusUnknownError(localTxid, err);
    }
    if (isChainLevelError(err) || (err instanceof PearlRpcHttpError && !isTransientHttpStatus(err.status))) {
      // Definitive rejection. If an earlier attempt may already have
      // delivered the tx, the rejection could be about our own tx (e.g.
      // inputs now spent by it): ask the node whether it holds the tx.
      if (!maybeReachedNode) throw err;
      const probe = await probeWithRecheck(localTxid);
      if (probe === "found") return localTxid!;
      if (probe === "absent" && classifyBroadcastRejection(err) === "deterministic") throw err;
      throw new BroadcastStatusUnknownError(localTxid, err);
    }
    // Transport never produced a definitive answer. If no attempt can
    // have been delivered (only 429 refusals), it is a plain failure.
    if (!maybeReachedNode) throw err;
    throw new BroadcastStatusUnknownError(localTxid, err);
  }
  // The node said "accepted". Only this transaction's own id confirms
  // what it accepted; any other answer is resolved by asking for the tx.
  if (localTxid && typeof result === "string" && TXID_HEX_RE.test(result) && result.toLowerCase() === localTxid) {
    return localTxid;
  }
  const unexpected = new PearlRpcMalformedResponseError("unexpected broadcast result");
  if ((await probeWithRecheck(localTxid)) === "found") return localTxid!;
  throw new BroadcastStatusUnknownError(localTxid, unexpected);
}
