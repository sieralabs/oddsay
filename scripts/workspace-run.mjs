// Runs `npm run <script>` inside every workspace (apps/*, packages/*) whose
// package.json defines it. Exits 0 when no workspace defines the script yet,
// so the root lint/build/test scripts stay green on the bare skeleton.
// Exit codes: 2 on usage error, 1 if any workspace script fails, otherwise 0.
import { readdirSync, existsSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";

const script = process.argv[2];
if (!script) {
  console.error("usage: node scripts/workspace-run.mjs <script-name>");
  process.exit(2);
}

const groups = ["apps", "packages"];
const targets = [];
for (const group of groups) {
  if (!existsSync(group)) continue;
  for (const entry of readdirSync(group, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const pkgPath = `${group}/${entry.name}/package.json`;
    if (!existsSync(pkgPath)) continue;
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
    if (pkg.scripts && pkg.scripts[script]) targets.push(`${group}/${entry.name}`);
  }
}

if (targets.length === 0) {
  console.log(`[${script}] no workspace defines "${script}" yet - nothing to do`);
  process.exit(0);
}

for (const target of targets) {
  console.log(`[${script}] ${target}`);
  const result = spawnSync("npm", ["run", script, "-w", target], { stdio: "inherit" });
  if (result.status !== 0) process.exit(result.status ?? 1);
}
