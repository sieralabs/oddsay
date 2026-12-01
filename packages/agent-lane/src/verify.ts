import { existsSync, readFileSync } from "node:fs";
import { canonicalJson, readCanonicalHash, sha256Hex } from "./canonical";
import type { Receipt } from "./ledger";

export interface Check {
  name: string;
  ok: boolean;
  detail: string;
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
  const cfile = commits?.commitments?.file;
  if (cfile && existsSync(cfile)) {
    checks.push({
      name: "commitments unchanged since precommit",
      ok: readCanonicalHash(cfile) === commits.commitments.sha256,
      detail: commits.commitments.sha256.slice(0, 16),
    });
  } else {
    checks.push({ name: "commitments file", ok: false, detail: `${cfile} missing` });
  }
  if (commits?.decisions) {
    checks.push({
      name: "decisions unchanged",
      ok:
        existsSync(commits.decisions.file) &&
        readCanonicalHash(commits.decisions.file) === commits.decisions.sha256,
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
