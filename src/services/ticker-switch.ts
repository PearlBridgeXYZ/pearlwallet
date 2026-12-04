// Switches the display names (lib/tickers.ts) when the wrapped token is
// renamed on chain. The rename is a timelocked upgrade of the token contract
// that makes symbol() return "WPEARL" instead of "WPRL"; that transaction is
// the cut-over moment, so the wallet follows the chain instead of a deploy.
//
// Read-only: one eth_call of symbol() on the wrapped token, at start and every
// few minutes while the page is visible. Any other answer, or a failed read,
// leaves the current names unchanged.

import { decodeFunctionResult, encodeFunctionData, erc20Abi } from "viem";
import { bridgeConfig } from "./bridge";
import { ethClient } from "../chains/ethereum/rpc";
import type { EthNetwork } from "../chains/ethereum/network";
import { setRenamed } from "../lib/tickers";

export const TICKER_CHECK_EVERY_MS = 5 * 60 * 1000;

/** The symbol the wrapped token reports, or null if it can't be read. */
export async function readWrappedSymbol(network: EthNetwork = "mainnet", signal?: AbortSignal): Promise<string | null> {
  try {
    const cfg = bridgeConfig(network);
    if (/^0x0{40}$/i.test(cfg.wprl)) return null;
    // One raw eth_call (no viem contract helper, so no EIP-3668 CCIP-Read
    // off-chain lookup can follow). `signal`: once aborted, no new request
    // (retry or fallback hop) leaves.
    const raw = await ethClient(network, { signal }).request({
      method: "eth_call",
      params: [{ to: cfg.wprl, data: encodeFunctionData({ abi: erc20Abi, functionName: "symbol" }) }, "latest"],
    });
    if (signal?.aborted) return null;
    const s = decodeFunctionResult({ abi: erc20Abi, functionName: "symbol", data: raw as `0x${string}` });
    return typeof s === "string" ? s : null;
  } catch {
    return null;
  }
}

/** Applies one on-chain answer. Returns the names now shown. */
export function applySymbol(symbol: string | null): "renamed" | "before" | "unchanged" {
  if (symbol === "WPEARL") {
    setRenamed(true);
    return "renamed";
  }
  if (symbol === "WPRL") {
    setRenamed(false);
    return "before";
  }
  return "unchanged";
}

export async function checkTickerSwitch(
  network: EthNetwork = "mainnet",
  signal?: AbortSignal,
): Promise<"renamed" | "before" | "unchanged"> {
  const symbol = await readWrappedSymbol(network, signal);
  // A check stopped meanwhile (Ethereum turned off, page left) applies nothing.
  if (signal?.aborted) return "unchanged";
  return applySymbol(symbol);
}

/** Starts the periodic check (browser only). Returns a stop function. */
export function startTickerSwitch(network: EthNetwork = "mainnet"): () => void {
  if (typeof window === "undefined") return () => {};
  let stopped = false;
  let inFlight = false;
  // One controller for the poller's life: stopping it cancels the check in
  // flight (no further retries or fallback hops) and discards its answer.
  const ctrl = new AbortController();
  const run = () => {
    if (stopped || inFlight || (typeof document !== "undefined" && document.hidden)) return;
    inFlight = true; // never two checks at once, so answers can't land out of order
    void checkTickerSwitch(network, ctrl.signal).finally(() => {
      inFlight = false;
    });
  };
  run();
  const t = setInterval(run, TICKER_CHECK_EVERY_MS);
  const onVisible = () => {
    if (!document.hidden) run();
  };
  document.addEventListener("visibilitychange", onVisible);
  return () => {
    stopped = true;
    ctrl.abort();
    clearInterval(t);
    document.removeEventListener("visibilitychange", onVisible);
  };
}
