// Copies src/ to dist/ as a zero-dependency static build.
import { cpSync, existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";

const root = fileURLToPath(new URL(".", import.meta.url));
const src = join(root, "src");
const dist = join(root, "dist");

const started = performance.now();

if (!existsSync(src)) {
  console.error("build: src/ not found");
  process.exit(1);
}

rmSync(dist, { recursive: true, force: true });
cpSync(src, dist, { recursive: true });

let files = 0;
let bytes = 0;
function walk(dir) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      walk(full);
    } else {
      files += 1;
      bytes += statSync(full).size;
    }
  }
}
walk(dist);

const elapsed = (performance.now() - started).toFixed(0);
console.log(`build: ${files} file(s), ${(bytes / 1024).toFixed(1)} KiB -> dist/ in ${elapsed} ms`);
