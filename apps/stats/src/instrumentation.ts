/**
 * Next.js instrumentation hook: starts the stats collector when the server
 * boots so the first page hit is served from a warm (or disk-cached) snapshot.
 */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { getCollector } = await import("./lib/collector");
  getCollector().start();
}
