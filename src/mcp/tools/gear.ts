import { z } from "zod";
import { GarminError } from "../../garmin/client";
import { date, done, id, limit, offset, tool, ToolInputError, type AnyTool, type ToolContext } from "../define";

/** Gear (shoes, bikes, ...) and its link to activities. */

const GEAR = "/gear-service/gear";
const GEAR_V2 = "/gear-service/gear/v2";

const uuid = z
  .string()
  .trim()
  .regex(/^[0-9a-fA-F]{8}-?[0-9a-fA-F]{4}-?[0-9a-fA-F]{4}-?[0-9a-fA-F]{4}-?[0-9a-fA-F]{12}$/, "Not a gear UUID");
const legacyUuid = uuid.describe("Gear UUID as get_gear returns it (`uuid`, undashed)");
const v2Uuid = uuid.describe("Gear UUID as get_gear_list returns it (`uuid`, dashed). The undashed UUIDs from get_gear are not accepted.");
const upperKey = z.string().trim().toUpperCase().regex(/^[A-Z_]+$/, "Letters and underscores only");
const filled = z.string().trim().min(1);
const activityId = id("Activity id");

const isNotFound = (error: unknown): boolean => error instanceof GarminError && error.status === 404;

/** Garmin answers 404 for retired or removed gear; say so instead of a bare "not found". */
function explainMissingGear(error: unknown, action: string, hint = ""): unknown {
  return isNotFound(error) ? new ToolInputError(`${action}: gear not found (likely retired or removed).${hint}`) : error;
}

/** km to whole metres, minutes to whole seconds. Garmin reads 0 as "no threshold", so a value that rounds to 0 is refused. */
function threshold(value: number, factor: number, what: string): number {
  const scaled = Math.round(value * factor);
  if (scaled < 1) throw new ToolInputError(`${what} is too small: it would round to 0, which means no threshold.`);
  return scaled;
}

/** The default-gear endpoint names the activity type by its numeric typeId; a key in its place is answered 404. */
async function activityTypeId(garmin: ToolContext["garmin"], type: number | string): Promise<number> {
  if (typeof type === "number" || /^\d+$/.test(type)) return Number(type);
  const types = await garmin.get<Array<{ typeId?: number; typeKey?: string }> | null>("/activity-service/activity/activityTypes");
  const found = (types ?? []).find((entry) => entry.typeKey === type);
  if (found?.typeId === undefined) {
    throw new ToolInputError(`Unknown activity type "${type}". Use a typeKey or typeId from get_activity_types.`);
  }
  return found.typeId;
}

const activityTypes = (keys: string[]) =>
  keys.map((activityTypeKey) => ({ activityTypeKey, defaultGear: true, preferredGear: false }));

const defined = (values: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined));

export const gearTools: AnyTool[] = [
  tool({
    name: "get_gear",
    title: "Gear list (legacy)",
    description:
      "All gear of the account (shoes, bikes, ...) from the legacy endpoint, with the undashed uuid that get_gear_stats, get_gear_activities, add_gear_to_activity and set_gear_default expect. Notes are not included; use get_gear_list for the full records.",
    toolset: "gear",
    access: "read",
    core: true,
    input: {},
    async run(_a, ctx) {
      return ctx.garmin.get(`${GEAR}/filterGear`, { userProfilePk: ctx.user.profileId });
    },
  }),

  tool({
    name: "create_gear",
    title: "Add a piece of gear",
    description:
      "Create a new piece of gear, such as a pair of shoes, and return the created record. Optionally set a retirement threshold and the activity types it is the default gear for.",
    toolset: "gear",
    access: "write",
    input: {
      gear_type: upperKey.describe("Gear category in upper case, e.g. SHOES. Only SHOES is confirmed to work; other values such as BIKE are unverified."),
      brand: filled.describe("Brand or make, e.g. Saucony"),
      model: filled.describe("Model name, e.g. Endorphin Speed 4"),
      name: filled.describe("Nickname shown in Garmin Connect"),
      first_use_date: date("Date the gear was first used"),
      usage_type: upperKey
        .default("DISTANCE")
        .describe("How usage is tracked, in upper case: DISTANCE (confirmed) or TIME (unverified). Default DISTANCE."),
      max_usage_distance_km: z.number().positive().optional().describe("Retirement threshold in kilometres. Omit for none."),
      max_usage_duration_min: z.number().positive().optional().describe("Retirement threshold in minutes of use. Omit for none."),
      notes: z.string().default("").describe("Free-text note"),
      activity_type_keys: z
        .array(filled)
        .optional()
        .describe('Lower-case activity type keys, e.g. ["running"], that this gear becomes the default for'),
    },
    async run(a, { garmin }) {
      return garmin.post(GEAR_V2, {
        uuid: null,
        gearType: a.gear_type,
        brand: a.brand,
        model: a.model,
        name: a.name,
        firstUseDate: a.first_use_date,
        maxUsageDate: null,
        maxUsageDistanceMeters:
          a.max_usage_distance_km !== undefined ? threshold(a.max_usage_distance_km, 1000, "max_usage_distance_km") : 0,
        maxUsageDurationSeconds:
          a.max_usage_duration_min !== undefined ? threshold(a.max_usage_duration_min, 60, "max_usage_duration_min") : 0,
        usageType: a.usage_type,
        notes: a.notes,
        associatedActivityTypes: activityTypes(a.activity_type_keys ?? []),
      });
    },
  }),

  tool({
    name: "get_gear_stats",
    title: "Usage totals for a piece of gear",
    description:
      "Usage totals for one piece of gear, such as total distance (metres) and number of activities. Returns an empty object when Garmin has no stats for it (retired or removed gear).",
    toolset: "gear",
    access: "read",
    core: true,
    input: { gear_uuid: legacyUuid },
    async run(a, { garmin }) {
      try {
        return await garmin.get(`${GEAR}/stats/${a.gear_uuid}`);
      } catch (error) {
        if (isNotFound(error)) return {};
        throw error;
      }
    },
  }),

  tool({
    name: "get_gear_defaults",
    title: "Default gear per activity type",
    description: "Which gear is set as the default for each activity type.",
    toolset: "gear",
    access: "read",
    input: {},
    async run(_a, { garmin }) {
      return garmin.get(`${GEAR}/user/{profileId}/activityTypes`);
    },
  }),

  tool({
    name: "set_gear_default",
    title: "Set or clear default gear",
    description:
      "Make a piece of gear the default for an activity type, or remove it as the default. Garmin can also make it the default for sub-types of that type (hiking also set rucking), and each one is removed separately, so check get_gear_defaults afterwards. update_gear with activity_type_keys sets the defaults for several types at once.",
    toolset: "gear",
    access: "write",
    input: {
      activity_type: z
        .union([
          z.number().int().positive(),
          z.string().trim().toLowerCase().regex(/^([a-z][a-z0-9_]*|\d+)$/, "An activity type key or a numeric typeId"),
        ])
        .describe("Activity type: its key, e.g. running or cycling, or its numeric typeId (both from get_activity_types)"),
      gear_uuid: legacyUuid,
      default_gear: z.boolean().default(true).describe("true makes the gear the default; false removes it as the default"),
    },
    async run(a, { garmin }) {
      const path = `${GEAR}/${a.gear_uuid}/activityType/${await activityTypeId(garmin, a.activity_type)}`;
      try {
        const result = a.default_gear ? await garmin.put(`${path}/default/true`) : await garmin.delete(path);
        return (
          result ??
          done(
            a.default_gear
              ? `Gear ${a.gear_uuid} is now the default for ${a.activity_type}.`
              : `Gear ${a.gear_uuid} is no longer the default for ${a.activity_type}.`,
          )
        );
      } catch (error) {
        throw explainMissingGear(error, `Cannot set gear default for UUID ${a.gear_uuid}`);
      }
    },
  }),

  tool({
    name: "get_activity_gear",
    title: "Gear used in an activity",
    description: "The gear linked to one activity, with the undashed uuid needed by remove_gear_from_activity.",
    toolset: "gear",
    access: "read",
    core: true,
    input: { activity_id: activityId },
    async run(a, { garmin }) {
      return garmin.get(`${GEAR}/filterGear`, { activityId: a.activity_id });
    },
  }),

  tool({
    name: "get_gear_activities",
    title: "Activities done with a piece of gear",
    description:
      "The activities one piece of gear was used in. Returns an empty list when Garmin has none for it (retired or removed gear).",
    toolset: "gear",
    access: "read",
    input: {
      gear_uuid: legacyUuid,
      limit: limit(100, 1000, "Maximum number of activities to return"),
    },
    async run(a, { garmin }) {
      try {
        return await garmin.get(`/activitylist-service/activities/${a.gear_uuid}/gear`, { start: 0, limit: a.limit });
      } catch (error) {
        if (isNotFound(error)) return [];
        throw error;
      }
    },
  }),

  tool({
    name: "add_gear_to_activity",
    title: "Link gear to an activity",
    description: "Attach a piece of gear to an activity so the activity counts towards that gear's usage. Returns the linked gear.",
    toolset: "gear",
    access: "write",
    core: true,
    input: { gear_uuid: legacyUuid, activity_id: activityId },
    async run(a, { garmin }) {
      try {
        const result = await garmin.put(`${GEAR}/link/${a.gear_uuid}/activity/${a.activity_id}`);
        return result ?? done(`Linked gear ${a.gear_uuid} to activity ${a.activity_id}.`);
      } catch (error) {
        throw explainMissingGear(error, `Cannot add gear ${a.gear_uuid} to activity ${a.activity_id}`);
      }
    },
  }),

  tool({
    name: "remove_gear_from_activity",
    title: "Unlink gear from an activity",
    description:
      "Detach a piece of gear from an activity, so the activity no longer counts towards that gear's usage. The gear and the activity themselves are kept.",
    toolset: "gear",
    access: "delete",
    input: { gear_uuid: legacyUuid, activity_id: activityId },
    async run(a, { garmin }) {
      try {
        const result = await garmin.put(`${GEAR}/unlink/${a.gear_uuid}/activity/${a.activity_id}`);
        return result ?? done(`Unlinked gear ${a.gear_uuid} from activity ${a.activity_id}.`);
      } catch (error) {
        throw explainMissingGear(error, `Cannot remove gear ${a.gear_uuid} from activity ${a.activity_id}`);
      }
    },
  }),

  tool({
    name: "get_gear_list",
    title: "Gear list",
    description:
      "The account's gear as the Garmin web app lists it: full records including notes, status and retirement thresholds, with the dashed uuid that get_gear_details, update_gear, set_gear_status and delete_gear expect.",
    toolset: "gear",
    access: "read",
    input: {
      start: offset("Number of gear items to skip, for paging"),
      limit: limit(20, 200, "Maximum number of gear items to return"),
      gear_statuses: z
        .array(z.string().trim().toUpperCase().min(1))
        .optional()
        .describe('Only gear in these states, e.g. ["ACTIVE"] or ["RETIRED"]. Omit for all.'),
      gear_type: z.string().trim().toUpperCase().min(1).optional().describe("Only gear of this category, e.g. SHOES. Omit for all."),
      sort_order: z
        .string()
        .trim()
        .toUpperCase()
        .min(1)
        .optional()
        .describe("Sort key as the Garmin web app sends it, upper-cased. Omit for Garmin's default order."),
    },
    async run(a, { garmin }) {
      return garmin.get(`${GEAR_V2}/list`, {
        start: a.start,
        limit: a.limit,
        gearStatuses: a.gear_statuses,
        gearType: a.gear_type,
        sortOrder: a.sort_order,
      });
    },
  }),

  tool({
    name: "get_gear_details",
    title: "One piece of gear",
    description: "The full record of one piece of gear: names, type, first use, usage, retirement thresholds, notes and associated activity types.",
    toolset: "gear",
    access: "read",
    input: { gear_uuid: v2Uuid },
    async run(a, { garmin }) {
      return garmin.get(`${GEAR_V2}/${a.gear_uuid}`);
    },
  }),

  tool({
    name: "set_gear_status",
    title: "Retire or reactivate gear",
    description: "Mark a piece of gear as retired, or bring retired gear back into use. Its history is kept either way.",
    toolset: "gear",
    access: "write",
    input: {
      gear_uuid: v2Uuid,
      status: z.enum(["ACTIVE", "RETIRED"]).describe("RETIRED to retire the gear, ACTIVE to bring it back"),
    },
    async run(a, { garmin }) {
      const result = await garmin.put(`${GEAR_V2}/${a.gear_uuid}/status/${a.status}`);
      return result ?? done(`Gear ${a.gear_uuid} is now ${a.status}.`);
    },
  }),

  tool({
    name: "update_gear",
    title: "Edit a piece of gear",
    description:
      "Change fields of a piece of gear and return the updated record. Only the arguments given change. An empty notes string clears the note; a threshold of 0 removes it. Use set_gear_status to retire gear.",
    toolset: "gear",
    access: "write",
    input: {
      gear_uuid: v2Uuid,
      name: filled.optional().describe("New nickname"),
      brand: filled.optional().describe("New brand or make"),
      model: filled.optional().describe("New model name"),
      gear_type: upperKey.optional().describe("New gear category in upper case, e.g. SHOES"),
      first_use_date: date("New first-use date").optional().describe("New first-use date, YYYY-MM-DD"),
      usage_type: upperKey.optional().describe("How usage is tracked, in upper case, e.g. DISTANCE or TIME"),
      max_usage_distance_km: z.number().min(0).optional().describe("Retirement threshold in kilometres; 0 removes it"),
      max_usage_duration_min: z.number().min(0).optional().describe("Retirement threshold in minutes of use; 0 removes it"),
      notes: z.string().optional().describe("New note text; an empty string clears the note"),
      activity_type_keys: z
        .array(filled)
        .optional()
        .describe('Lower-case activity type keys, e.g. ["running"], this gear is the default for. Replaces the current list.'),
    },
    async run(a, { garmin }) {
      const changes = defined({
        name: a.name,
        brand: a.brand,
        model: a.model,
        gearType: a.gear_type,
        usageType: a.usage_type,
        firstUseDate: a.first_use_date,
        maxUsageDistanceMeters:
          a.max_usage_distance_km === undefined || a.max_usage_distance_km === 0
            ? a.max_usage_distance_km
            : threshold(a.max_usage_distance_km, 1000, "max_usage_distance_km"),
        maxUsageDurationSeconds:
          a.max_usage_duration_min === undefined || a.max_usage_duration_min === 0
            ? a.max_usage_duration_min
            : threshold(a.max_usage_duration_min, 60, "max_usage_duration_min"),
        notes: a.notes,
        associatedActivityTypes: a.activity_type_keys && activityTypes(a.activity_type_keys),
      });
      if (Object.keys(changes).length === 0) throw new ToolInputError("Nothing to change: pass at least one field besides gear_uuid.");

      // Garmin rejects partial bodies, so the whole current record goes back with the changes applied.
      const path = `${GEAR_V2}/${a.gear_uuid}`;
      const current = await garmin.get<Record<string, unknown>>(path);
      if (!current || typeof current !== "object" || Object.keys(current).length === 0) {
        throw new ToolInputError(`Gear ${a.gear_uuid} not found.`);
      }
      await garmin.put(path, { ...current, ...changes });
      return garmin.get(path);
    },
  }),

  tool({
    name: "delete_gear",
    title: "Delete a piece of gear",
    description:
      "Permanently remove a piece of gear from the account. To keep its history and only stop using it, use set_gear_status with RETIRED instead.",
    toolset: "gear",
    access: "delete",
    input: { gear_uuid: v2Uuid },
    async run(a, { garmin }) {
      const result = await garmin.delete(`${GEAR_V2}/${a.gear_uuid}`);
      return result ?? done(`Deleted gear ${a.gear_uuid}.`);
    },
  }),

  tool({
    name: "get_gear_types",
    title: "Gear categories",
    description: "Every gear category Garmin knows (shoes, bike, ...). Use it to find a valid gear type.",
    toolset: "gear",
    access: "read",
    input: {},
    async run(_a, { garmin }) {
      return garmin.get("/gear-service/gear/types");
    },
  }),

  tool({
    name: "get_user_gear_types",
    title: "Gear categories in use",
    description: "The gear categories this account actually has gear in (`activeGearTypes`).",
    toolset: "gear",
    access: "read",
    input: {},
    async run(_a, { garmin }) {
      return garmin.get(`${GEAR_V2}/user-gear-types`);
    },
  }),

  tool({
    name: "get_gear_make_models",
    title: "Gear make and model search",
    description: "Search Garmin's catalogue of gear makes and models, to find the exact brand and model names before creating or editing gear.",
    toolset: "gear",
    access: "read",
    input: { keywords: filled.describe("Words to search for, e.g. a brand or model name") },
    async run(a, { garmin }) {
      return garmin.get("/gear-service/gear/makemodels", { keywords: a.keywords });
    },
  }),

  tool({
    name: "get_activity_gear_v2",
    title: "Gear used in an activity (v2)",
    description: "The gear linked to one activity, as full records with dashed uuids. get_activity_gear is the legacy variant with undashed uuids.",
    toolset: "gear",
    access: "read",
    input: { activity_id: activityId },
    async run(a, { garmin }) {
      return garmin.get(`/gear-service/activity/v2/${a.activity_id}`);
    },
  }),
];
