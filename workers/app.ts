import { markdownCopies } from "@drdustinedwards/site-helpers/markdown-copy";
import { withAdminIdle } from "@dustinedwards/site-runtime/access";
import { exportAuditLog } from "@dustinedwards/site-runtime/audit-log";
import { ADMIN_LIST_PATH, adminListResponse } from "@dustinedwards/site-runtime/access-drift";
import { runJobs } from "@dustinedwards/site-runtime/cron";
import { ensureTickerArmed, TICKER_NAME } from "@dustinedwards/site-runtime/cron-lock";
import { tickerFor } from "@dustinedwards/site-runtime/cron-lock/durable-object";
import { deployedSha } from "@dustinedwards/site-runtime/deploy";
import { maintenanceOn, maintenanceResponse } from "@dustinedwards/site-runtime/maintenance";
import {
  databaseDownStatus,
  logEvent,
  routeNamer,
  withRequestLog,
} from "@dustinedwards/site-runtime/log";
import { countNotFound, pruneNotFound } from "@dustinedwards/site-runtime/not-found";
import { withMcpHeaders } from "@dustinedwards/site-runtime/mcp-server";
import { SECURITY_TXT } from "../www/security.mjs";
import { securityTxtResponse } from "@dustinedwards/site-runtime/security-txt";
import { withSiteSentry } from "@dustinedwards/site-runtime/sentry";
import { carrel, carrelMcp } from "@dustinedwards/site-runtime/sites";
import { createRequestHandler, RouterContextProvider } from "react-router";

import { cloudflareContext, cspNonceContext, viewerContext, zoneContext } from "~/lib/context";
import { knownZone } from "capsomer/behavior/time";
import { runBackup } from "~/lib/backup.server";
import { draftEpisodes } from "~/lib/episode-drafts.server";
import {
  ALL_JOBS,
  CRON_JOBS,
  MINUTE_CRON,
  QUARTER_HOUR_CRON,
  type JobName,
  type ScheduledJob,
} from "~/lib/cron-schedule";
import { PANEL_PATH, panelAnswer } from "~/lib/google/panel.server";
import { driveNotice, WATCH_PATH } from "~/lib/google/watch.server";
import { OPERATOR_PATH, operatorAnswer } from "~/lib/operator.server";
import { refreshGoogle } from "~/lib/google/refresh.server";
import { runHealth } from "~/lib/health.server";
import { runSignedInCrawl, type DeskAs } from "~/lib/signed-in-crawl.server";
import { reportDraftsInbox } from "~/lib/inbox-report.server";
import { aiDoor, isMcpHost } from "~/lib/mcp/door";
import { emailDocsDigest } from "~/lib/google/docs-email.server";
import { carrelOrigin } from "~/lib/mcp/server";
import { refreshAllSites } from "~/lib/refresh.server";
import { deskPeopleEmails } from "~/lib/people.server";
import { processSocial } from "~/lib/social/queue.server";

import { requireBookProject } from "~/lib/books.server";
import { requireSiteProject } from "~/lib/projects.server";
import { publishDue } from "~/lib/publish-due.server";
import { connectRoom } from "~/lib/rooms.server";

import { cspReport, isCspReport } from "./csp-report";
import { admit, gate, type Render } from "./gate";
import { demoHeaders, isDemo } from "./demo";
import { nonceFor, withSecurityHeaders } from "./security-headers";

export { DocRoom } from "./doc-room";
export { CronLock } from "@dustinedwards/site-runtime/cron-lock/durable-object";
// The AI door's rate limiter and tool-call log, site-runtime's (app/lib/mcp/door.ts, server.ts).
export { ToolCallLog } from "@dustinedwards/site-runtime/audit-log";
export { RateLimiter } from "@dustinedwards/site-runtime/rate-limit/durable-object";

const serverBuild = () => import("virtual:react-router/server-build");
const handleRoute = createRequestHandler(serverBuild, import.meta.env.MODE);

/**
 * React Router's handler, where a route that failed because D1 was down (a page, a .data request or a resource route)
 * answers 503 with Retry-After and no-store instead of 500: site-runtime ./log databaseDownStatus, as its ./worker does
 * for the sites on siteWorker. React Router gives a resource route's error no hook of its own.
 */
async function requestHandler(request: Request, context: RouterContextProvider): Promise<Response> {
  const page = await handleRoute(request, context);
  const status = databaseDownStatus(request, page.status, page.headers);
  return status === page.status ? page : new Response(page.body, { status, headers: page.headers });
}

// The route pattern each `request` log line names (`/blog/:slug`), from the React Router build's route table, made once
// per isolate (site-runtime ./log's routeNamer). Requests the Worker answers itself (/api, /health, /mcp, /media) carry
// the path alone. The build loads beside the request, so the first few lines in an isolate may go without a route.
let nameRoute: ((request: Request) => string | undefined) | undefined;
function routeName(request: Request): string | undefined {
  if (!nameRoute)
    void serverBuild().then(
      (build) => (nameRoute ??= routeNamer(build.routes)),
      () => undefined,
    );
  return /^\/(api|health|mcp|media)(\/|$)/.test(new URL(request.url).pathname)
    ? undefined
    : nameRoute?.(request);
}

/*
 * The AI door's headers, all from site-runtime: its registry entry's set, noindex and no-store, the consent page's
 * hashed-style policy, a load-nothing policy for everything else, both report sinks, and security.txt (the same contact
 * and expiry as the public page's, www/security.mjs). Its CSP sink is cspReport, which answers CORS for
 * Desk's pages, so the wrapper's own is never reached. Its robots.txt, `Disallow: /`, is the static
 * public/robots.txt, served before the Worker on both doors.
 */
const doorHeaders = (handler: Parameters<typeof withMcpHeaders<Env>>[0]) =>
  withMcpHeaders<Env>(handler, { site: carrelMcp, securityTxt: SECURITY_TXT });

const door = doorHeaders((request, env, ctx) => aiDoor(request, env, ctx as ExecutionContext));

/**
 * Two doors, told apart by the hostname alone. The AI door (carrel-mcp.dustinedwards.info) speaks OAuth and MCP and
 * nothing else, plus the CSP report sink and the public conformance report; the pages are never served there.
 * Everything else is the browser door, behind Access. Every response on either carries the security headers
 * (workers/security-headers.ts), refusals and redirects included.
 */
async function doors(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const path = new URL(request.url).pathname;
  // The maintenance page (site-runtime ./maintenance), on both doors: every path but /health answers 503 while the
  // MAINTENANCE var is on.
  if (maintenanceOn(env) && path !== "/health") {
    const maintenance = () => maintenanceResponse({ siteName: "Carrel" });
    return isMcpHost(request, env)
      ? doorHeaders(maintenance)(request, env, ctx)
      : deskHeaders(maintenance(), request, env);
  }
  if (isMcpHost(request, env)) {
    if (isCspReport(request)) return cspReport(request, env, carrelOrigin(env));
    // Capsid Admin's run a job now (app/lib/operator.server.ts).
    if (path === OPERATOR_PATH)
      return operatorAnswer(request, env, () => withWork(ALL_JOBS, env, ctx));
    // The Docs panel, Carrel's add-on in Google Docs (app/lib/google/panel.server.ts).
    if (path === PANEL_PATH) return panelAnswer(request, env);
    // Google's notice that a file changed (app/lib/google/watch.server.ts).
    if (path === WATCH_PATH) return driveNotice(request, env, ctx);
    const response = await door(request, env, ctx);
    // The door's set says nofollow on every response; /health keeps site-runtime's own noindex, as every family site's does.
    if (path === "/health") response.headers.set("X-Robots-Tag", "noindex");
    return response;
  }
  const nonce = nonceFor(request);
  // The Desk's people, hashed with a fresh salt, for the daily Access drift check (.github/workflows/access-drift.yml).
  // Before the gate, because the caller is carrel-desk-login's service token and not a person: adminListResponse answers
  // only a GET carrying that application's verified Access token from a service token, and 404 to everything else.
  if (path === ADMIN_LIST_PATH) {
    const list = await adminListResponse(request, env, {
      admins: await deskPeopleEmails(env.DB, env),
    });
    return deskHeaders(list, request, env);
  }
  // security.txt (RFC 9116) is public, so Access bypasses this one path (the carrel-desk-public application,
  // docs/coediting.md) and the Worker answers it before the gate.
  if (path === "/.well-known/security.txt")
    return deskHeaders(
      securityTxtResponse({ origin: new URL(request.url).origin, ...SECURITY_TXT }),
      request,
      env,
    );
  // The chart demo (workers/demo.ts): one sample page, GET only, before the door.
  if (isDemo(request))
    return deskHeaders(demoHeaders(await demoRender(env, ctx, nonce)(request)), request, env);
  const response = await gate(request, env, deskRender(env, ctx, nonce));
  return deskHeaders(response, request, env);
}

/** The demo page, rendered with no viewer: its route reads none (app/routes/demos.progress.tsx). */
function demoRender(env: Env, ctx: ExecutionContext, nonce: string) {
  return (req: Request) => {
    const context = new RouterContextProvider();
    context.set(cloudflareContext, { env, ctx });
    context.set(cspNonceContext, nonce);
    context.set(zoneContext, requestZone(req));
    return requestHandler(req, context);
  };
}

/** The time zone Cloudflare places the request in, if it is one this runtime knows; UTC otherwise. */
function requestZone(request: Request): string {
  const zone = request.cf?.timezone;
  return knownZone(typeof zone === "string" ? zone : undefined);
}

/** Desk's page, room or resource route for a viewer the door has admitted. */
function deskRender(env: Env, ctx: ExecutionContext, nonce: string): Render {
  return async (req, viewer) => {
    // A live editor's WebSocket into its file's room (rooms.server.ts): the same sign-in and role as the page.
    if (new URL(req.url).pathname.startsWith("/collab/")) {
      return connectRoom(req, env, viewer, (kind, slug) =>
        kind === "p"
          ? requireSiteProject(env.DB, viewer, slug, "read")
          : requireBookProject(env.DB, viewer, slug, "read"),
      ).catch((error: unknown) => {
        if (error instanceof Response) return error;
        throw error;
      });
    }
    const context = new RouterContextProvider();
    context.set(cloudflareContext, { env, ctx });
    context.set(viewerContext, viewer);
    context.set(cspNonceContext, nonce);
    context.set(zoneContext, requestZone(req));
    return requestHandler(req, context);
  };
}

function deskHeaders(response: Response, request: Request, env: Env): Response {
  return withSecurityHeaders(response, request, nonceFor(request), env);
}

/** The browser door after Access, for the signed-in crawl: the same admission, page and headers a signed-in browser gets. */
function deskAs(env: Env, ctx: ExecutionContext): DeskAs {
  return async (request, viewer) => {
    const nonce = nonceFor(request);
    return deskHeaders(await admit(request, viewer, deskRender(env, ctx, nonce)), request, env);
  };
}

async function fetchCounted(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const response = await doors(request, env, ctx);
  // Carrel's own 404s, on both doors, per path, referring host and day (site-runtime's ./not-found; kept 90 days by the
  // nightly prune). Only a GET's 404 counts, written in waitUntil, so it never holds or fails the response.
  countNotFound(env.DB, request, response, ctx);
  return response;
}

/** Each job's work, by its name in CRON_JOBS (app/lib/cron-schedule.ts). */
const WORK: Record<JobName, (env: Env, ctx: ExecutionContext) => Promise<unknown>> = {
  "publish-scheduled": (env) => publishDue(env),
  health: (env) => runHealth(env),
  "refresh-sites": (env) => refreshAllSites(env),
  "refresh-google": (env) => refreshGoogle(env),
  "inbox-report": (env) => reportDraftsInbox(env),
  social: (env) => processSocial(env),
  "episode-drafts": (env) => draftEpisodes(env),
  backup: (env) => runBackup(env),
  "prune-404": (env) => pruneNotFound(env.DB),
  "signed-in-crawl": (env, ctx) => runSignedInCrawl(env, deskAs(env, ctx)),
  "docs-email": (env) => emailDocsDigest(env),
  "tool-call-log-export": (env) => {
    if (!env.AUDIT_BUCKET)
      throw new Error("AUDIT_BUCKET is not bound; the tool-call log is not copied");
    return exportAuditLog(env, env.AUDIT_BUCKET);
  },
};

/** Jobs with their work: what a trigger runs, and what the operator API's run_job runs now. */
function withWork(jobs: ScheduledJob[], env: Env, ctx: ExecutionContext) {
  return jobs.map((job) => ({ ...job, run: () => WORK[job.name](env, ctx) }));
}

// The fallback alarm: every five minutes it reruns a job of the minute or quarter-hour list whose trigger missed.
export class CronTicker extends tickerFor<Env>((env, ctx) => ({
  [MINUTE_CRON]: withWork(CRON_JOBS[MINUTE_CRON] ?? [], env, ctx as ExecutionContext),
  [QUARTER_HOUR_CRON]: withWork(CRON_JOBS[QUARTER_HOUR_CRON] ?? [], env, ctx as ExecutionContext),
})) {}

/*
 * Each trigger runs its own list (app/lib/cron-schedule.ts): each job in turn, isolated, cut off at its timeout and
 * recorded in cron_runs for /health's cron check (site-runtime's runJobs). The nightly trigger runs the dump, then the
 * 404 prune. A trigger with no list is a config and code mismatch: logged, and the invocation fails.
 */
async function scheduled(
  controller: ScheduledController,
  env: Env,
  ctx: ExecutionContext,
): Promise<void> {
  await ensureTickerArmed(env.CRON_TICKER, TICKER_NAME);
  const jobs = CRON_JOBS[controller.cron];
  if (!jobs) {
    logEvent("cron_unknown_trigger", { cron: controller.cron }, { level: "error" });
    throw new Error(`No jobs for the cron trigger ${controller.cron}.`);
  }
  await runJobs(env.DB, withWork(jobs, env, ctx), { lock: env.CRON_LOCK });
}

// Prelum's markdownCopies: the two public pages (the home page and the accessibility statement) have a Markdown copy at
// their path plus .md and answer Accept: text/markdown, and /llms-full.txt is both. The Desk is behind Access and is not
// a page for a crawler, so it gets none.
const PUBLIC_PAGES = new Set(["/", "/accessibility"]);
const withMarkdownCopies = markdownCopies(
  (request: Request, env: Env, ctx: ExecutionContext) => fetchCounted(request, env, ctx),
  { origin: carrel.origin, skip: (path) => !PUBLIC_PAGES.has(path) },
);

// An admin idle for an hour is signed out of Access (site-runtime ./access). Every request writes one `request` log line
// with its status and the deployed commit (site-runtime's withRequestLog). Errors go to Sentry (site-runtime ./sentry).
export default withSiteSentry({
  fetch: withRequestLog(
    (request: Request, env: Env, ctx: ExecutionContext) =>
      withAdminIdle(request, () => withMarkdownCopies(request, env, ctx), {
        prefixes: ["/"],
        secret: env.ADMIN_IDLE_SECRET,
      }),
    {
      sha: (env) => deployedSha(env, { fallback: "unknown" }),
      route: routeName,
    },
  ),
  scheduled,
} satisfies ExportedHandler<Env>);
