// The sites Carrel reaches through site-api, and the client for one. A site's origin is config and
// its key is a secret; Carrel holds nothing else about a site and never reads its repository.

import { createSiteClient, SiteApiError, type SiteClient } from "@dustinedwards/site-api/client";
import { MIN_KEY_LENGTH } from "@dustinedwards/site-api";
import { timedFetch } from "@dustinedwards/site-runtime/http";

export type SiteId =
  | "dustinedwards"
  | "germomics"
  | "foxhound"
  | "foxing"
  | "txasm"
  | "julieedwards"
  | "bsw"
  | "indgamers";

type SiteEntry = {
  name: string;
  origin: (env: Env) => string | undefined;
  key: (env: Env) => string | undefined;
  keyName: string;
  /**
   * The source a new item starts from, in the site's own frontmatter. The site validates it on save.
   * Absent for a site with a fixed set of items, which refuses a new id: Carrel then offers no New post.
   */
  newSource?: (slug: string, today: string) => string;
  /** True when the site checks a post's share image as a whole address; the conformance probe then sends one. */
  imageAsUrl?: boolean;
  /** The author the conformance probe post credits, for a site that credits only names it knows. */
  author?: string;
  /**
   * Items other code on the site depends on staying public. dustinedwards.info's terms are the license
   * named by the Dataset JSON-LD and the Link header on every download, so Carrel never takes them down.
   */
  keepPublic: readonly string[];
  /** The Search Console property the service account reads for the site's pages. Absent for a site that is not indexed. */
  searchConsoleProperty?: (env: Env) => string;
};

const SITES: Record<SiteId, SiteEntry> = {
  dustinedwards: {
    name: "dustinedwards.info",
    origin: (env) => env.SITE_DUSTINEDWARDS_ORIGIN,
    key: (env) => env.SITE_DUSTINEDWARDS_KEY,
    keyName: "SITE_DUSTINEDWARDS_KEY",
    keepPublic: ["page.terms"],
    // The shape of content/posts/*.md on the site: draft until the Owner publishes.
    newSource: (slug, today) =>
      [
        "---",
        'title: ""',
        `slug: ${slug}`,
        'description: ""',
        `date: ${today}`,
        "tags: []",
        "draft: true",
        "---",
        "",
        "",
      ].join("\n"),
    searchConsoleProperty: (env) =>
      env.SEARCH_CONSOLE_PROPERTY_DUSTINEDWARDS?.trim() || "sc-domain:dustinedwards.info",
  },
  germomics: {
    name: "Germomics",
    origin: (env) => env.SITE_GERMOMICS_ORIGIN,
    key: (env) => env.SITE_GERMOMICS_KEY,
    keyName: "SITE_GERMOMICS_KEY",
    keepPublic: [],
    // The shape of germomics's app/lib/carrel/source.ts: JSON front matter, then the body in Markdown,
    // rendered by Prelum. The id is the slug, and an item the site has not seen is created a draft.
    newSource: () => ["---", 'title: ""', 'excerpt: ""', "tags: []", "---", ""].join("\n"),
    searchConsoleProperty: (env) =>
      env.SEARCH_CONSOLE_PROPERTY_GERMOMICS?.trim() || "https://germomics.com/",
  },
  foxhound: {
    name: "Foxhound",
    origin: (env) => env.SITE_FOXHOUND_ORIGIN,
    key: (env) => env.SITE_FOXHOUND_KEY,
    keyName: "SITE_FOXHOUND_KEY",
    keepPublic: [],
    // The shape of foxhound's app/lib/carrel/source.ts: one JSON value per front matter line, then the
    // post's Markdown body. The slug is the address given here; the site refuses a later change to it.
    newSource: (slug) =>
      [
        "---",
        'title: ""',
        `slug: ${JSON.stringify(slug)}`,
        'excerpt: ""',
        'author: "Foxhound"',
        "tags: []",
        "featured: false",
        "---",
        "",
      ].join("\n"),
    searchConsoleProperty: (env) =>
      env.SEARCH_CONSOLE_PROPERTY_FOXHOUND?.trim() || "sc-domain:foxhoundapp.com",
  },
  foxing: {
    name: "Foxing",
    origin: (env) => env.SITE_FOXING_ORIGIN,
    key: (env) => env.SITE_FOXING_KEY,
    keyName: "SITE_FOXING_KEY",
    keepPublic: [],
    imageAsUrl: true,
    author: "Foxing",
    // The shape of foxing's apps/web/app/lib/carrel/journal-source.ts for a Journal post: every field
    // as JSON, a blank line, then the Markdown body. The id is the slug; a new post is created a draft.
    newSource: () =>
      [
        "---",
        'title: ""',
        "excerpt: null",
        "cover_image_url: null",
        "cover_image_alt: null",
        "tags: []",
        "featured: false",
        "---",
        "",
        "",
      ].join("\n"),
    searchConsoleProperty: (env) =>
      env.SEARCH_CONSOLE_PROPERTY_FOXING?.trim() || "sc-domain:foxing.app",
  },
  txasm: {
    name: "Texas Branch ASM",
    origin: (env) => env.SITE_TXASM_ORIGIN,
    key: (env) => env.SITE_TXASM_KEY,
    keyName: "SITE_TXASM_KEY",
    keepPublic: ["home", "award-nominations"],
    // No Search Console property until txasm.org is on Cloudflare DNS and verified (cutover): add
    // `searchConsoleProperty: (env) => env.SEARCH_CONSOLE_PROPERTY_TXASM?.trim() || "sc-domain:txasm.org"` then.
  },
  julieedwards: {
    name: "julieedwards.info",
    origin: (env) => env.SITE_JULIEEDWARDS_ORIGIN,
    key: (env) => env.SITE_JULIEEDWARDS_KEY,
    keyName: "SITE_JULIEEDWARDS_KEY",
    keepPublic: ["profile", "priorities", "about", "experience", "contact", "site"],
    searchConsoleProperty: (env) =>
      env.SEARCH_CONSOLE_PROPERTY_JULIEEDWARDS?.trim() || "sc-domain:julieedwards.info",
  },
  bsw: {
    name: "BioScience Writers",
    origin: (env) => env.SITE_BSW_ORIGIN,
    key: (env) => env.SITE_BSW_KEY,
    keyName: "SITE_BSW_KEY",
    // Its pages are code in its own repository, so the site lists no items: Carrel reaches it for its media library.
    keepPublic: [],
    // No Search Console property: it answers noindex on workers.dev until it has its own domain.
  },
  indgamers: {
    name: "Ind[ie] Gamers",
    origin: (env) => env.SITE_INDGAMERS_ORIGIN,
    key: (env) => env.SITE_INDGAMERS_KEY,
    keyName: "SITE_INDGAMERS_KEY",
    keepPublic: [],
    // The shape of indgamers' app/lib/carrel/source.ts: YAML front matter, then the Markdown body. The id is the
    // address, /devlog/<id> or /games/<id>, and `kind` (devlog or game) cannot change after the first save.
    newSource: () =>
      ["---", "kind: devlog", 'title: ""', 'excerpt: ""', "tags: []", "---", ""].join("\n"),
    // No Search Console property until indgamers.com is verified there.
  },
};

export const SITE_IDS = Object.keys(SITES) as SiteId[];

export function isSiteId(value: string | null | undefined): value is SiteId {
  return typeof value === "string" && Object.hasOwn(SITES, value);
}

export const projectHead = (project: { slug: string; name: string; site: SiteId }) => ({
  slug: project.slug,
  name: project.name,
  site: siteEntry(project.site).name,
});

export function siteEntry(id: SiteId): SiteEntry {
  return SITES[id];
}

export type SiteConnection =
  | { state: "connected"; origin: string; key: string }
  | { state: "not-connected"; detail: string }
  | { state: "misconfigured"; detail: string };

/**
 * No key is "not connected": the site's stage has not arrived. A key without an
 * origin, a short key, or a malformed origin is misconfigured, which the health check reports.
 */
export function siteConnection(env: Env, id: SiteId): SiteConnection {
  const entry = SITES[id];
  const key = entry.key(env)?.trim() ?? "";
  const origin = entry.origin(env)?.trim() ?? "";
  if (!key) return { state: "not-connected", detail: `No ${entry.keyName} set.` };
  if (key.length < MIN_KEY_LENGTH) {
    return {
      state: "misconfigured",
      detail: `${entry.keyName} is shorter than ${MIN_KEY_LENGTH} characters.`,
    };
  }
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return {
      state: "misconfigured",
      detail: `The origin for ${entry.name} is missing or not a URL.`,
    };
  }
  if (url.protocol !== "https:") {
    return { state: "misconfigured", detail: `The origin for ${entry.name} is not https.` };
  }
  return { state: "connected", origin: url.origin, key };
}

/** A piece's address on its site; empty while either half is unknown. */
export function publicUrl(env: Env, id: SiteId, path: string | null): string {
  const connection = siteConnection(env, id);
  return connection.state === "connected" && path ? new URL(path, connection.origin).href : "";
}

/** Every configured site origin, for the image policy: a thumbnail loads from the site that serves it. */
export function siteOrigins(env: Env): string[] {
  const origins: string[] = [];
  for (const id of SITE_IDS) {
    try {
      const url = new URL(SITES[id].origin(env)?.trim() ?? "");
      if (url.protocol === "https:") origins.push(url.origin);
    } catch {
      // Not configured: nothing of it is loaded.
    }
  }
  return origins;
}

export class SiteNotConnected extends Error {
  constructor(readonly detail: string) {
    super(detail);
    this.name = "SiteNotConnected";
  }
}

/** Throws SiteNotConnected when the site cannot be reached, so callers show why instead of a 500. */
export function siteClient(env: Env, id: SiteId, fetcher?: typeof fetch): SiteClient {
  const connection = siteConnection(env, id);
  if (connection.state !== "connected") throw new SiteNotConnected(connection.detail);
  return createSiteClient({
    baseUrl: connection.origin,
    key: connection.key,
    fetch: fetcher ?? timedFetch,
  });
}

/** A site that is not connected or cannot be reached, said plainly instead of a crash. null for anything else. */
export function siteUnreachable(error: unknown): string | null {
  if (error instanceof SiteNotConnected) return `This site is not connected yet: ${error.detail}`;
  if (error instanceof SiteApiError)
    return error.body
      ? `The site refused: ${error.body.message}`
      : `The site answered ${error.status}.`;
  return null;
}
