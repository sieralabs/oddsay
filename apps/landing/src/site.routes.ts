// Canonical ODDSAY routes, single source of truth for the landing page.
//
// e2e/link-check.mjs reads this file and fails if the page's oddsay.sieralabs.com
// links drift from ODDSAY_ROUTES, or if a pending link is not a known route.
// Change routing here (together with the deploy service) rather than in the HTML.

export const LANDING_URL = "https://oddsay.sieralabs.com/";

/** Live demo (trade UI). */
export const DEMO_URL = "https://oddsay.sieralabs.com/app";

/** Devnet stats page. */
export const STATS_URL = "https://oddsay.sieralabs.com/stats";

export const REPO_URL = "https://github.com/sieralabs/oddsay";

export const PM_AMM_DOCS_URL = "https://predict-pm-amm.dev/";

export const PYTH_URL = "https://www.pyth.network/";

export const HACKATHON_URL =
  "https://hackathons.solana.com/hackathons/perps-and-prediction-markets";

/** Every route on the ODDSAY domain that the landing page may link to. */
export const ODDSAY_ROUTES: readonly string[] = [
  LANDING_URL,
  DEMO_URL,
  STATS_URL,
];
