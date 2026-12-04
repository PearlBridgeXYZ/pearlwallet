import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import Page from "../components/Page";
import { refusalMessage } from "../components/PendingBroadcasts";
import { useUI } from "../../state/ui-store";
import { useWallet } from "../../state/wallet-store";
import {
  inspectPsbt,
  listVaults,
  signVaultPsbt,
  signVaultSigProof,
  finalizeVaultPsbt,
  broadcastVaultTx,
  descriptorFromRecord,
  feeSuspiciousReason,
} from "../../services/multisig";
import { bytesToHex } from "../../crypto/descriptor";
import { formatGrains } from "../../lib/format";
import { useProposal } from "../../state/proposal-store";
import {
  postPartialSig,
  PostPartialSigError,
  fetchProposalStatus,
  type ProposalStatus,
} from "../../services/vault-relay";
import {
  recoverVaultFromPsbt,
  findMySlotForVault,
  importRecoveredVault,
  defaultVaultLabel,
  VaultRecoveryError,
  type RecoveredVault,
  type MySlot,
} from "../../services/vault-import";
import ImportVaultPrompt from "../components/ImportVaultPrompt";
import { vaultSignErrorMessage } from "../vault-messages";
import type { VaultRecord } from "../../storage/db";
import { tk } from "../../lib/tickers";

// Auto-import flow state for a PSBT that matches no local vault. We try to
// reconstruct the vault from the proposal (trustlessly, bound to the
// address) and prove local signer membership, then offer a one-tap import.
type ImportFlow =
  | { kind: "idle" }
  | { kind: "checking" }
  | { kind: "offer"; recovered: RecoveredVault; slot: MySlot }
  | { kind: "not-signer"; address: string }
  | { kind: "not-vault"; reason: string };

// SignMultisigPsbt — paste a PSBT, match it to a local vault by its
// witness script (which uniquely identifies the vault address), then
// sign and either re-share or broadcast.

type Match =
  | { kind: "unknown"; witnessScriptHex: string }
  | { kind: "matched"; vault: VaultRecord; witnessScriptHex: string };

export default function SignMultisigPsbt() {
  const navigate = useNavigate();
  const multisigEnabled = useUI((s) => s.multisigEnabled);
  const status = useWallet((s) => s.status);
  const [psbtIn, setPsbtIn] = useState("");
  const [psbtCurrent, setPsbtCurrent] = useState<string | null>(null);
  const [vaults, setVaults] = useState<VaultRecord[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [broadcastTxid, setBroadcastTxid] = useState<string | null>(null);

  // Phase 1 sig-return state. When the PSBT arrived via a relay link
  // (VaultProposal stashed it), the token is held here so the user can
  // POST their partial sig back instead of having to manually email /
  // paste the signed PSBT to the originator.
  const [proposalToken, setProposalToken] = useState<string | null>(null);
  const [postState, setPostState] = useState<
    | { kind: "idle" }
    | { kind: "posting" }
    | { kind: "posted"; sigsCollected: number; threshold: number; thresholdMet: boolean }
    | { kind: "error"; message: string }
  >({ kind: "idle" });
  const [relayStatus, setRelayStatus] = useState<ProposalStatus | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  // Latch the signedAt for an attempted post so retry-after-error reuses
  // the same (psbt, signedAt) pair and lands as idempotent rather than
  // as a 409 conflict. Cleared by anything that invalidates the prior
  // attempt (a re-sign, manual edit of the PSBT, new proposal).
  const postSignedAtRef = useRef<number | null>(null);

  useEffect(() => {
    if (!multisigEnabled) navigate("/dashboard", { replace: true });
  }, [multisigEnabled, navigate]);
  useEffect(() => {
    if (status !== "unlocked") navigate("/unlock", { replace: true });
  }, [status, navigate]);

  useEffect(() => {
    (async () => {
      try {
        setVaults(await listVaults());
      } catch {
        // tolerate; matching just falls through to "unknown"
      }
    })();
  }, []);

  // Prefill from a relay-delivered proposal if VaultProposal stashed one.
  // We consume it (single-shot) so a later tab refresh of /vaults/sign
  // doesn't re-stuff the textarea with stale content. Hold the proposal
  // token so the "Post to relay" button can find its way home.
  const consumePsbtProposal = useProposal((s) => s.consumePsbt);
  useEffect(() => {
    const pending = consumePsbtProposal();
    if (pending) {
      setPsbtIn(pending.payload);
      setProposalToken(pending.token);
    }
  }, [consumePsbtProposal]);

  // Status polling — only active when we have a proposal token. 5s
  // cadence is gentle on the relay (it's a single SQLite read) and
  // matches the spec's "wallet shows live progress" goal. Polling
  // stops once the threshold is met OR after a few terminal errors.
  const pollErrorsRef = useRef(0);
  useEffect(() => {
    if (!proposalToken) return;
    if (relayStatus?.thresholdMet) return;

    let cancelled = false;
    let timer: number | null = null;

    const tick = async () => {
      try {
        const s = await fetchProposalStatus(proposalToken);
        if (cancelled) return;
        setRelayStatus(s);
        setStatusError(null);
        pollErrorsRef.current = 0;
        if (s.thresholdMet) return; // stop scheduling
      } catch (e) {
        if (cancelled) return;
        pollErrorsRef.current += 1;
        setStatusError(e instanceof Error ? e.message : String(e));
        if (pollErrorsRef.current >= 5) return; // give up after 5 failures
      }
      timer = window.setTimeout(tick, 5000);
    };
    void tick();

    return () => {
      cancelled = true;
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [proposalToken, relayStatus?.thresholdMet]);

  // Re-derive every vault's outputScript so we can match by hex. We do
  // this once after vaults load — it's cheap (one taproot tweak per
  // vault) and lets the match be a single map lookup.
  const vaultByScriptHex = useMemo(() => {
    const map = new Map<string, VaultRecord>();
    for (const v of vaults) {
      try {
        const desc = descriptorFromRecord(v);
        map.set(bytesToHex(desc.outputScript), v);
      } catch {
        // skip — a corrupt record shouldn't break the rest
      }
    }
    return map;
  }, [vaults]);

  function analyse(psbtB64: string): {
    match: Match;
    info: ReturnType<typeof inspectPsbt> | null;
    error: string | null;
  } {
    try {
      // Two-pass: first inspect with a sentinel threshold + no cosigner
      // set to discover which (if any) local vault this PSBT belongs to.
      // If matched, re-inspect with the matched vault's pubkey set so
      // foreign signatures are counted separately (audit pass 2 Med #2).
      const first = inspectPsbt(psbtB64, 99);
      const vault = vaultByScriptHex.get(first.witnessScriptHex);
      if (!vault) {
        return {
          match: { kind: "unknown", witnessScriptHex: first.witnessScriptHex },
          info: first,
          error: null,
        };
      }
      const info = inspectPsbt(psbtB64, vault.threshold, vault.sortedPubkeysHex);
      return {
        match: { kind: "matched", vault, witnessScriptHex: info.witnessScriptHex },
        info,
        error: null,
      };
    } catch (e) {
      return {
        match: { kind: "unknown", witnessScriptHex: "" },
        info: null,
        error: e instanceof Error ? e.message : String(e),
      };
    }
  }

  const psbt = psbtCurrent ?? psbtIn;
  const analysis = useMemo(() => (psbt.trim() ? analyse(psbt.trim()) : null), [psbt, vaultByScriptHex]);

  // ── Vault auto-import ────────────────────────────────────────────────
  // When a pasted/relayed PSBT matches no local vault, try to reconstruct
  // the vault from the PSBT (bound to its address) and prove we hold a
  // signing key in it. If so, offer a one-tap import so the user never has
  // to re-enter the cosigner set by hand. See services/vault-import.ts.
  const [importFlow, setImportFlow] = useState<ImportFlow>({ kind: "idle" });
  const [importBusy, setImportBusy] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  // De-dupe the recovery attempt per distinct PSBT — the membership scan is
  // a worker round-trip we don't want to fire on every render.
  const importAttemptedRef = useRef<string | null>(null);

  useEffect(() => {
    // Only relevant when the PSBT parsed but matched no local vault.
    if (!analysis || analysis.match.kind !== "unknown" || analysis.error) {
      setImportFlow({ kind: "idle" });
      setImportError(null);
      return;
    }
    const psbtTrim = psbt.trim();
    if (importAttemptedRef.current === psbtTrim) return;
    importAttemptedRef.current = psbtTrim;

    let cancelled = false;
    (async () => {
      setImportError(null);
      setImportFlow({ kind: "checking" });
      let recovered: RecoveredVault;
      try {
        recovered = recoverVaultFromPsbt(psbtTrim);
      } catch (e) {
        if (cancelled) return;
        setImportFlow({
          kind: "not-vault",
          reason:
            e instanceof VaultRecoveryError ? e.message : e instanceof Error ? e.message : String(e),
        });
        return;
      }
      let slot: MySlot | null;
      try {
        slot = await findMySlotForVault(recovered.sortedPubkeysHex);
      } catch (e) {
        if (cancelled) return;
        setImportFlow({ kind: "not-vault", reason: e instanceof Error ? e.message : String(e) });
        return;
      }
      if (cancelled) return;
      if (!slot) {
        setImportFlow({ kind: "not-signer", address: recovered.address });
        return;
      }
      setImportFlow({ kind: "offer", recovered, slot });
    })();

    return () => {
      cancelled = true;
      // Release the per-PSBT latch when the run that owned it is torn down
      // (StrictMode mount→cleanup→mount, or a dep change mid-scan). Without
      // this, the cancelled run leaves importFlow stuck on "checking" and
      // the re-mount early-returns on the still-set ref — the offer prompt
      // would never render. Clearing here lets exactly one effective scan
      // run; the cancelled one is discarded.
      if (importAttemptedRef.current === psbtTrim) {
        importAttemptedRef.current = null;
      }
    };
  }, [analysis, psbt]);

  async function doImport(recovered: RecoveredVault, slot: MySlot, label: string) {
    setImportBusy(true);
    setImportError(null);
    try {
      await importRecoveredVault({ recovered, slot, label });
      // Reload vaults so the analysis memo now MATCHES this PSBT and the
      // normal sign UI takes over. Clear the de-dupe latch so the effect
      // re-evaluates against the refreshed vault set.
      setVaults(await listVaults());
      importAttemptedRef.current = null;
      setImportFlow({ kind: "idle" });
    } catch (e) {
      setImportError(e instanceof Error ? e.message : String(e));
    } finally {
      setImportBusy(false);
    }
  }

  async function doSign() {
    if (!analysis || analysis.match.kind !== "matched") return;
    setBusy(true);
    setError(null);
    try {
      const { psbtBase64 } = await signVaultPsbt({
        vault: analysis.match.vault,
        psbtBase64: psbt.trim(),
      });
      setPsbtCurrent(psbtBase64);
      // Re-signing invalidates any previous post attempt's latched
      // signedAt — the new PSBT bytes change the proof digest, so the
      // next /sig POST must be a fresh attempt rather than a retry.
      postSignedAtRef.current = null;
      setPostState({ kind: "idle" });
    } catch (e) {
      setError(vaultSignErrorMessage(e) ?? (e instanceof Error ? e.message : String(e)));
    } finally {
      setBusy(false);
    }
  }

  async function doPostToRelay() {
    if (!psbtCurrent) return;
    if (!proposalToken) return;
    if (!analysis || analysis.match.kind !== "matched") return;

    setBusy(true);
    setPostState({ kind: "posting" });
    setError(null);
    try {
      // Reuse a latched signedAt if the user is retrying after a flake.
      // Without this, every click mints a fresh signedAt → a fresh
      // proof → and the relay sees it as a CONFLICT (different signed_at
      // under the same (token, signer)) rather than an idempotent retry.
      const signedAt =
        postSignedAtRef.current ?? Math.floor(Date.now() / 1000);
      postSignedAtRef.current = signedAt;
      const proof = await signVaultSigProof({
        vault: analysis.match.vault,
        token: proposalToken,
        psbtBase64: psbtCurrent,
        signedAt,
      });
      const r = await postPartialSig({
        token: proposalToken,
        psbtBase64: psbtCurrent,
        signerPubkeyHex: proof.signerPubkeyHex,
        signedAt,
        hmacProofHex: proof.hmacProofHex,
      });
      setPostState({
        kind: "posted",
        sigsCollected: r.sigsCollected,
        threshold: r.threshold,
        thresholdMet: r.thresholdMet,
      });
      // Kick a status refresh so the polling view shows our sig immediately.
      try {
        const s = await fetchProposalStatus(proposalToken);
        setRelayStatus(s);
      } catch {
        // tolerate — polling will retry
      }
    } catch (e) {
      const msg =
        e instanceof PostPartialSigError
          ? (e.code === "conflict"
              ? "The relay already has a different sig from this cosigner for this proposal. Refusing to overwrite."
              : e.code === "unauthorized"
                ? "The relay rejected your sig (proof or pubkey not accepted). Did the proposal whitelist your cosigner key?"
                : e.code === "not_found"
                  ? "Proposal expired before your sig arrived."
                  : e.code === "too_large"
                    ? "Signed PSBT is larger than the relay's per-sig cap."
                    : e.message)
          : e instanceof Error ? e.message : String(e);
      setPostState({ kind: "error", message: msg });
    } finally {
      setBusy(false);
    }
  }

  async function doBroadcast() {
    if (!psbtCurrent) return;
    setBusy(true);
    setError(null);
    try {
      const { rawHex } = finalizeVaultPsbt(psbtCurrent);
      const vaultAddress = analysis?.match.kind === "matched" ? analysis.match.vault.pearlAddress : null;
      const txid = await broadcastVaultTx(rawHex, vaultAddress);
      setBroadcastTxid(txid);
    } catch (e) {
      setError(refusalMessage(e) ?? (e instanceof Error ? e.message : String(e)));
    } finally {
      setBusy(false);
    }
  }

  if (broadcastTxid) {
    return (
      <Page title="Broadcast">
        <div className="card">
          <h2 className="text-lg font-semibold tracking-tight">Broadcast.</h2>
          <p className="mt-2 text-sm leading-relaxed break-words">
            Txid: <span className="break-all font-mono min-w-0 tabular-nums">{broadcastTxid}</span>
          </p>
          <p className="mt-2 text-xs text-text-3 leading-relaxed break-words">
            Confirming on chain — this can take a few minutes.
          </p>
          <div className="mt-4 flex gap-2">
            <Link to="/vaults" className="btn-primary flex-1 text-center">
              Back to vaults
            </Link>
          </div>
        </div>
      </Page>
    );
  }

  return (
    <Page title="Sign multisig PSBT">
      <div className="card flex flex-col gap-5">
        <p className="text-sm leading-relaxed break-words">
          Paste a base64 PSBT from any cosigner. The wallet matches it to
          one of your local vaults by its witness script — if no match,
          the vault hasn't been imported on this device yet and signing
          isn't safe.
        </p>

        <label className="block">
          <span className="label">PSBT (base64)</span>
          <textarea
            className="input mono break-all min-w-0 tabular-nums"
            rows={8}
            value={psbtCurrent ?? psbtIn}
            onChange={(e) => {
              if (psbtCurrent) {
                // user is editing the signed-and-returned PSBT — drop our
                // session-current state so analysis runs on their input
                setPsbtCurrent(null);
              }
              setPsbtIn(e.target.value);
            }}
            placeholder="cHNidP8B..."
          />
        </label>

        {analysis && analysis.error && (
          <p className="text-sm text-danger leading-relaxed break-words">Couldn't parse PSBT: {analysis.error}</p>
        )}
        {analysis && analysis.match.kind === "unknown" && !analysis.error && (
          <>
            {importFlow.kind === "checking" && (
              <p className="text-sm text-text-2 leading-relaxed break-words">
                Checking whether this proposal is for a vault you can sign…
              </p>
            )}
            {importFlow.kind === "offer" && (
              <ImportVaultPrompt
                recovered={importFlow.recovered}
                slot={importFlow.slot}
                defaultLabel={defaultVaultLabel(importFlow.recovered.address)}
                busy={importBusy}
                error={importError}
                onImport={(label) => doImport(importFlow.recovered, importFlow.slot, label)}
              />
            )}
            {importFlow.kind === "not-signer" && (
              <div className="rounded-pb border border-warn-line bg-warn-bg p-3 text-sm text-warn leading-relaxed">
                <p className="break-words">
                  This proposal spends from a vault (
                  <span className="break-all font-mono text-xs min-w-0 tabular-nums leading-relaxed">
                    {importFlow.address}
                  </span>
                  ) that isn't on this device — and{" "}
                  <span className="font-medium">
                    no signing key on this wallet is in its cosigner set
                  </span>
                  . Refusing to import a vault you can't sign for.
                </p>
                <p className="mt-2 text-xs leading-relaxed break-words">
                  If you expected to be a signer, the key you enrolled may live
                  on a different wallet/seed.{" "}
                  <Link to="/vaults/new" className="underline underline-offset-4">
                    Create or join a vault
                  </Link>{" "}
                  manually instead.
                </p>
              </div>
            )}
            {importFlow.kind === "not-vault" && (
              <p className="text-sm text-warn leading-relaxed break-words">
                This PSBT doesn't match any vault on this device and couldn't
                be recognised as a Pearl vault spend ({importFlow.reason}).
                Import the vault first ({" "}
                <Link to="/vaults/new" className="underline underline-offset-4">
                  create or join
                </Link>{" "}
                ) — signing without a verified cosigner set is refused.
              </p>
            )}
            {/* "idle" is the momentary pre-scan state; render nothing so we
                don't flash a "no match" line one frame before the offer/
                refusal the effect is about to set. */}
          </>
        )}
        {analysis && analysis.match.kind === "matched" && analysis.info && (
          <>
            <SignSummary
              vault={analysis.match.vault}
              signerCount={analysis.info.signerCount}
              signersHex={analysis.info.signersHex}
              inputCount={analysis.info.inputCount}
              thresholdMet={analysis.info.signerCount >= analysis.match.vault.threshold}
            />
            <OutputsPreview
              outputs={analysis.info.outputs}
              vaultAddress={analysis.match.vault.pearlAddress}
              feeGrains={analysis.info.feeGrains}
              feeUnknown={analysis.info.feeUnknown}
              totalInputGrains={analysis.info.totalInputGrains}
            />
            {analysis.info.foreignSignersHex.length > 0 && (
              <p className="rounded-pb border-2 border-danger-line bg-danger-bg p-2 text-sm text-danger leading-relaxed break-words">
                ⚠ This PSBT contains {analysis.info.foreignSignersHex.length}{" "}
                signature(s) from pubkeys outside the vault. Signing is blocked.
              </p>
            )}
            {(() => {
              const reason = feeSuspiciousReason(analysis.info);
              if (!reason) return null;
              return (
                <p className="rounded-pb border-2 border-danger-line bg-danger-bg p-2 text-sm text-danger leading-relaxed break-words">
                  ⚠ {reason}
                </p>
              );
            })()}
          </>
        )}

        {error && <p className="text-sm text-danger leading-relaxed break-words">{error}</p>}

        <div className="flex flex-wrap gap-2">
          {analysis?.match.kind === "matched" && analysis.info && (
            <button
              className="btn-primary min-w-11"
              disabled={
                busy ||
                analysis.info.signersHex.includes(
                  analysis.match.vault.myPubkeyHex,
                ) ||
                analysis.info.foreignSignersHex.length > 0 ||
                feeSuspiciousReason(analysis.info) !== null
              }
              onClick={doSign}
              title={
                analysis.info.foreignSignersHex.length > 0
                  ? "Refusing — PSBT has signatures from pubkeys outside the vault"
                  : feeSuspiciousReason(analysis.info)
                    ? "Refusing — fee looks abnormal"
                    : "Add your cosigner signature"
              }
            >
              {busy ? "Signing…" : "Sign"}
            </button>
          )}
          {psbtCurrent &&
            analysis?.match.kind === "matched" &&
            analysis.info &&
            analysis.info.signerCount >= analysis.match.vault.threshold && (
              <button
                className="btn-primary min-w-11"
                disabled={
                  busy ||
                  analysis.info.foreignSignersHex.length > 0 ||
                  feeSuspiciousReason(analysis.info) !== null
                }
                onClick={doBroadcast}
              >
                Broadcast
              </button>
            )}
          {psbtCurrent && proposalToken && analysis?.match.kind === "matched" && (
            <button
              className="btn-primary min-w-11"
              disabled={
                busy ||
                postState.kind === "posting" ||
                (postState.kind === "posted" && postState.thresholdMet)
              }
              onClick={doPostToRelay}
              title="Send your partial sig back to the relay so other cosigners and the originator can see it."
            >
              {postState.kind === "posting" ? "Posting…" : "Post sig to relay"}
            </button>
          )}
          {psbtCurrent && (
            <button
              className="btn-secondary min-w-11"
              onClick={() => {
                void navigator.clipboard?.writeText(psbtCurrent);
              }}
            >
              Copy signed PSBT
            </button>
          )}
        </div>

        {postState.kind === "error" && (
          <p className="rounded-pb border border-danger-line bg-danger-bg p-2 text-sm text-danger leading-relaxed break-words">
            Post failed: {postState.message}
          </p>
        )}
        {postState.kind === "posted" && (
          <p className="rounded-pb border border-accent bg-accent-soft p-2 text-sm text-accent leading-relaxed break-words">
            Posted. Relay now has {postState.sigsCollected} of {postState.threshold}{" "}
            sig{postState.threshold === 1 ? "" : "s"}.
            {postState.thresholdMet && " Threshold met — the relay can assemble + broadcast."}
          </p>
        )}

        {proposalToken && (
          <RelayStatusPanel status={relayStatus} statusError={statusError} />
        )}

        {psbtCurrent &&
          !proposalToken &&
          analysis?.match.kind === "matched" &&
          analysis.info &&
          analysis.info.signerCount < analysis.match.vault.threshold && (
            <p className="text-xs text-text-3 leading-relaxed break-words">
              Send the signed PSBT back to the originator (or to the next
              cosigner) so the threshold can be reached.
            </p>
          )}
      </div>
    </Page>
  );
}

// RelayStatusPanel — small read-only view that polls /status every 5s and
// surfaces who's signed, who hasn't, and whether the threshold is met.
// Rendered only when the PSBT arrived via a relay-delivered proposal
// (i.e. we have a token to poll). Pure stateless presentation — the
// polling lives in SignMultisigPsbt's useEffect so we don't double-poll.
function RelayStatusPanel(props: {
  status: ProposalStatus | null;
  statusError: string | null;
}) {
  const { status, statusError } = props;
  if (!status && !statusError) {
    return (
      <div className="rounded-pb border border-line bg-bg p-3 text-xs text-text-2 leading-relaxed">
        Checking relay status…
      </div>
    );
  }
  if (!status && statusError) {
    return (
      <div className="rounded-pb border border-warn-line bg-warn-bg p-3 text-xs text-warn leading-relaxed">
        Relay status unavailable: {statusError}
      </div>
    );
  }
  if (!status) return null;
  const signed = status.signers.filter((s) => s.signedAt !== null).length;
  return (
    <div className="rounded-pb border border-accent bg-accent-soft p-3 text-sm leading-relaxed">
      <div className="flex items-baseline justify-between">
        <div className="text-xs font-semibold uppercase text-text-3 leading-relaxed">
          Relay status
        </div>
        <div className="text-xs text-text-3 leading-relaxed">
          {signed} / {status.threshold} signed
        </div>
      </div>
      <ul className="mt-2 space-y-1 text-xs leading-relaxed">
        {status.signers.map((s) => (
          <li key={s.pubkey} className="flex items-baseline justify-between gap-2">
            <span className="break-all font-mono text-text-2 min-w-0 tabular-nums">
              {s.pubkey.slice(0, 12)}…{s.pubkey.slice(-8)}
            </span>
            <span className="shrink-0 text-text-3">
              {s.signedAt === null
                ? "waiting"
                : new Date(s.signedAt * 1000).toLocaleTimeString()}
            </span>
          </li>
        ))}
      </ul>
      <p className="mt-2 text-xs leading-relaxed break-words">
        {status.thresholdMet ? (
          <span className="text-accent">
            Threshold met — the originating relay will assemble the witness
            and broadcast.
          </span>
        ) : (
          <span className="text-text-2">
            Waiting for the remaining cosigner
            {status.threshold - signed === 1 ? "" : "s"} to post.
          </span>
        )}
      </p>
    </div>
  );
}

// OutputsPreview — the user is signing a PSBT they did NOT compose. The
// witness script proves it spends FROM their vault, but the OUTPUTS are
// the originator's choice. Render destination address(es) and amount(s)
// prominently before the Sign button so the user can refuse a malicious
// or wrong-address spend (audit pass 2 Med #1, applied to this page).
function OutputsPreview(props: {
  outputs: import("../../services/multisig").PsbtOutputInfo[];
  vaultAddress: string;
  feeGrains: bigint;
  feeUnknown: boolean;
  totalInputGrains: bigint;
}) {
  const { outputs, vaultAddress, feeGrains, feeUnknown, totalInputGrains } = props;
  if (outputs.length === 0) {
    return (
      <p className="rounded-pb border border-warn-line bg-warn-bg p-2 text-sm text-warn leading-relaxed break-words">
        PSBT has no outputs — refuse to sign.
      </p>
    );
  }
  return (
    <div className="rounded-pb border border-line-strong bg-surface-2 p-4 text-sm leading-relaxed sm:p-5">
      <p className="mb-2 text-[11px] font-semibold uppercase tracking-[.14em] text-accent">Transaction outputs</p>
      <h2 className="text-xl font-semibold tracking-tight">Review before you sign</h2>
      <ul className="mt-4 divide-y divide-line [&>li]:py-3">
        {outputs.map((o, i) => {
          const isChange = o.address === vaultAddress;
          return (
            <li key={i} className="flex flex-col gap-1">
              <div className="flex items-baseline justify-between gap-2">
                <span className="text-xs text-text-3 leading-relaxed">
                  #{i}
                  {isChange && (
                    <span className="ml-1 rounded-pb bg-surface-2 px-1 text-[10px] uppercase">
                      change
                    </span>
                  )}
                </span>
                <span className="min-w-0 break-all text-right font-mono font-medium tabular-nums">
                  {formatGrains(o.amountGrains)} {tk.native}
                </span>
              </div>
              <div className="break-all font-mono text-xs text-text-2 min-w-0 tabular-nums leading-relaxed">
                {o.address ?? `<non-Pearl script: ${o.scriptHex.slice(0, 24)}…>`}
              </div>
            </li>
          );
        })}
      </ul>
      <div className="mt-3 flex flex-col gap-1 border-t border-line pt-2 text-xs leading-relaxed">
        <div className="flex flex-col gap-1 sm:flex-row sm:justify-between sm:gap-4">
          <span className="text-text-3">Total inputs</span>
          <span className="min-w-0 break-all font-mono font-medium tabular-nums sm:text-right">
            {feeUnknown ? "—" : `${formatGrains(totalInputGrains)} ${tk.native}`}
          </span>
        </div>
        <div className="flex flex-col gap-1 sm:flex-row sm:justify-between sm:gap-4">
          <span className="text-text-3">Fee (paid to miner)</span>
          <span className="min-w-0 break-all font-mono font-medium tabular-nums sm:text-right">
            {feeUnknown ? "unknown — refuse" : `${formatGrains(feeGrains)} ${tk.native}`}
          </span>
        </div>
      </div>
      <p className="mt-2 text-xs text-text-3 leading-relaxed break-words">
        Confirm each destination AND the fee are correct before signing. Once
        signed, you cannot un-sign.
      </p>
    </div>
  );
}

function SignSummary(props: {
  vault: VaultRecord;
  signerCount: number;
  signersHex: string[];
  inputCount: number;
  thresholdMet: boolean;
}) {
  const { vault, signerCount, signersHex, inputCount, thresholdMet } = props;
  const meSigned = signersHex.includes(vault.myPubkeyHex);
  return (
    <div className="rounded-pb border border-accent bg-accent-soft p-3 text-sm leading-relaxed">
      <div className="font-medium">Matched: {vault.label}</div>
      <div className="text-xs text-text-3 leading-relaxed">
        {vault.threshold} of {vault.total} · {inputCount} input
        {inputCount === 1 ? "" : "s"}
      </div>
      <div className="mt-2 text-xs leading-relaxed">
        Signatures: <span className="font-medium">{signerCount}</span> /{" "}
        {vault.threshold}
        {thresholdMet && (
          <span className="ml-2 rounded-pb bg-accent-soft px-2 py-0.5 text-[10px] uppercase text-accent">
            threshold met
          </span>
        )}
      </div>
      {meSigned && (
        <p className="mt-1 text-xs text-accent leading-relaxed break-words">
          Your signature is already on this PSBT.
        </p>
      )}
    </div>
  );
}
