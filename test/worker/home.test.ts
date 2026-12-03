import { describe, expect, it } from "vitest";
import { Browser, ORIGIN, useFreshWorld } from "./harness";

useFreshWorld();

describe("home page", () => {
  it("offers install links for each app, with this server's address filled in", async () => {
    const response = await new Browser().fetch("/");
    expect(response.status).toBe(200);
    const page = await response.text();
    const mcp = `${ORIGIN}/mcp`;
    expect(page).toContain("Add to your agent");
    expect(page).toContain(
      `https://claude.ai/customize/connectors?modal=add-custom-connector&#38;connectorName=Garmin&#38;connectorUrl=${encodeURIComponent(mcp)}`,
    );
    expect(page).toContain('href="https://chatgpt.com/plugins"');
    expect(page).toContain(`data-copy="claude mcp add --transport http garmin ${mcp}"`);
    expect(page).toContain(`cursor://anysphere.cursor-deeplink/mcp/install?name=garmin&#38;config=${btoa(JSON.stringify({ url: mcp }))}`);
    expect(page).toContain("vscode:mcp/install?");
    // The page's script runs under its nonce; nothing inline besides it.
    expect(page).not.toMatch(/\son[a-z]+="/);
  });
});
