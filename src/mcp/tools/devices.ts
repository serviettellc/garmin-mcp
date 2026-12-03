import { z } from "zod";
import { assertRange, date, done, id, tool, ToolInputError, type AnyTool } from "../define";

/** Devices, their settings, sensors and solar data. */

const SERVICE = "/device-service";
const DEVICE = "/device-service/deviceservice";
const DEVICES = "/device-service/deviceregistration/devices";
const MESSAGES = "/device-service/devicemessage/messages";
const MAX_ALARM_DEVICES = 7;

const deviceId = id("Device id (`deviceId` from get_devices)");

export const devicesTools: AnyTool[] = [
  tool({
    name: "get_devices",
    title: "Registered devices",
    description:
      "The Garmin devices registered to the account (watches, bike computers, scales, ...), with each one's deviceId, model and software version. Start here to find a device id.",
    toolset: "devices",
    access: "read",
    core: true,
    input: {},
    async run(_a, { garmin }) {
      return garmin.get(DEVICES);
    },
  }),

  tool({
    name: "get_device_settings",
    title: "Settings of a device",
    description: "The settings stored for one device: alarms, activity tracking options, display and format preferences.",
    toolset: "devices",
    access: "read",
    input: { device_id: deviceId },
    async run(a, { garmin }) {
      return garmin.get(`${DEVICE}/device-info/settings/${a.device_id}`);
    },
  }),

  tool({
    name: "get_primary_training_device",
    title: "Primary training device",
    description:
      "Which device Garmin treats as the primary training device and which as the primary wearable, plus the priority order of all devices.",
    toolset: "devices",
    access: "read",
    core: true,
    input: {},
    async run(_a, { garmin }) {
      return garmin.get("/web-gateway/device-info/primary-training-device");
    },
  }),

  tool({
    name: "get_device_solar_data",
    title: "Solar charging input of a device",
    description:
      "Solar intensity and battery gain readings for a solar-capable device. With only start_date it returns the detailed single-day view. For multi-day totals prefer get_device_solar_gain.",
    toolset: "devices",
    access: "read",
    input: {
      device_id: deviceId,
      start_date: date("First day"),
      end_date: date("Last day").optional().describe("Last day, YYYY-MM-DD. Omit for the single-day view of start_date."),
    },
    async run(a, { garmin }) {
      const end = a.end_date ?? a.start_date;
      assertRange(a.start_date, end);
      const data = await garmin.get<{ deviceSolarInput?: unknown }>(`/web-gateway/solar/${a.device_id}/${a.start_date}/${end}`, {
        singleDayView: a.end_date === undefined,
      });
      if (!data || data.deviceSolarInput === undefined) {
        throw new ToolInputError(`Garmin returned no solar input data for device ${a.device_id}. The device may not support solar charging.`);
      }
      return data.deviceSolarInput;
    },
  }),

  tool({
    name: "get_device_alarms",
    title: "Alarms on all devices",
    description: `The alarms configured on the account's devices, collected from each device's settings. Checks at most ${MAX_ALARM_DEVICES} devices per call and lists the ids of any it skipped.`,
    toolset: "devices",
    access: "read",
    input: {},
    async run(_a, { garmin }) {
      const devices = ((await garmin.get<Array<{ deviceId?: number | string }>>(DEVICES)) ?? []).filter(
        (device) => device.deviceId !== undefined && device.deviceId !== null,
      );
      const alarms: unknown[] = [];
      for (const device of devices.slice(0, MAX_ALARM_DEVICES)) {
        const settings = await garmin.get<{ alarms?: unknown }>(`${DEVICE}/device-info/settings/${device.deviceId}`);
        if (Array.isArray(settings?.alarms)) alarms.push(...settings.alarms);
      }
      const skipped = devices.slice(MAX_ALARM_DEVICES).map((device) => device.deviceId);
      return {
        alarms,
        devices_checked: devices.length - skipped.length,
        devices_total: devices.length,
        ...(skipped.length > 0 ? { skipped_device_ids: skipped, note: "Use get_device_settings for the skipped devices." } : {}),
      };
    },
  }),

  tool({
    name: "get_device_last_used",
    title: "Last synced device",
    description: "The device that synced with Garmin Connect most recently, with its userDeviceId and the time of that sync.",
    toolset: "devices",
    access: "read",
    core: true,
    input: {},
    async run(_a, { garmin }) {
      return garmin.get(`${DEVICE}/mylastused`);
    },
  }),

  tool({
    name: "push_workout_to_device",
    title: "Send a workout to a device",
    description:
      "Queue a workout from the workout library for transfer to a device; it arrives at the device's next sync. Without workout_id the most recent workout in the library is sent; without device_id the device that synced last is used.",
    toolset: "devices",
    access: "write",
    core: true,
    input: {
      workout_id: id("Workout id")
        .optional()
        .describe("Workout id (`workoutId` from the workout library). Defaults to the first workout Garmin lists."),
      device_id: deviceId.optional().describe("Device id (`deviceId` from get_devices). Defaults to the device that synced last."),
    },
    async run(a, { garmin }) {
      let device = a.device_id;
      if (device === undefined) {
        const last = await garmin.get<{ userDeviceId?: number | string }>(`${DEVICE}/mylastused`);
        if (last?.userDeviceId === undefined || last.userDeviceId === null) {
          throw new ToolInputError("Garmin reports no recently used device. Pass device_id (see get_devices).");
        }
        device = last.userDeviceId;
      }

      let workout = a.workout_id;
      if (workout === undefined) {
        const workouts = await garmin.get<Array<{ workoutId?: number | string }>>("/workout-service/workouts", { start: 0, limit: 1 });
        const first = workouts?.[0]?.workoutId;
        if (first === undefined || first === null) throw new ToolInputError("No workouts found to push.");
        workout = first;
      }
      const details = await garmin.get<{ workoutName?: string }>(`/workout-service/workout/${workout}`);

      const result = await garmin.post(MESSAGES, [
        {
          deviceId: Number(device),
          messageUrl: `workout-service/workout/FIT/${workout}`,
          messageType: "workouts",
          groupName: null,
          messageName: details?.workoutName,
          priority: 1,
          fileType: "FIT",
          metaDataId: Number(workout),
        },
      ]);
      return result ?? done(`Queued workout ${workout} for device ${device}.`);
    },
  }),

  tool({
    name: "get_all_devices",
    title: "All devices, including inactive",
    description: "Every device registered to the account, including ones that are no longer active.",
    toolset: "devices",
    access: "read",
    input: {},
    async run(_a, { garmin }) {
      return garmin.get(`${DEVICES}/all/{displayName}`);
    },
  }),

  tool({
    name: "get_historical_devices",
    title: "Previously registered devices",
    description: "Devices that were registered to the account in the past.",
    toolset: "devices",
    access: "read",
    input: {},
    async run(_a, { garmin }) {
      return garmin.get(`${DEVICES}/historical`);
    },
  }),

  tool({
    name: "get_active_devices",
    title: "Active devices",
    description: "Device information for the devices that are currently active on the account.",
    toolset: "devices",
    access: "read",
    input: {},
    async run(_a, { garmin }) {
      return garmin.get(`${DEVICE}/device-info/active/{displayName}`);
    },
  }),

  tool({
    name: "get_user_device",
    title: "Registration record of a device",
    description: "One device's registration record, including the times of its last upload and download.",
    toolset: "devices",
    access: "read",
    input: { device_id: deviceId },
    async run(a, { garmin }) {
      return garmin.get(`${DEVICE}/user-device/${a.device_id}`);
    },
  }),

  tool({
    name: "get_device_app_info",
    title: "Device type and software",
    description: "The device type and software information of one device.",
    toolset: "devices",
    access: "read",
    input: { device_id: deviceId },
    async run(a, { garmin }) {
      return garmin.get(`${DEVICE}/app-info/device/${a.device_id}`);
    },
  }),

  tool({
    name: "get_sensors",
    title: "Paired sensors",
    description: "External sensors paired with the account's devices, such as heart rate straps and power meters.",
    toolset: "devices",
    access: "read",
    input: {},
    async run(_a, { garmin }) {
      return garmin.get(`${SERVICE}/sensors`);
    },
  }),

  tool({
    name: "get_device_messages",
    title: "Pending device messages",
    description:
      "The queue of items waiting to be delivered to devices at their next sync: software updates, pushed workouts and similar. Use it to check whether a pushed workout is still pending.",
    toolset: "devices",
    access: "read",
    input: {},
    async run(_a, { garmin }) {
      return garmin.get(MESSAGES);
    },
  }),

  tool({
    name: "get_device_displayed_activities",
    title: "Activity profiles shown on a device",
    description: "Which activity profiles are shown on one device.",
    toolset: "devices",
    access: "read",
    input: { device_id: deviceId },
    async run(a, { garmin }) {
      return garmin.get(`/devicesettings-service/device/displayed-activities/${a.device_id}`);
    },
  }),

  tool({
    name: "update_device_settings",
    title: "Change device settings",
    description:
      "Write a partial settings object to one device, for example alarms or activity tracking options. Start from get_device_settings, send only the keys that change, and read the settings back afterwards to confirm.",
    toolset: "devices",
    access: "write",
    input: {
      device_id: deviceId,
      settings: z
        .record(z.string(), z.unknown())
        .refine((value) => Object.keys(value).length > 0, "settings must not be empty")
        .describe('Only the settings to change, shaped as in get_device_settings, e.g. {"activityTracking": {"moveAlertEnabled": true}}'),
    },
    async run(a, { garmin }) {
      const result = await garmin.put(`${DEVICE}/device-info/settings/${a.device_id}`, a.settings);
      return result ?? done(`Updated settings of device ${a.device_id}.`);
    },
  }),

  tool({
    name: "get_device_solar_gain",
    title: "Daily solar gain of a device",
    description: "Daily solar charging gain of a solar-capable device between two dates.",
    toolset: "devices",
    access: "read",
    input: { device_id: deviceId, start_date: date("First day"), end_date: date("Last day") },
    async run(a, { garmin }) {
      assertRange(a.start_date, a.end_date);
      return garmin.get(`${SERVICE}/devicemonitoring/solargain/${a.device_id}/${a.start_date}/${a.end_date}`);
    },
  }),

  tool({
    name: "send_scheduled_workouts_to_devices",
    title: "Send scheduled workouts to devices",
    description: "Queue every workout scheduled on the calendar for transfer to the account's devices at their next sync.",
    toolset: "devices",
    access: "write",
    input: {},
    async run(_a, { garmin }) {
      const result = await garmin.put("/workout-service/schedule/sendtodevices");
      return result ?? done("Queued all scheduled workouts for the user's devices.");
    },
  }),
];
