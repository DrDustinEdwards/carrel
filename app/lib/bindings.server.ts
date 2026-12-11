// cloudflare.config.ts names its Durable Objects by Worker and export name, which cf types as a bare namespace (a typed
// `cf-worker` entrypoint would make Env depend on workers/app.ts, which depends on Env). These give each its class: the
// old `wrangler types` output, kept in one place.
import type { CronLock } from "@dustinedwards/site-runtime/cron-lock/durable-object";
import type { RateLimiter } from "@dustinedwards/site-runtime/rate-limit/durable-object";
import type { CronTicker } from "../../workers/app";
import type { DocRoom } from "../../workers/doc-room";

export const docRoomOf = (env: Pick<Env, "DOC_ROOM">) =>
  env.DOC_ROOM as unknown as DurableObjectNamespace<DocRoom>;

export const mcpRateLimitOf = (env: Pick<Env, "MCP_RATE_LIMIT">) =>
  env.MCP_RATE_LIMIT as unknown as DurableObjectNamespace<RateLimiter>;

export const cronLockOf = (env: Pick<Env, "CRON_LOCK">) =>
  env.CRON_LOCK as unknown as DurableObjectNamespace<CronLock>;

export const cronTickerOf = (env: Pick<Env, "CRON_TICKER">) =>
  env.CRON_TICKER as unknown as DurableObjectNamespace<CronTicker>;
