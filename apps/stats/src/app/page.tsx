import { getCollector } from "@/lib/collector";
import StatsClient from "@/components/StatsClient";

export const dynamic = "force-dynamic";

export default async function Page() {
  const collector = getCollector();
  collector.start();
  // Cold start: bounded wait for the first chain read so a first-ever visitor
  // still sees real numbers; afterwards the snapshot is instant from memory.
  await collector.ensureReady();
  const snapshot = await collector.snapshot();
  return <StatsClient initial={snapshot} />;
}
