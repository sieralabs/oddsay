import { getCollector } from "@/lib/collector";

export const dynamic = "force-dynamic";

export async function GET(): Promise<Response> {
  const collector = getCollector();
  collector.start();
  const snapshot = await collector.snapshot();
  return Response.json(snapshot, {
    headers: { "cache-control": "no-store" },
  });
}
