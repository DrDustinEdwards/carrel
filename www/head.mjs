// The lines every page's head carries whatever the page: the icon links, and what Cloudflare used to add at the edge.
import { iconLinks } from "@drdustinedwards/site-helpers/icons";
import { pageTagsHtml } from "@dustinedwards/site-runtime/page-tags";
import { carrel } from "@dustinedwards/site-runtime/sites";

export const ICON_LINKS = iconLinks()
  .map(
    (link) =>
      `<link ${Object.entries(link)
        .map(([name, value]) => `${name}="${value}"`)
        .join(" ")}>`,
  )
  .join("\n");

/**
 * The Search for Agents lines and the Web Analytics beacon, written here instead of by the edge (the token is
 * dustinedwards.info's, public in every page). Every page leaves the Worker with no-transform (www/worker.mjs), because
 * either edit dropped the page's ETag and a repeat visit downloaded the page again.
 */
export const EDGE_TAGS = pageTagsHtml({
  token: "000167977dd94619889112c24865d522",
  origin: carrel.origin,
});
