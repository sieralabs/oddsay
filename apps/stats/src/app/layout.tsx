import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "ODDSAY — devnet stats",
  description:
    "Live devnet statistics for ODDSAY 15-minute SOL/USD, BTC/USD, ETH/USD, XAU/USD and EUR/USD rounds on the PREDICT pm-AMM: wallets, swaps, volume, fees and round states, read directly from Solana devnet.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
