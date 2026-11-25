import { useEffect, useMemo, useState } from "react";
import { subscribePearlRpcActivity } from "../../services/pearl-rpc";
import { asciiBar, composeHealth, COMPOSE_FACTS, factAt } from "../../services/compose-watch";
import "./compose-progress.css";

// v0.8 Send preview waiting state. Shows that work is really happening:
// a slowly turning ASCII pearl, addresses read / total, transactions read,
// elapsed time, a plain "slow, still retrying" notice when the node goes
// quiet, and a rotating fact. Presentation only.

const RAMP = ".:;+x#@";
const FRAMES = 16;

function pearlFrame(theta: number): string {
  return Array.from({ length: 7 }, (_, row) =>
    Array.from({ length: 15 }, (_, col) => {
      const x = (col - 7) / 7;
      const y = (row - 3) / 3.2;
      const r2 = x * x + y * y;
      if (r2 >= 1) return " ";
      const z = Math.sqrt(1 - r2);
      // Light circling the pearl: the highlight turns, the pearl stays put.
      const lx = Math.cos(theta) * 0.75;
      const lz = 0.55 + Math.sin(theta) * 0.25;
      const light = Math.max(0, lx * x - 0.45 * y + lz * z);
      return RAMP[Math.round((0.85 - 0.7 * Math.min(1, light)) * (RAMP.length - 1))];
    }).join(""),
  ).join("\n");
}

const PEARL_FRAMES = Array.from({ length: FRAMES }, (_, i) => pearlFrame((i / FRAMES) * Math.PI * 2));

function fmtElapsed(ms: number): string {
  const s = Math.floor(Math.max(0, ms) / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

export interface ComposeProgressProps {
  usingCache: boolean;
  /** Addresses finished / addresses to read (null until the first one). */
  progress: { done: number; total: number } | null;
  startedAt: number;
}

export default function ComposeProgress({ usingCache, progress, startedAt }: ComposeProgressProps) {
  const [now, setNow] = useState(() => Date.now());
  const [rows, setRows] = useState(0);
  const [lastAnswerAt, setLastAnswerAt] = useState(() => Date.now());
  const [retry, setRetry] = useState<{ attempt: number; reason: string } | null>(null);
  const [frame, setFrame] = useState(0);
  const offset = useMemo(() => Math.floor(Math.random() * COMPOSE_FACTS.length), []);
  const reduced = useMemo(
    () => typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches,
    [],
  );

  useEffect(
    () =>
      subscribePearlRpcActivity((a) => {
        if (a.kind === "ok") {
          setLastAnswerAt(a.at);
          setRetry(null);
          if (a.method === "searchrawtransactions" && a.rows) setRows((n) => n + a.rows!);
        } else if (a.kind === "retry") {
          setRetry({ attempt: a.attempt, reason: a.reason });
        }
      }),
    [],
  );
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  useEffect(() => {
    if (reduced) return;
    const t = setInterval(() => setFrame((f) => (f + 1) % FRAMES), 140);
    return () => clearInterval(t);
  }, [reduced]);

  const elapsed = Math.max(0, now - startedAt);
  const health = composeHealth(lastAnswerAt, now);
  // Cached coins that don't cover the amount fall back to a live walk:
  // once addresses report progress, say so.
  const live = !usingCache || !!progress;
  const headline = !live
    ? "Using the coins your dashboard just read…"
    : progress && progress.total > 0
      ? `Reading your addresses: ${progress.done} of ${progress.total}`
      : "Connecting to the Pearl network…";
  // Screen readers hear milestones, not every address.
  const quarter = progress && progress.total > 0 ? Math.min(4, Math.floor((progress.done / progress.total) * 4)) : -1;
  const spoken = !live
    ? "Preparing the transaction from cached coins."
    : quarter < 0
      ? "Reading your addresses."
      : quarter >= 4
        ? "All addresses read. Preparing the transaction."
        : `Reading your addresses, about ${quarter * 25} percent done.`;

  return (
    <div className="compose-progress mt-4 rounded-pb border border-line p-4" data-health={health}>
      <div className="flex items-start gap-4">
        <pre className="compose-progress-pearl" aria-hidden="true">
          {PEARL_FRAMES[reduced ? 4 : frame]}
        </pre>
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium leading-6" aria-hidden="true">
            {headline}
          </p>
          <span className="sr-only" role="status" aria-live="polite">
            {spoken}
          </span>
          {live && (
            <>
              {progress && progress.total > 0 && (
                <p className="mt-1 overflow-hidden whitespace-nowrap font-mono text-xs tabular-nums text-text-3" aria-hidden="true">
                  {asciiBar(progress.done, progress.total, 16)}
                </p>
              )}
              <p className="mt-1 font-mono text-xs tabular-nums text-text-3" aria-hidden="true">
                {rows.toLocaleString()} transactions read · {fmtElapsed(elapsed)}
              </p>
            </>
          )}
          {health !== "moving" && (
            <p role="status" aria-live="polite" className="mt-2 text-xs leading-6 text-warn">
              The Pearl node is answering slowly
              {retry ? ` (retry ${retry.attempt}, ${retry.reason})` : ""}. Still trying; this stops with an error
              if it doesn't recover. Nothing is signed until you press Send.
            </p>
          )}
          <p key={factAt(elapsed, offset)} className="compose-progress-fact mt-3 text-xs leading-6 text-text-2" aria-hidden="true">
            <span className="text-text-3">Did you know? </span>
            {factAt(elapsed, offset)}
          </p>
        </div>
      </div>
    </div>
  );
}
