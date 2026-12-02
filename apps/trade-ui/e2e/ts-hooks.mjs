/**
 * Resolve hook: retries a failed relative specifier with a .ts/.tsx extension
 * (the app's source uses bundler-style extensionless imports).
 */
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

export async function resolve(specifier, context, next) {
  try {
    return await next(specifier, context);
  } catch (err) {
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !specifier.endsWith(".ts") &&
      !specifier.endsWith(".tsx") &&
      context.parentURL
    ) {
      for (const ext of [".ts", ".tsx", "/index.ts"]) {
        const cand = new URL(specifier + ext, context.parentURL);
        if (existsSync(fileURLToPath(cand))) {
          return next(cand.href, context);
        }
      }
    }
    throw err;
  }
}
