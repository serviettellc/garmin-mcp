import { z } from "zod";
import { date, done, id, tool, type AnyTool } from "../define";

/** The user's profile, account settings and device roles. */

const USER_SETTINGS = "/userprofile-service/userprofile/user-settings";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const profileTools: AnyTool[] = [
  tool({
    name: "get_account_overview",
    title: "Account overview",
    description:
      "Who is signed in: full name, display name, profile id, time zone and measurement system (metric or statute). Use it to learn the user's units and local time before reading other data.",
    toolset: "profile",
    access: "read",
    core: true,
    input: {},
    async run(_a, ctx) {
      const [settings, timeZone] = await Promise.all([
        ctx.garmin.get<{ userData?: { measurementSystem?: string } }>(USER_SETTINGS),
        ctx.timeZone(),
      ]);
      return {
        full_name: ctx.user.fullName,
        display_name: ctx.user.displayName,
        profile_id: ctx.user.profileId,
        time_zone: timeZone,
        unit_system: settings?.userData?.measurementSystem,
      };
    },
  }),

  tool({
    name: "get_user_profile",
    title: "User settings",
    description:
      "The user's settings: personal data (birth date, gender, height in centimetres, weight in grams, VO2 max, thresholds), measurement system, time and number formats, and usual sleep and wake times.",
    toolset: "profile",
    access: "read",
    core: true,
    input: {},
    async run(_a, { garmin }) {
      return garmin.get(USER_SETTINGS);
    },
  }),

  tool({
    name: "get_userprofile_settings",
    title: "Profile preferences",
    description: "The profile's preferences: display name, locale, preferred formats and similar account-level options.",
    toolset: "profile",
    access: "read",
    core: true,
    input: {},
    async run(_a, { garmin }) {
      return garmin.get("/userprofile-service/userprofile/settings");
    },
  }),

  tool({
    name: "update_user_settings",
    title: "Change user settings",
    description:
      "Change user settings such as units, formats, sleep times or personal data. The given keys are laid over the current settings from get_user_profile and the whole object is written back, so only they change; nested objects such as userData are merged one level deep. Setting userData.weight (grams) also makes Garmin record a weigh-in for now; to log a weight use add_weigh_in instead.",
    toolset: "profile",
    access: "write",
    input: {
      settings: z
        .record(z.string(), z.unknown())
        .refine((value) => Object.keys(value).length > 0, "settings must not be empty")
        .describe('Only the settings to change, shaped as in get_user_profile, e.g. {"userData": {"measurementSystem": "metric"}}'),
    },
    async run(a, { garmin }) {
      const current = await garmin.get<unknown>(USER_SETTINGS);
      const payload: Record<string, unknown> = isRecord(current) ? { ...current } : {};
      for (const [key, value] of Object.entries(a.settings)) {
        const existing = payload[key];
        payload[key] = isRecord(value) && isRecord(existing) ? { ...existing, ...value } : value;
      }
      // Garmin logs a weigh-in whenever userData.weight is present in the write, changed or
      // not, and leaves the stored weight alone when it is absent. So it only goes back
      // when the caller is actually setting it.
      const asked = a.settings.userData;
      if (isRecord(payload.userData) && !(isRecord(asked) && "weight" in asked)) {
        const { weight: _weight, ...rest } = payload.userData;
        payload.userData = rest;
      }
      const result = await garmin.put(USER_SETTINGS, payload);
      return result ?? done(`Updated user settings: ${Object.keys(a.settings).sort().join(", ")}.`);
    },
  }),

  tool({
    name: "set_primary_training_device",
    title: "Set the primary training device",
    description:
      "Choose which device Garmin treats as the primary training device, the source of training status and related metrics. Check the result with get_primary_training_device.",
    toolset: "profile",
    access: "write",
    input: { device_id: id("Device id (`deviceId` from get_devices)") },
    async run(a, { garmin }) {
      const result = await garmin.put(`${USER_SETTINGS}/primary-training-device`, { deviceId: Number(a.device_id) });
      return result ?? done(`Device ${a.device_id} is now the primary training device.`);
    },
  }),

  tool({
    name: "set_primary_activity_tracker",
    title: "Set the primary wearable",
    description:
      "Choose which device is the primary wearable (primary activity tracker), the source of daily health metrics such as steps, stress and sleep. The primary training device is a separate setting and stays unchanged.",
    toolset: "profile",
    access: "write",
    input: { device_id: id("Device id (`deviceId` from get_devices)") },
    async run(a, { garmin }) {
      const result = await garmin.put(`/device-service/deviceservice/device-info/${a.device_id}/primary-activity-tracker`);
      return result ?? done(`Device ${a.device_id} is now the primary wearable.`);
    },
  }),

  tool({
    name: "request_reload",
    title: "Reload an archived day",
    description:
      "Ask Garmin to restore the detailed data of one day. Garmin archives older days, so use this when a past date comes back empty or without detail, then read that day again a little later.",
    toolset: "profile",
    access: "write",
    input: {
      date: date("Day whose data to reload"),
      device_id: id("Device id")
        .optional()
        .describe("Limit the reload to one device (`deviceId` from get_devices). Omit to reload the whole day."),
    },
    async run(a, { garmin }) {
      const device = a.device_id !== undefined ? `/${a.device_id}` : "";
      const result = await garmin.post(`/wellness-service/wellness/epoch/request/${a.date}${device}`);
      return result ?? done(`Requested a reload of ${a.date}.`);
    },
  }),

  tool({
    name: "get_personal_information",
    title: "Personal information",
    description:
      "Personal details of the user: userInfo (birth date, gender, locale, time zone, country), and optionally the biometric profile (height, weight, thresholds) and VO2 max.",
    toolset: "profile",
    access: "read",
    input: {
      include_biometric: z.boolean().default(true).describe("Include the biometric profile"),
      include_vo2max: z.boolean().default(true).describe("Include VO2 max values"),
    },
    async run(a, { garmin }) {
      return garmin.get("/userprofile-service/userprofile/personal-information/{displayName}", {
        includeBiometric: a.include_biometric,
        includeVO2Max: a.include_vo2max,
      });
    },
  }),

  tool({
    name: "get_user_profile_base",
    title: "Base profile record",
    description: "The account's base profile record: names, birth date, account creation date and similar identity fields.",
    toolset: "profile",
    access: "read",
    input: {},
    async run(_a, { garmin }) {
      return garmin.get("/userprofile-service/userprofile/userProfileBase");
    },
  }),

  tool({
    name: "get_privacy_settings",
    title: "Privacy settings",
    description: "Who can see the account's activities, profile and wellness data.",
    toolset: "profile",
    access: "read",
    input: {},
    async run(_a, { garmin }) {
      return garmin.get("/privacysettings-service/privacy-settings");
    },
  }),

  tool({
    name: "get_usage_indicators",
    title: "Supported features",
    description:
      "Which features the account's devices and data support. Use it to decide which metrics are worth requesting for this user before asking for data that may not exist.",
    toolset: "profile",
    access: "read",
    input: {},
    async run(_a, { garmin }) {
      return garmin.get("/web-gateway/snapshot/usageIndicators");
    },
  }),
];
