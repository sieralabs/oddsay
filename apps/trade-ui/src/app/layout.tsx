import type { Metadata, Viewport } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "ODDSAY — 15-minute SOL/USD rounds (devnet)",
  description:
    "Trade 15-minute SOL/UP-DOWN rounds on the PREDICT pm-AMM, Solana devnet, with a funded burner wallet: exact fee-aware quotes, one-tap buys, operator resolution with Pyth proof, and claims.",
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  themeColor: "#0b0d12",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
