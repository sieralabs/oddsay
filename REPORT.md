# Job 1 Report — Repo + CI + Deploy

Branch: `job1/repo-ci-deploy`. Scope: repo root scripts/config, `.github/workflows/`, and the droplet-side deploy for https://oddsay.sieralabs.com.

## What was built

**1. CI workflow (`.github/workflows/ci.yml`) — written, validated, NOT pushed with this PR.**
Exactly 5 jobs (`typecheck`, `lint`, `build`, `test`, `format`), triggered on every PR against `main` and every push to `main`. Each job: `actions/checkout@v4`, `actions/setup-node@v4` (node-version 22, `cache: npm`), `npm ci` at the root, then the root script. YAML validated with Python `yaml.safe_load` plus assertion of the 5 job names and required steps (`actionlint` is not installed on the droplet).
Because both GitHub PATs on this machine are `repo` scope only, GitHub rejects any PAT push that creates/updates files under `.github/workflows/`. The file is therefore saved on the droplet at `/root/solana-nonstop/ci-workflow.yml` (and exists untracked in the worktree at `.github/workflows/ci.yml`). **Action for the coordinator: add this file to `main` via the repo owner's browser session** (GitHub web UI → create file `.github/workflows/ci.yml` → paste → commit to `main`). Until it lands, PRs will show no CI checks and cannot satisfy the required status checks.

**2. Real root scripts.**

- `typecheck` — `tsc --noEmit -p tsconfig.json` (contract, unchanged) plus `node scripts/workspace-run.mjs typecheck` so each workspace's own `typecheck` script also runs in CI (no-op until a workspace defines one).
- `lint` / `build` / `test` — `node scripts/workspace-run.mjs <name>`: a root script (`scripts/workspace-run.mjs`, Node builtins only) that discovers every `apps/*` and `packages/*` workspace whose `package.json` defines the script and runs it via `npm run <script> -w <path>`. It exits 0 with a clear message when no workspace defines the script (the bare skeleton case — documented placeholder behavior, not a hidden failure) and propagates any workspace failure exit code (verified with a simulated workspace: runs defined scripts, skips undefined, propagates `exit 1`).
- `format` — `prettier --check .` with `.prettierrc` (semi, double quotes, width 100) and `.prettierignore` (lockfile, dist, .next, out, coverage).
- `package-lock.json` committed so `npm ci` works in CI. `src/index.ts` is a placeholder input so `tsc` never fails with TS18003 on the bare skeleton; keep it until the root tsconfig gains another input (or its "include" is widened to workspace sources) — removing it while "include" is ["src"] breaks typecheck with TS18003.
- Root `tsconfig.json` now has `"include": ["src"]` — it previously included `**/*`, which would have compiled other jobs' app sources (e.g. JSX) under root settings and broken main. Workspaces are expected to carry their own `typecheck` script; the root `typecheck` command from the shared contract is unchanged and still runs first.

**3. Branch protection — ON (no coordinator action needed).**
`PUT /repos/sieralabs/oddsay/branches/main/protection` returned HTTP 200. Settings live on `main`: PRs required (required_approving_review_count 0), required status checks `typecheck, lint, build, test, format`, `strict: true` (branches up to date), `enforce_admins: false`. Verified in the API response body.

**4. Deploy — https://oddsay.sieralabs.com is live (placeholder).**

- Traefik route `/data/coolify/proxy/dynamic/oddsay.yaml`, same pattern as `rust.yaml`/`monitor.yaml`/`agenthub.yaml`: Host rule on both entrypoints, HTTP→HTTPS redirect, gzip, letsencrypt TLS, upstream `http://172.18.0.1:3104`.
- Host service `oddsay-web.service` (systemd, enabled, active): `python3 -m http.server 3104 --bind 0.0.0.0` serving `/root/solana-nonstop/deploy/oddsay-placeholder/`. Placeholder page (English) states ODDSAY is coming, describes the product, links https://github.com/sieralabs/oddsay and a "demo — coming soon" link to be repointed when the trade UI lands. Devnet/$0 labelling is on the page.
- Firewall: `ufw allow from 172.18.0.0/16 to any port 3104/tcp` (same pattern as the other Traefik-reachable host services; the port is deliberately not world-open).
- Verified from the droplet with a browser User-Agent: **HTTP 200** over HTTPS in ~0.10 s, page content confirmed, plain HTTP returns 301 to HTTPS.
- **Deviation from the brief: the service runs on port 3104, not 3103.** Port 3103 was already bound by `agenthub` (`hub.sieralabs.com`, live service); 3100–3103 are all in use. I did not disturb the running service.

## E2E acceptance

| Requirement                                            | Result                                                 |
| ------------------------------------------------------ | ------------------------------------------------------ |
| `ci.yml` valid YAML, 5 checks correctly defined        | PASS — Python yaml parse + assertions on all 5 jobs    |
| https://oddsay.sieralabs.com HTTP 200 with placeholder | PASS — curl (browser UA) returns 200, content verified |
| Branch protection ON or exact error recorded           | PASS — ON via API, HTTP 200                            |
| `npm ci` + `npm run typecheck` pass at root            | PASS — `npm ci` (801 ms), all five scripts exit 0      |

## Notes for the coordinator and other jobs

- **ci.yml must be committed to main by a human with browser access** (see above). Everything else in this PR is pushable by PAT and is included.
- Other jobs: add `lint`, `build`, `test` (and ideally `typecheck`) scripts to your workspace `package.json` — the root CI picks them up automatically; a missing script is skipped, a failing script fails CI. Run `npx prettier --write .` before opening your PR or the `format` check will fail.
- Merging into `main` requires the 5 status checks, so no PR can merge until ci.yml is on main. Coordinator should add ci.yml to main first, then merge PRs in order.
- **Handover to job2/job4 (trade-ui/landing):** when the real app is ready, point its server at a free host port (3104 is taken by the placeholder; pick e.g. 3105), add a matching `ufw allow from 172.18.0.0/16`, then edit only the `url:` line in `/data/coolify/proxy/dynamic/oddsay.yaml` and `systemctl stop oddsay-web.service` (or repoint `ExecStart`). Traefik hot-reloads the dynamic file; verify with curl using a browser User-Agent (Cloudflare blocks the Python default UA).

## Verdict

All four E2E acceptance criteria pass. CI scripts, branch protection and the live placeholder are done; the single remaining item is the known PAT workflow-scope limitation: ci.yml waits at `/root/solana-nonstop/ci-workflow.yml` for the coordinator to commit it to main via the browser.

## Risks

The `format` check runs on the whole repo, so any job that pushes unformatted files will fail CI — mitigated by the note above. The placeholder is a single-threaded `python3 -m http.server`; fine for a static page, to be replaced at handover. Required status checks are name-based contexts; if a job renames a workspace script the root runner handles it, but renaming the root scripts themselves would break protection settings.
