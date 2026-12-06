// The public site's Worker: site-runtime's staticSite, the one front door the family's static sites share. One hop to
// the canonical address (https, no trailing slash); /health with the deployed commit, which ci.yml's deploy-www live gate
// waits for; Content-Security-Policy violation reports at /csp-report with
// site-runtime's shared receiver (logged to Workers Logs, nothing stored, limited by CSP_REPORT_RATE_LIMIT); the
// prefetch rules at /speculation-rules.json; and every page from www/dist with the Speculation-Rules, Server-Timing and
// preload Link headers (Early Hints) and the security set from the site's registry entry (site-runtime ./sites, carrel)
// with Prelum's TDMRep header. A path with no file gets the 404 page, private and never stored, and so does a page asked
// for with a cookie. www/wrangler.jsonc runs it first for every path but the fonts. The writing app (Desk) is a separate
// Worker behind Cloudflare Access; this one holds no binding to it.

import { serveMarkdownCopies } from "@drdustinedwards/site-helpers/llms";
import { TDM_RESERVATION_HEADERS } from "@drdustinedwards/site-helpers/robots";
import { staticSite } from "@dustinedwards/site-runtime/static-site";
import { carrel } from "@dustinedwards/site-runtime/sites";
import { PAGE_PRELOADS } from "./headers.mjs";

const site = staticSite({
  site: carrel,
  siteName: "Carrel",
  headers: TDM_RESERVATION_HEADERS,
  preload: PAGE_PRELOADS.header,
  // No edge rewriting of a page, which dropped its ETag: www/head.mjs holds the beacon and the search lines instead.
  untransformedPages: true,
});

// Each page's Markdown copy (path plus .md, or Accept: text/markdown) and /llms-full.txt, written at build.
export default { fetch: serveMarkdownCopies(site.fetch, { origin: carrel.origin }) };
