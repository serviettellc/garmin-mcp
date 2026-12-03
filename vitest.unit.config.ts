import { defineConfig } from "vitest/config";

// Pure logic that needs no Workers runtime: the tool catalogue, shaping, time, FIT encoding.
export default defineConfig({
  test: { include: ["test/unit/**/*.test.ts"], environment: "node" },
});
