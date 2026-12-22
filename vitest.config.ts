import { defineConfig } from "vitest/config";
import { cloudflareTest } from "@cloudflare/vitest-plugin";

export default defineConfig({
  plugins: [
    cloudflareTest({
      miniflare: { bindings: { OPS_ADMIN_TOKEN: "test-only", OPS_EVAL_INGEST_TOKEN: "test-ingest" } },
      remoteBindings: false,
      wrangler: { configPath: "./wrangler.jsonc" },
    }),
  ],
});
