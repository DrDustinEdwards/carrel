// The screen harness: the real app under Vite, with the gate replaced and every backend a test fake
// (test/harness). Used by `npm run check:a11y` and `npm run harness`; never built or deployed.
import { fileURLToPath } from "node:url";

import { cloudflare } from "@cloudflare/vite-plugin";
import { reactRouter } from "@react-router/dev/vite";
import { bindings, exports } from "cf/config";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [
    cloudflare({
      // The dev config for the screen harness. NEVER DEPLOYED: no domains, no account, a local-only D1. It starts from the
      // real cloudflare.config.ts and replaces what the harness fakes: the entry (test/harness/entry.ts, which swaps the
      // gate and every backend for the test fakes), the bindings (a local D1 and each file's live room, as the real
      // config) and the vars. Nothing in it reaches the network.
      config: (loaded) => ({
        ...loaded,
        worker: {
          ...loaded.worker,
          name: "carrel-harness",
          entrypoint: "./test/harness/entry.ts",
          compatibilityFlags: ["global_fetch_strictly_public", "enable_request_signal"],
          workersDev: false,
          domains: [],
          triggers: [],
          env: {
            DB: bindings.d1({
              name: "carrel-harness",
              id: "00000000-0000-4000-8000-000000000000",
            }),
            DOC_ROOM: bindings.durableObject({ worker: "carrel-harness", exportName: "DocRoom" }),
            ACCESS_TEAM_DOMAIN: bindings.text<string>("https://harness.cloudflareaccess.com"),
            ALERT_EMAIL: bindings.text<string>("owner@harness.invalid"),
            ALERT_FROM: bindings.text<string>("carrel@harness.invalid"),
            SITE_DUSTINEDWARDS_ORIGIN: bindings.text<string>("https://site.test"),
          },
          exports: {
            DocRoom: exports.durableObject({ storage: "sqlite" }),
          } as unknown as typeof loaded.worker.exports,
        },
      }),
      viteEnvironment: { name: "ssr" },
      persistState: false,
    }),
    reactRouter(),
  ],
  build: {
    // A font is always a file of its own: a font inlined as a data: URI is refused by font-src 'self'.
    assetsInlineLimit: (file) => (/\.(woff2?|ttf|otf)$/.test(file) ? false : undefined),
  },
  resolve: {
    alias: [{ find: /^~\//, replacement: fileURLToPath(new URL("./app/", import.meta.url)) }],
  },
});
