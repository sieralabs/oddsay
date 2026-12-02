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
  const missingDecisionCheck = commits?.decisions ? null : checks[checks.length - 1];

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
    const shapeOk =
      parseOk &&
      Array.isArray(entries) &&
      entries.length > 0 &&
      entries.every(
        (e) =>
          e &&
          typeof e === "object" &&
          typeof e.seq === "number" &&
          typeof e.detailHash === "string" &&
          e.detail !== null &&
          typeof e.detail === "object",
      );
    if (!shapeOk) {
      checks.push(fail("ledger chain", "missing, empty, malformed, or unreadable ledger"));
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

      if (missingDecisionCheck) {
        const execution = receipt.execution as
          { B?: { decision?: unknown; fill?: unknown } } | undefined;
        const expiredNoop = entries.some(
          (e) =>
            e.action === "noop-expired" &&
            e.agent === "B" &&
            e.market === (receipt.round as { market?: string })?.market,
        );
        if (expiredNoop && !execution?.B?.decision && !execution?.B?.fill) {
          missingDecisionCheck.ok = true;
          missingDecisionCheck.detail = "expired-before-decision path proved by ledger";
        }
      }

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
  let committed: { forecasts?: { agent: string; pUp: number }[] } | null = null;
  try {
    committed = cfile
      ? (JSON.parse(readFileSync(cfile, "utf8")) as {
          forecasts?: { agent: string; pUp: number }[];
        })
      : null;
  } catch {
    committed = null;
  }
  const settlementOutcome = (receipt.settlement as { outcome?: string } | null | undefined)
    ?.outcome;
  const forecastsValid =
    Array.isArray(committed?.forecasts) &&
    committed.forecasts.every(
      (f) => f && typeof f === "object" && typeof f.agent === "string" && typeof f.pUp === "number",
    );
  if (!scores || !Array.isArray(scores.agents) || scores.agents.length === 0 || !forecastsValid) {
    checks.push(
      fail(
        "brier recomputes",
        "required score block, agent list, or valid committed forecasts missing",
      ),
    );
  } else {
    const y = settlementOutcome === "UP" ? 1 : 0;
    const outcomeOk = scores.outcome === settlementOutcome;
    const ok =
      outcomeOk &&
      (["A", "B"] as const).every((id) => {
        const committedForecast = committed!.forecasts!.find((f) => f.agent === id);
        const scored = scores.agents.filter((a) => a.agent === id);
        return (
          scored.length === 1 &&
          typeof committedForecast?.pUp === "number" &&
          scored[0].pUp === committedForecast.pUp &&
          Math.abs((committedForecast.pUp - y) ** 2 - (scored[0].brier ?? -1)) < 1e-9
        );
      });
    checks.push({
      name: "brier recomputes",
      ok,
      detail: scores.agents.map((a) => `${a.agent}=${a.brier}`).join(" "),
    });
  }
  return checks;
}
