import "./docs.css";
import DocsClient from "./DocsClient";

export const metadata = {
  title: "ODDSAY — Documentation & Technical Guide",
  description:
    "GitBook-style technical documentation for ODDSAY: quick start, pm-AMM invariant math, Perp Shield hedging, Pyth multi-asset oracles, autonomous agents, and REST API reference.",
};

export default function DocsPage() {
  return <DocsClient />;
}
