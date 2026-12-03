import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Tests that need the Workers runtime: the Durable Object, OAuth and MCP end to end.
// Garmin itself is never contacted; tests replace global fetch.
export default defineConfig(async () => ({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        // The optional user database, which wrangler.jsonc leaves out for a private server.
        d1Databases: ["DB"],
        bindings: {
          MASTER_SECRET: "test-only-master-secret-0123456789abcdef",
          PUBLIC_URL: "",
          INVITE_CODES: "",
          // wrangler.jsonc ships a private server; the tests link several accounts.
          SINGLE_USER: "false",
          // The D1 schema, for the harness to apply before each test.
          TEST_MIGRATIONS: await readD1Migrations("./migrations"),
        },
      },
    }),
  ],
  test: { include: ["test/worker/**/*.test.ts"] },
}));
