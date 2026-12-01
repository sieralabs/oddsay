import { existsSync, readFileSync } from "node:fs";
import { basename, isAbsolute } from "node:path";
import { canonicalJson, readCanonicalHash, sha256Hex } from "./canonical";
import type { Receipt } from "./ledger";

export interface Check {
  name: string;
  ok: boolean;
  detail: string;
}

/**
 * Receipts cite their inputs package-relative (`receipts/<market>/...`), which
 * breaks when the verifier runs from another directory. Prefer the cited path
 * and fall back to the file sitting next to the receipt.
 */
function resolveRef(cited: string, dir: string): string | null {
  if (isAbsolute(cited)) return existsSync(cited) ? cited : null;
  if (existsSync(cited)) return cited;
  const local = `${dir}/${basename(cited)}`;
  return existsSync(local) ? local : null;
}

/**
 * Re-verify a round from its files alone:
 *  - receipt bytes match receipt.sha256
 *  - commitments / decisions files still hash to the values the receipt cites
 *  - ledger detail hashes and the prev-hash chain hold
 *  - Brier scores recompute from pUp and the resolved outcome
 */
export function verifyRound(dir: string): Check[] {
  const checks: Check[] = [];
  const receiptFile = `${dir}/receipt.json`;
  if (!existsSync(receiptFile))
    return [{ name: "receipt", ok: false, detail: `${receiptFile} missing` }];

  const bytes = readFileSync(receiptFile);
  const receipt = JSON.parse(bytes.toString("utf8")) as Record<string, unknown>;
  const shaFile = `${dir}/receipt.sha256`;
  const expected = existsSync(shaFile) ? readFileSync(shaFile, "utf8").trim() : "";
  checks.push({
    name: "receipt sha256",
    ok: sha256Hex(bytes) === expected,
    detail: sha256Hex(bytes).slice(0, 16),
  });

  const commits = receipt.commits as {
    commitments: { file: string; sha256: string };
    decisions: { file: string; sha256: string } | null;
  };
  const cfile = commits?.commitments?.file ? resolveRef(commits.commitments.file, dir) : null;
  if (cfile) {
    checks.push({
      name: "commitments unchanged since precommit",
      ok: readCanonicalHash(cfile) === commits.commitments.sha256,
      detail: commits.commitments.sha256.slice(0, 16),
    });
  } else {
    checks.push({
      name: "commitments file",
      ok: false,
      detail: `${commits?.commitments?.file} missing`,
    });
  }
  if (commits?.decisions) {
    const dfile = resolveRef(commits.decisions.file, dir);
    checks.push({
      name: "decisions unchanged",
      ok: dfile !== null && readCanonicalHash(dfile) === commits.decisions.sha256,
      detail: commits.decisions.sha256.slice(0, 16),
    });
  }

  const ledgerFile = `${dir}/ledger.json`;
  if (existsSync(ledgerFile)) {
    const entries = JSON.parse(readFileSync(ledgerFile, "utf8")) as Receipt[];
    let ok = true;
    let prev: string | null = null;
    for (const [i, e] of entries.entries()) {
      const { detailHash, prevReceiptHash, seq, ...rest } = e;
      if (seq !== i) ok = false;
      if (sha256Hex(canonicalJson(rest.detail)) !== detailHash) ok = false;
      if ((prevReceiptHash ?? null) !== prev) ok = false;
      prev = sha256Hex(canonicalJson(e));
    }
    checks.push({ name: "ledger chain", ok, detail: `${entries.length} receipts` });
  }

  const scores = receipt.scores as {
    outcome: string;
    agents: { agent: string; pUp: number | null; brier: number | null }[];
  } | null;
  if (scores) {
    const y = scores.outcome === "UP" ? 1 : 0;
    const ok = scores.agents.every((a) =>
      a.pUp === null ? a.brier === null : Math.abs((a.pUp - y) ** 2 - (a.brier ?? -1)) < 1e-9,
    );
    checks.push({
      name: "brier recomputes",
      ok,
      detail: scores.agents.map((a) => `${a.agent}=${a.brier}`).join(" "),
    });
  }
  return checks;
}
