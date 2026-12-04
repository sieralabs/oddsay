import type { Metadata, Viewport } from "next";
import localFont from "next/font/local";
import "./globals.css";

// Fonts are vendored woff2 files (OFL-licensed, sourced from the fontsource
// project) so builds never depend on fetching Google Fonts at compile time —
// a flaky network fetch used to fail CI builds with opaque webpack errors.
const inter = localFont({
  src: "./fonts/inter-latin-standard-normal.woff2",
  variable: "--font-sans",
  display: "swap",
});

const spaceGrotesk = localFont({
  src: "./fonts/space-grotesk-latin-wght-normal.woff2",
  variable: "--font-display",
  display: "swap",
});

const instrumentSerif = localFont({
  src: "./fonts/instrument-serif-latin-400-italic.woff2",
  style: "italic",
  weight: "400",
  variable: "--font-serif",
  display: "swap",
});

const jetbrainsMono = localFont({
  src: "./fonts/jetbrains-mono-latin-wght-normal.woff2",
  variable: "--font-mono",
  display: "swap",
});

export const metadata: Metadata = {
  title: "ODDSAY — On-Chain Telemetry & Devnet Stats",
  description:
    "Live Solana devnet telemetry for ODDSAY 15-minute SOL/USD, BTC/USD, ETH/USD, XAU/USD and EUR/USD rounds on the PREDICT pm-AMM: wallets, swaps, volume, fees, and Pyth settlement proofs.",
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  themeColor: "#141416",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html
      lang="en"
      className={`${inter.variable} ${spaceGrotesk.variable} ${instrumentSerif.variable} ${jetbrainsMono.variable}`}
    >
      <body>{children}</body>
    </html>
  );
}
