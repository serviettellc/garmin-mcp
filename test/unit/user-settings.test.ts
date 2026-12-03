import { describe, expect, it } from "vitest";
import type { GarminRequest, GarminResult } from "../../src/garmin/account";
import { GarminClient } from "../../src/garmin/client";
import type { ToolContext } from "../../src/mcp/define";
import { profileTools } from "../../src/mcp/tools/profile";

/**
 * Seen on a live account: writing the settings object back with userData.weight in it
 * makes Garmin record a new weigh-in every time, even when nothing changed. Leaving
 * the field out keeps the stored weight and records nothing.
 */

const CURRENT = {
  id: 1,
  userData: { weight: 78471, height: 188, handedness: "RIGHT", measurementSystem: "statute_us" },
  userSleep: { sleepTime: 79200, wakeTime: 25200 },
};

function harness() {
  const requests: GarminRequest[] = [];
  const account = {
    request: async (req: GarminRequest): Promise<GarminResult> => {
      requests.push(req);
      return req.method === "GET"
        ? { ok: true, status: 200, contentType: "application/json", text: JSON.stringify(CURRENT) }
        : { ok: true, status: 204, contentType: "", text: "" };
    },
  };
  const tool = profileTools.find((entry) => entry.name === "update_user_settings")!;
  const run = (settings: Record<string, unknown>) =>
    tool.run(tool.schema.parse({ settings }), { garmin: new GarminClient(account, tool.name) } as unknown as ToolContext);
  const written = () => requests.find((req) => req.method === "PUT")!.json as typeof CURRENT;
  return { run, written };
}

describe("update_user_settings", () => {
  it("writes the whole object back without the weight when the weight is not being changed", async () => {
    const { run, written } = harness();
    await run({ userData: { measurementSystem: "metric" } });
    expect(written().userData).toEqual({ height: 188, handedness: "RIGHT", measurementSystem: "metric" });
    expect(written().userSleep).toEqual(CURRENT.userSleep);
  });

  it("also leaves the weight out when only another part of the settings changes", async () => {
    const { run, written } = harness();
    await run({ userSleep: { sleepTime: 82800 } });
    expect("weight" in written().userData).toBe(false);
    expect(written().userSleep).toEqual({ sleepTime: 82800, wakeTime: 25200 });
  });

  it("sends the weight when the caller sets it", async () => {
    const { run, written } = harness();
    await run({ userData: { weight: 80000 } });
    expect(written().userData.weight).toBe(80000);
    expect(written().userData.height).toBe(188);
  });
});
