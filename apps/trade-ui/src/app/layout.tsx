import type { Metadata, Viewport } from "next";
import localFont from "next/font/local";
import "./globals.css";
import MobileTabBar from "@/components/MobileTabBar";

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
  title: "ODDSAY — 15-minute Multi-Asset Rounds (devnet)",
  description:
    "Trade 15-minute SOL, BTC & XAU UP/DOWN protection markets on the PREDICT pm-AMM, Solana devnet, with a funded burner wallet: exact fee-aware quotes, one-tap buys, operator resolution with Pyth proof, and claims.",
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
      <body>
        {children}
        <MobileTabBar />
      </body>
    </html>
  );
}
