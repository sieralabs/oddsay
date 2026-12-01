import { Suspense } from "react";
import TradeApp from "@/components/TradeApp";

export default function Page() {
  return (
    <Suspense fallback={<main className="page">Loading ODDSAY…</main>}>
      <TradeApp />
    </Suspense>
  );
}
