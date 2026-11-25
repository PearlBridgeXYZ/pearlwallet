// Generation row of the scanCheckpoints table (services/scan-checkpoint).
// "Clear saved scan progress" writes a new random token in the same IndexedDB
// transaction as its clear. A checkpoint is saved only while the token AND
// the stored wallet (keystore primary address) are still what its scan
// read at the start, checked inside the write's own transaction. A wipe
// deletes the keystore row and a replace changes it, so a scan that began
// before any clear can never put its data back afterwards, in any tab.

export const SCAN_GEN_KEY = "meta|generation";

export interface ScanGenRecord {
  key: typeof SCAN_GEN_KEY;
  v: 0;
  token: string;
  /** Wallet (keystore primary address) the rows belong to. A scan under a
   *  different stored wallet clears the table first — this also covers a
   *  wipe by an already-open older build whose transaction can't see the
   *  table (rollout of the v5 schema). */
  owner?: string;
}

export function newScanGenToken(): string {
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}

export function scanGenRecord(owner?: string): ScanGenRecord {
  return owner ? { key: SCAN_GEN_KEY, v: 0, token: newScanGenToken(), owner } : { key: SCAN_GEN_KEY, v: 0, token: newScanGenToken() };
}
