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
 * Receipts cite their inputs package-relative (`receipts/<market>/...`). A copied
 * round must verify against the evidence beside that receipt first; the cited
 * path is only a fallback for receipts verified in their original checkout.
 */
function resolveRef(cited: string, dir: string): string | null {
  if (isAbsolute(cited)) return existsSync(cited) ? cited : null;
  const local = `${dir}/${basename(cited)}`;
  if (existsSync(local)) return local;
  return existsSync(cited) ? cited : null;
}

function fail(name: string, detail: string): Check {
  return { name, ok: false, detail };
}

/**
 * Re-verify a round from its files alone:
 *  - receipt bytes match receipt.sha256
 *  - commitments / decisions files still hash to the values the receipt cites
 *  - the receipt binds the complete ledger digest
 *  - ledger detail hashes and the prev-hash chain hold
 *  - Brier scores recompute from pUp and the resolved outcome
 */
export function verifyRound(dir: string): Check[] {
  const checks: Check[] = [];
  const receiptFile = `${dir}/receipt.json`;
  if (!existsSync(receiptFile)) return [fail("receipt", `${receiptFile} missing`)];

  const bytes = readFileSync(receiptFile);
  const receipt = JSON.parse(bytes.toString("utf8")) as Record<string, unknown>;
  const shaFile = `${dir}/receipt.sha256`;
  const expected = existsSync(shaFile) ? readFileSync(shaFile, "utf8").trim() : "";
  checks.push({
    name: "receipt sha256",
    ok: expected.length === 64 && sha256Hex(bytes) === expected,
    detail: sha256Hex(bytes).slice(0, 16),
  });

  const commits = receipt.commits as {
    commitments?: { file: string; sha256: string };
    decisions?: { file: string; sha256: string } | null;
  };
  const cfile = commits?.commitments?.file ? resolveRef(commits.commitments.file, dir) : null;
  if (cfile) {
    checks.push({
      name: "commitments unchanged since precommit",
      ok: readCanonicalHash(cfile) === commits.commitments!.sha256,
      detail: commits.commitments!.sha256.slice(0, 16),
    });
  } else {
    checks.push(fail("commitments file", `${commits?.commitments?.file ?? "cited file"} missing`));
  }
  if (commits?.decisions) {
    const dfile = resolveRef(commits.decisions.file, dir);
    checks.push({
      name: "decisions unchanged",
      ok: dfile !== null && readCanonicalHash(dfile) === commits.decisions.sha256,
      detail: commits.decisions.sha256.slice(0, 16),
    });
  } else {
    checks.push(fail("decisions file", "receipt does not cite a decisions file"));
  }

  const ledgerFile = `${dir}/ledger.json`;
  if (!existsSync(ledgerFile)) {
    checks.push(fail("ledger chain", `${ledgerFile} missing`));
  } else {
    let entries: Receipt[] = [];
    let parseOk = true;
    try {
      entries = JSON.parse(readFileSync(ledgerFile, "utf8")) as Receipt[];
    } catch {
      parseOk = false;
    }
    if (!parseOk || !Array.isArray(entries) || entries.length === 0) {
      checks.push(fail("ledger chain", "missing, empty, or unreadable ledger"));
    } else {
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

      const ledgerDigest = sha256Hex(canonicalJson(entries));
      const cited = (
        receipt.evidence as { ledger?: { sha256?: string; entries?: number } } | undefined
      )?.ledger;
      checks.push({
        name: "ledger digest bound in receipt",
        ok: cited?.sha256 === ledgerDigest && cited?.entries === entries.length,
        detail: cited?.sha256 ? ledgerDigest.slice(0, 16) : "receipt has no ledger digest",
      });
    }
  }

  const scores = receipt.scores as
    | {
        outcome: string;
        agents: { agent: string; pUp: number | null; brier: number | null }[];
      }
    | null
    | undefined;
  if (!scores || !Array.isArray(scores.agents) || scores.agents.length === 0) {
    checks.push(fail("brier recomputes", "required score block or agent list missing"));
  } else {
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
