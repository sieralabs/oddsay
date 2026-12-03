import { existsSync, readFileSync } from "node:fs";
import { FundingRequiredError, runRound } from "./round/engine";
import { verifyRound } from "./verify";
import { runDaemon, DAEMON_DEFAULTS } from "./daemon";
import { round2, round6 } from "./util";

function usage() {
  console.log(`oddsay agent lane

  npm run lane -- run [--resume <market>]   create + run one 900s round, or resume one
  npm run lane -- report                    running Brier / PnL across recorded rounds
  npm run lane -- verify <dir>              re-hash a round directory (receipt, commitments, ledger, Brier)

Wallets live in .keys/ (gitignored). The creator wallet needs devSOL from
https://faucet.solana.com; the pm-AMM faucet supplies mUSDC only.`);
}

async function main() {
  const [cmd, ...args] = process.argv.slice(2);
  if (cmd === "run") {
    let resume: string | undefined;
    if (args.length > 0) {
      if (args[0] !== "--resume") {
        console.error("run accepts only --resume <market>");
        process.exitCode = 2;
        return usage();
      }
      if (!args[1] || args[1].startsWith("--")) {
        console.error("--resume requires a market address");
        process.exitCode = 2;
        return usage();
      }
      resume = args[1];
    }
    try {
      const { state, receiptPath } = await runRound({ resume });
      const s = state.scores!;
      console.log("");
      console.log(`round ${state.market} (${s.outcome})`);
      for (const a of s.agents) {
        console.log(
          `  ${a.agent}: p(UP)=${a.pUp} brier=${a.brier} pnl=${a.pnl} mUSDC filled=${a.filled}`,
        );
      }
      console.log(`  pool baseline brier=${s.pool.brier}, constant=${s.constant.brier}`);
      console.log(`  receipt ${receiptPath}`);
    } catch (err) {
      if (err instanceof FundingRequiredError) {
        console.error(`\nFUNDING REQUIRED: ${err.reason}\n`);
        process.exit(2);
      }
      throw err;
    }
    return;
  }
  if (cmd === "daemon") {
    const env = process.env;
    await runDaemon({
      roundsFile: env.ODDSAY_ROUNDS_FILE ?? "/var/lib/oddsay/round-engine/rounds.json",
      keysDir: env.ODDSAY_AGENT_LANE_KEYS_DIR ?? ".keys",
      stateDir: env.ODDSAY_AGENT_LANE_STATE_DIR ?? "state-daemon",
      receiptsDir: env.ODDSAY_AGENT_LANE_RECEIPTS_DIR ?? "receipts",
      sizeUsdc: Number(env.ODDSAY_AGENT_LANE_SIZE_USDC ?? DAEMON_DEFAULTS.sizeUsdc),
      edgeFloor: Number(env.ODDSAY_AGENT_LANE_EDGE_FLOOR ?? DAEMON_DEFAULTS.edgeFloor),
      maxPricePaid: Number(env.ODDSAY_AGENT_LANE_MAX_PRICE ?? DAEMON_DEFAULTS.maxPricePaid),
      pollSecs: Number(env.ODDSAY_AGENT_LANE_POLL_SECS ?? DAEMON_DEFAULTS.pollSecs),
    });
    return;
  }
  if (cmd === "report") {
    const file = "receipts/scoreboard.json";
    if (!existsSync(file)) {
      console.log("no rounds recorded yet — run `npm run lane -- run` first");
      return;
    }
    const board = JSON.parse(readFileSync(file, "utf8")) as {
      rounds: {
        market: string;
        outcome: string;
        A: { pUp: number | null; brier: number | null; pnl: number; filled: boolean };
        B: { pUp: number | null; brier: number | null; pnl: number; filled: boolean };
        pool: { brier: number };
        constant: { brier: number };
      }[];
    };
    const rounds = board.rounds;
    console.log(`rounds: ${rounds.length}`);
    console.log(
      "market        outcome  A p     A brier  A pnl    B p     B brier  B pnl    pool   const",
    );
    for (const r of rounds) {
      console.log(
        `${r.market.slice(0, 8)}…  ${r.outcome.padEnd(7)}  ${String(r.A.pUp).padEnd(7)} ${String(r.A.brier).padEnd(8)} ${String(r.A.pnl).padEnd(8)} ` +
          `${String(r.B.pUp).padEnd(7)} ${String(r.B.brier).padEnd(8)} ${String(r.B.pnl).padEnd(8)} ${String(r.pool.brier).padEnd(6)} ${r.constant.brier}`,
      );
    }
    const mean = (xs: number[]) =>
      xs.length ? round6(xs.reduce((a, b) => a + b, 0) / xs.length) : null;
    const brierA = rounds.map((r) => r.A.brier).filter((x): x is number => x !== null);
    const brierB = rounds.map((r) => r.B.brier).filter((x): x is number => x !== null);
    const pnlA = rounds.map((r) => r.A.pnl);
    const pnlB = rounds.map((r) => r.B.pnl);
    console.log("");
    console.log(
      `mean Brier A=${mean(brierA)} (n=${brierA.length})  B=${mean(brierB)} (n=${brierB.length})`,
    );
    console.log(`mean Brier pool=${mean(rounds.map((r) => r.pool.brier))}  constant=0.25`);
    console.log(
      `total PnL A=${round6(pnlA.reduce((a, b) => a + b, 0))}  B=${round6(pnlB.reduce((a, b) => a + b, 0))} mUSDC`,
    );
    console.log(
      `coverage A=${round2((brierA.length / rounds.length) * 100)}%  B=${round2((brierB.length / rounds.length) * 100)}%  ` +
        `fills A=${rounds.filter((r) => r.A.filled).length}  B=${rounds.filter((r) => r.B.filled).length}`,
    );
    return;
  }
  if (cmd === "verify") {
    if (!args[0]) return usage();
    const checks = verifyRound(args[0]);
    for (const c of checks) console.log(`${c.ok ? "OK  " : "FAIL"} ${c.name} — ${c.detail}`);
    process.exit(checks.every((c) => c.ok) ? 0 : 1);
  }
  usage();
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
