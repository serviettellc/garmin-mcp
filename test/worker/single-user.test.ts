import { env as testEnv } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { PROFILE } from "./helpers";
import { Browser, garmin, linkGarmin, pairingCode, runHelper, useFreshWorld } from "./harness";

useFreshWorld();
const mutable = testEnv as unknown as Record<string, unknown>;
afterEach(() => delete mutable.SINGLE_USER);

describe("single-user mode", () => {
  it("accepts the first Garmin account to link and refuses every other", async () => {
    mutable.SINGLE_USER = "true";
    await linkGarmin(new Browser());
    // The owner can link again.
    await linkGarmin(new Browser());

    garmin.profile({ ...PROFILE, profileId: 9001, displayName: "someone-else" });
    const refused = await runHelper(await pairingCode(new Browser()));
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ error: "private_server" });
  });

  it("serves anyone without it", async () => {
    await linkGarmin(new Browser());
    garmin.profile({ ...PROFILE, profileId: 9001, displayName: "someone-else" });
    expect((await runHelper(await pairingCode(new Browser()))).status).toBe(200);
  });
});
