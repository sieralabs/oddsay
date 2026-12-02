/**
 * Registers a module-resolve hook so plain Node (type stripping) can import
 * the app's extensionless relative TS imports, which Next/webpack resolves
 * through its own config. Used by the offline tests only.
 */
import { register } from "node:module";
register("./ts-hooks.mjs", import.meta.url);
