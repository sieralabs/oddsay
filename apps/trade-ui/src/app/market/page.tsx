import { Suspense } from "react";
import TradeApp from "@/components/TradeApp";

export default function MarketPage() {
  return (
    <Suspense fallback={<main className="page">Loading ODDSAY Market…</main>}>
      <TradeApp marketOnly />
    </Suspense>
  );
}
