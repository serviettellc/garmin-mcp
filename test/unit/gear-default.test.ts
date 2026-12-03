import { describe, expect, it } from "vitest";
import type { GarminRequest, GarminResult } from "../../src/garmin/account";
import { GarminClient } from "../../src/garmin/client";
import type { ToolContext } from "../../src/mcp/define";
import { gearTools } from "../../src/mcp/tools/gear";

/**
 * Garmin's default-gear endpoint takes the numeric activity typeId in its path.
 * A type key there ("HIKING") is answered 404, which used to read as "gear not found".
 */

const UUID = "9690c242217f47a3980f4563bb279065";
const TYPES = [
  { typeId: 1, typeKey: "running", parentTypeId: 17 },
  { typeId: 3, typeKey: "hiking", parentTypeId: 17 },
];

function harness() {
  const requests: GarminRequest[] = [];
  const account = {
    request: async (req: GarminRequest): Promise<GarminResult> => {
      requests.push(req);
      const body = req.path.endsWith("/activityTypes") ? TYPES : { uuid: UUID, activityTypePk: 3, defaultGear: true };
      return { ok: true, status: 200, contentType: "application/json", text: JSON.stringify(body) };
    },
  };
  const tool = gearTools.find((entry) => entry.name === "set_gear_default")!;
  const run = (args: Record<string, unknown>) =>
    tool.run(tool.schema.parse(args), { garmin: new GarminClient(account, tool.name) } as unknown as ToolContext);
  return { requests, run };
}

describe("set_gear_default", () => {
  it("resolves an activity type key to its typeId for the path", async () => {
    const { requests, run } = harness();
    await run({ activity_type: "HIKING", gear_uuid: UUID });
    expect(requests.map((req) => `${req.method} ${req.path}`)).toEqual([
      "GET /activity-service/activity/activityTypes",
      `PUT /gear-service/gear/${UUID}/activityType/3/default/true`,
    ]);
  });

  it("uses a numeric typeId as given and deletes to clear the default", async () => {
    const { requests, run } = harness();
    await run({ activity_type: 257, gear_uuid: UUID, default_gear: false });
    await run({ activity_type: "3", gear_uuid: UUID, default_gear: false });
    expect(requests.map((req) => `${req.method} ${req.path}`)).toEqual([
      `DELETE /gear-service/gear/${UUID}/activityType/257`,
      `DELETE /gear-service/gear/${UUID}/activityType/3`,
    ]);
  });

  it("refuses a type key Garmin does not have, before any change is sent", async () => {
    const { requests, run } = harness();
    await expect(run({ activity_type: "unicycling", gear_uuid: UUID })).rejects.toThrow(/Unknown activity type "unicycling"/);
    expect(requests.every((req) => req.method === "GET")).toBe(true);
  });
});
