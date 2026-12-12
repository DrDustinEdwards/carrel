/// <reference types="node" />
/**
 * Worker configuration for Carrel (cf 1, @cloudflare/vite-plugin 2). It replaces wrangler.jsonc.example and the
 * gitignored wrangler.jsonc that scripts/deploy.mjs used to render from it.
 *
 * The live ids and the alert email stay out of git: this file reads them from the environment, and the placeholders below
 * stand in when they are not set (a local build, the tests). scripts/deploy.mjs refuses to go on unless the real ones are
 * set and match this account, and it sets CARREL_DEPLOY=1 for its build, which turns on the custom domains. Secrets are
 * set with `cf workers secrets`, never here: ADMIN_EMAIL (the Owner) and CO_OWNER_EMAILS (co-owners, comma-separated),
 * ACCESS_AUD (the AUD tag of the Worker's Access application), ACCESS_SAAS_CLIENT_ID and ACCESS_SAAS_CLIENT_SECRET (the AI
 * door's Access for SaaS login), and one key per site, SITE_DUSTINEDWARDS_KEY, SITE_GERMOMICS_KEY, SITE_FOXHOUND_KEY,
 * SITE_FOXING_KEY, SITE_TXASM_KEY, SITE_JULIEEDWARDS_KEY, SITE_BSW_KEY and SITE_INDGAMERS_KEY (absent until the site is
 * connected), and, optionally, MCP_PROBE_KEY, the list-only test key for the daily live check (at least 32 characters; it
 * lists the read tools and runs none, app/lib/mcp/door.ts).
 *
 * NEVER PUBLIC, BY DEPLOY ORDER. desk.dustinedwards.info has a hostname Access application (not Worker-level Access, which
 * refuses WebSockets and so the co-editing rooms: docs/coediting.md), and workers/gate.ts refuses any request without its
 * token. So the first deploy has no domain at all, workersDev and preview URLs are off, the Access application is made, and
 * only then does a deploy add the custom domains. Setting workersDev here, not in the dashboard, means a deploy cannot
 * turn it back on.
 *
 * ACCESS_TEAM_DOMAIN is the Zero Trust team domain, the issuer of every Access token. It lives in config, not code, so a
 * rename of the team is a config change.
 *
 * THE AI DOOR IS THE ONE EXCEPTION, by hostname. carrel-mcp.dustinedwards.info must be reachable before anyone signs in,
 * because an MCP client fetches the OAuth metadata and token endpoints there. So it gets a hostname Access application with
 * a Bypass policy, of its own. Carrel's own OAuth provider guards /mcp there instead, with Access for SaaS as its login. Add
 * that Bypass app BEFORE the deploy adds the second domain.
 */
import { bindings, defineConfig, exports, triggers } from "cf/config";

const ZERO_D1 = "00000000-0000-0000-0000-000000000000";
const ZERO_KV = "00000000000000000000000000000000";

export default defineConfig({
  worker: {
    name: "carrel-desk",
    // Cloudflare says to set this to today's date. It is the newest date the pinned workerd accepts (a newer one stops the
    // local runtime and the tests from starting); raise it with the plugin.
    compatibilityDate: "2026-10-02",
    // global_fetch_strictly_public: the AI door's OAuth provider refuses to fetch a client's metadata document (CIMD)
    // without it, as SSRF protection. It also sends same-zone fetches (the site API on dustinedwards.info) through the
    // public front door, as a browser's would go.
    // nodejs_als: AsyncLocalStorage, which the Sentry SDK keeps each invocation's reports apart with (site-runtime ./sentry).
    compatibilityFlags: ["global_fetch_strictly_public", "enable_request_signal", "nodejs_als"],
    entrypoint: "./workers/app.ts",
    workersDev: false,
    // Only a deploy (scripts/deploy.mjs sets CARREL_DEPLOY=1) turns the custom domains on, after Desk's Access application
    // exists (setup step 7) and the carrel-mcp hostname's Bypass application exists.
    domains:
      process.env.CARREL_DEPLOY === "1"
        ? ["desk.dustinedwards.info", "carrel-mcp.dustinedwards.info"]
        : [],
    // Logs and traces both on, at a stated rate. 1 keeps every request: Carrel is one person's tool, so the volume is
    // small and a sampled-away failure is the cost that matters. invocation_logs stays off; the code writes its own
    // structured JSON lines (console.warn(JSON.stringify({...}))).
    observability: {
      enabled: true,
      headSamplingRate: 1,
      logs: {
        enabled: true,
        headSamplingRate: 1,
        invocationLogs: false,
      },
      traces: {
        enabled: true,
        headSamplingRate: 1,
      },
    },
    // Three triggers, each with its jobs in app/lib/cron-schedule.ts: every minute (scheduled posts and updates go out),
    // every 15 minutes (health, refresh, inbox, social) and the nightly D1 dump into BACKUPS (app/lib/backup.server.ts).
    // The dump's text is pinned by BACKUP_CRON in app/lib/backup-checks.ts and by test/backup.test.ts.
    triggers: [
      triggers.scheduled({ schedule: "* * * * *" }),
      triggers.scheduled({ schedule: "*/15 * * * *" }),
      triggers.scheduled({ schedule: "17 3 * * *" }),
    ],
    env: {
      DB: bindings.d1({ name: "carrel", id: process.env.CARREL_D1_DATABASE_ID || ZERO_D1 }),
      // Grants and tokens for the AI door's OAuth provider: `cf kv namespaces create`, then its id in CARREL_KV_OAUTH_ID.
      OAUTH_KV: bindings.kv({ id: process.env.CARREL_KV_OAUTH_ID || ZERO_KV }),
      // Nightly D1 dumps (d1-dump), under backups/json/. Carrel's own bucket.
      BACKUPS: bindings.r2({ name: "carrel-backups" }),
      // The AI door's tool-call log copies (the nightly tool-call-log-export job), with a lock rule on tool-calls/.
      AUDIT_BUCKET: bindings.r2({ name: "carrel-desk-tool-calls" }),
      // One room per open file for live co-editing (workers/doc-room.ts, y-partyserver): the shared working copy, who is
      // in it and the comments, in each object's own SQLite storage. Nothing reaches a room but the browser door, behind
      // Access.
      DOC_ROOM: bindings.durableObject({ worker: "carrel-desk", exportName: "DocRoom" }),
      // The AI door's limit per person (site-runtime's checkRateLimit, 30 requests a minute).
      MCP_RATE_LIMIT: bindings.durableObject({ worker: "carrel-desk", exportName: "RateLimiter" }),
      // The append-only tool-call log (site-runtime's ToolCallLog): refused, started, finished.
      TOOL_CALL_LOG: bindings.durableObject({ worker: "carrel-desk", exportName: "ToolCallLog" }),
      // One lease per cron job (site-runtime's CronLock): a trigger and run_job never run a job at once.
      CRON_LOCK: bindings.durableObject({ worker: "carrel-desk", exportName: "CronLock" }),
      // The fallback alarm that reruns a quarter-hour job whose trigger missed (site-runtime's tickerFor).
      CRON_TICKER: bindings.durableObject({ worker: "carrel-desk", exportName: "CronTicker" }),
      // The AI door's CSP report sink (workers/csp-report.ts): at most 60 report requests a minute from one address reach
      // the log. namespace is this Worker's own: sites sharing one share counters.
      CSP_REPORT_RATE_LIMIT: bindings.rateLimit({
        namespace: "7703",
        simple: { limit: 60, period: 60 },
      }),
      // The deployed version's id and time, read by /health's cron check so a job added in this version is not called
      // "never ran" before its first window has passed (app/lib/health.server.ts).
      CF_VERSION_METADATA: bindings.versionMetadata(),
      EMAIL: bindings.sendEmail({}),
      // The deployed commit for /health's `sha`: the deploy job's build reads GITHUB_SHA. Empty for a local build.
      DEPLOY_SHA: bindings.text<string>(process.env.GITHUB_SHA ?? ""),
      ACCESS_TEAM_DOMAIN: bindings.text<string>("https://dustinedwards.cloudflareaccess.com"),
      ALERT_EMAIL: bindings.text<string>(process.env.CARREL_ALERT_EMAIL || "alerts@example.com"),
      ALERT_FROM: bindings.text<string>("carrel@dustinedwards.info"),
      // Capsid, where the cron reports the AI drafts waiting for review (POST /ops/inbox/report).
      CAPSID_ORIGIN: bindings.text<string>("https://mcp.dustinedwards.info"),
      // Where Carrel's pages live, for links in email.
      CARREL_ORIGIN: bindings.text<string>("https://desk.dustinedwards.info"),
      // The AI door: OAuth and /mcp, and nothing else. Its hostname alone marks a request as AI.
      CARREL_MCP_ORIGIN: bindings.text<string>("https://carrel-mcp.dustinedwards.info"),
      // Callbacks a self-registering AI client (Grok, Gemini) may name beyond the fixed ones in
      // app/lib/mcp/registration.ts, each exact and https, separated by spaces: ChatGPT's per-connector
      // https://chatgpt.com/connector/oauth/<id>, the Gemini app's per-user callback.
      DCR_REDIRECT_URIS: bindings.text<string>(""),
      // The Drive folder Dustin shares with the service account (the id in its URL). Stage 6.
      GOOGLE_MANUSCRIPTS_FOLDER_ID: bindings.text<string>(
        process.env.CARREL_MANUSCRIPTS_FOLDER_ID?.trim() ?? "",
      ),
      // The Search Console property for dustinedwards.info, if it is not the domain property.
      SEARCH_CONSOLE_PROPERTY_DUSTINEDWARDS: bindings.text<string>("sc-domain:dustinedwards.info"),
      SEARCH_CONSOLE_PROPERTY_GERMOMICS: bindings.text<string>("https://germomics.com/"),
      SEARCH_CONSOLE_PROPERTY_FOXHOUND: bindings.text<string>("sc-domain:foxhoundapp.com"),
      SEARCH_CONSOLE_PROPERTY_FOXING: bindings.text<string>("sc-domain:foxing.app"),
      SEARCH_CONSOLE_PROPERTY_JULIEEDWARDS: bindings.text<string>("sc-domain:julieedwards.info"),
      // The site Carrel reaches through site-api. Its key is the secret SITE_DUSTINEDWARDS_KEY.
      SITE_DUSTINEDWARDS_ORIGIN: bindings.text<string>("https://dustinedwards.info"),
      // germomics, served by its own Worker at this domain. Its key is the secret SITE_GERMOMICS_KEY.
      SITE_GERMOMICS_ORIGIN: bindings.text<string>("https://germomics.com"),
      // Foxhound's blog, served by its own Worker at this domain. Its key is the secret SITE_FOXHOUND_KEY.
      SITE_FOXHOUND_ORIGIN: bindings.text<string>("https://foxhoundapp.com"),
      // Foxing's Journal, served by its own Worker at this domain. Its key is the secret SITE_FOXING_KEY.
      SITE_FOXING_ORIGIN: bindings.text<string>("https://foxing.app"),
      // txasm's two site pages, served by its own Worker at this domain. Its key is the secret SITE_TXASM_KEY.
      SITE_TXASM_ORIGIN: bindings.text<string>("https://txasm.org"),
      // julieedwards.info's sections, served at this domain. Its key is the secret SITE_JULIEEDWARDS_KEY.
      SITE_JULIEEDWARDS_ORIGIN: bindings.text<string>("https://julieedwards.info"),
      // BioScience Writers' media library (its pages are code), served by its own Worker at this address. Its key is the
      // secret SITE_BSW_KEY.
      SITE_BSW_ORIGIN: bindings.text<string>("https://bsw.dustin-edwards.workers.dev"),
      // Ind[ie] Gamers' devlog posts and game pages, served by its own Worker at this domain. Its key is the secret
      // SITE_INDGAMERS_KEY.
      SITE_INDGAMERS_ORIGIN: bindings.text<string>("https://indgamers.com"),
    },
    // The classes already live as SQLite Durable Objects (the old `migrations` v1 to v3, now retired: moving to `exports`
    // needs no data migration). Gradual deploys are not offered for a Worker with these, so the deploy ships at 0.
    exports: {
      DocRoom: exports.durableObject({ storage: "sqlite" }),
      RateLimiter: exports.durableObject({ storage: "sqlite" }),
      ToolCallLog: exports.durableObject({ storage: "sqlite" }),
      CronLock: exports.durableObject({ storage: "sqlite" }),
      CronTicker: exports.durableObject({ storage: "sqlite" }),
    },
  },
});
