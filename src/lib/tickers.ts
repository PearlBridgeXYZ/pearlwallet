// Display names of the two assets. Presentation only: never used in signed
// data, payload formats, storage keys, API field names or comparisons.
//
// Before the rename: PRL (native) and WPRL (wrapped). After: PEARL and WPEARL.
// The switch is the token contract itself: when the wrapped token's on-chain
// symbol() returns "WPEARL" (services/ticker-switch.ts), both names change
// together. The last answer is remembered so a reload shows the right names
// before the chain is read again.

import { useSyncExternalStore } from "react";

export interface Tickers {
  native: "PRL" | "PEARL";
  wrapped: "WPRL" | "WPEARL";
  renamed: boolean;
}

export const BEFORE: Readonly<Tickers> = Object.freeze({ native: "PRL", wrapped: "WPRL", renamed: false });
export const AFTER: Readonly<Tickers> = Object.freeze({ native: "PEARL", wrapped: "WPEARL", renamed: true });

export const TICKERS_STORAGE_KEY = "pearl-wallet-tickers-v1";

function load(): Readonly<Tickers> {
  try {
    if (typeof localStorage !== "undefined" && localStorage.getItem(TICKERS_STORAGE_KEY) === "renamed") return AFTER;
  } catch {
    // storage unavailable: defaults
  }
  return BEFORE;
}

let current: Readonly<Tickers> = load();
const listeners = new Set<() => void>();

/** The names to show right now. */
export function tickers(): Readonly<Tickers> {
  return current;
}

/** Live read-only view for template strings: `${tk.native}`, `${tk.wrapped}`. */
export const tk: { readonly native: string; readonly wrapped: string } = {
  get native() {
    return current.native;
  },
  get wrapped() {
    return current.wrapped;
  },
};

export function setRenamed(renamed: boolean): void {
  const next = renamed ? AFTER : BEFORE;
  if (next === current) return;
  current = next;
  try {
    if (typeof localStorage !== "undefined") {
      if (renamed) localStorage.setItem(TICKERS_STORAGE_KEY, "renamed");
      else localStorage.removeItem(TICKERS_STORAGE_KEY);
    }
  } catch {
    // storage unavailable: in-memory only
  }
  for (const fn of listeners) fn();
}

export function subscribeTickers(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** React: re-renders when the names change. Used at the app root so every
 *  page (none is memoised) re-renders with the new names. */
export function useTickers(): Readonly<Tickers> {
  return useSyncExternalStore(subscribeTickers, tickers, tickers);
}

/** Rewrites PRL / WPRL as whole words in a display string (for text built
 *  elsewhere, e.g. error messages). Lowercase addresses (prl1...) and hex are
 *  untouched. */
export function withTickers(text: string): string {
  if (!current.renamed) return text;
  return text.replace(/\bWPRL\b/g, current.wrapped).replace(/\bPRL\b/g, current.native);
}

/** Test hook. */
export function _resetTickersForTests(): void {
  current = load();
  listeners.clear();
}
