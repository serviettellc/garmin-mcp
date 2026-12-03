import { z } from "zod";
import { GarminError, type Query } from "../../garmin/client";
import {
  assertRange,
  date,
  dateOrToday,
  decodeBase64,
  done,
  id,
  limit,
  offset,
  tool,
  ToolInputError,
  type AnyTool,
  type ToolContext,
} from "../define";

/** Activities: listing, search, details, files, uploads and edits. */

const ACTIVITY = "/activity-service/activity";
const ACTIVITY_LIST = "/activitylist-service/activities";
const SEARCH = `${ACTIVITY_LIST}/search/activities`;
const FITNESS_STATS = "/fitnessstats-service/activity";
const UPLOAD = "/upload-service/upload";

/** Activity list items run to several KB each; this lets a page of about 20 through unsampled. Also the most an inlined file may take. */
const MAX_CHARS = 120_000;
/** Per-sample series and GPS tracks. */
const SERIES_CHARS = 100_000;

const EXPORTS = {
  original: { path: "/download-service/files/activity", extension: "zip" },
  tcx: { path: "/download-service/export/tcx/activity", extension: "tcx" },
  gpx: { path: "/download-service/export/gpx/activity", extension: "gpx" },
  kml: { path: "/download-service/export/kml/activity", extension: "kml" },
  csv: { path: "/download-service/export/csv/activity", extension: "csv" },
} as const;

const IMPORT_HEADERS = { NK: "NT", origin: "https://sso.garmin.com", "User-Agent": "GCM-iOS-5.7.2.1" };

const activityId = id("activityId of the activity, as listed by get_activities");
const activityType = z
  .string()
  .min(1)
  .optional()
  .describe("Only this activity type key, e.g. running, cycling, swimming, hiking, walking, fitness_equipment, multi_sport, other (typeKey from get_activity_types)");
const activitySubType = z
  .string()
  .min(1)
  .optional()
  .describe("Narrow activity_type further to one of its sub-type keys, e.g. trail_running. Ignored without activity_type.");
const sortOrder = z.enum(["asc", "desc"]).optional().describe("asc for oldest first, desc for newest first (Garmin's default)");
const start = offset("Number of activities to skip, for paging; 0 starts at the first match");
const pageSize = limit(20, 100, "Number of activities to return. Items are large: about 20 fit in one result, more are sampled");
const maxChartSize = z
  .number()
  .int()
  .min(1)
  .max(2000)
  .default(200)
  .describe("Most samples to return per series; Garmin downsamples a longer recording to this many (1-2000, default 200)");
const maxPolylineSize = z.number().int().min(0).max(4000).default(100).describe("Most GPS track points to return (0-4000, default 100)");
const payloadObject = (what: string) => z.record(z.string(), z.unknown()).describe(what);

const activityFile = {
  filename: z
    .string()
    .regex(/^[^\\/]+\.(fit|gpx|tcx)$/i, "Must be a file name ending in .fit, .gpx or .tcx")
    .describe("File name with its extension: .fit, .gpx or .tcx"),
  content_base64: z
    .string()
    .min(1)
    .optional()
    .describe("File content, base64-encoded. Required for FIT (binary); also accepted for GPX and TCX."),
  content_text: z
    .string()
    .min(1)
    .optional()
    .describe("File content as plain text, for GPX or TCX (both are XML). Pass this or content_base64, not both."),
};

async function sendActivityFile(
  garmin: ToolContext["garmin"],
  a: { filename: string; content_base64?: string; content_text?: string },
  asImport: boolean,
): Promise<unknown> {
  const extension = a.filename.split(".").pop()!.toLowerCase();
  if ((a.content_base64 === undefined) === (a.content_text === undefined)) {
    throw new ToolInputError("Pass exactly one of content_base64 or content_text.");
  }
  if (a.content_text !== undefined && extension === "fit") {
    throw new ToolInputError("FIT files are binary: pass the file as content_base64.");
  }
  const data = a.content_text !== undefined ? new TextEncoder().encode(a.content_text) : decodeBase64(a.content_base64!);
  if (data.byteLength === 0) throw new ToolInputError("The file content is empty.");
  try {
    return asImport
      ? await garmin.upload(
          `${UPLOAD}/${extension}`,
          { filename: a.filename, data, contentType: "application/octet-stream" },
          { headers: IMPORT_HEADERS },
        )
      : await garmin.upload(UPLOAD, { filename: a.filename, data });
  } catch (error) {
    if (error instanceof GarminError && error.status === 409) {
      throw new ToolInputError(`Activity already exists in Garmin Connect (duplicate): ${a.filename}`);
    }
    throw error;
  }
}

/** The partial update every activity edit uses: only the fields sent are changed. */
async function putActivity(
  garmin: ToolContext["garmin"],
  activity: number | string,
  fields: Record<string, unknown>,
  message: string,
): Promise<unknown> {
  const result = await garmin.put(`${ACTIVITY}/${activity}`, { ...fields, activityId: String(activity) });
  return result ?? done(message);
}

export const activitiesTools: AnyTool[] = [
  tool({
    name: "count_activities",
    title: "Total number of activities",
    description: "How many activities the account holds in total. Use it to size paging through get_activities.",
    toolset: "activities",
    access: "read",
    input: {},
    async run(_a, { garmin }) {
      const data = await garmin.get<{ totalCount?: number }>(`${ACTIVITY_LIST}/count`);
      if (typeof data?.totalCount !== "number") throw new GarminError("Garmin returned no activity count.", 0, "http_error");
      return { totalCount: data.totalCount };
    },
  }),

  tool({
    name: "get_activities",
    title: "Recent activities",
    description:
      "A page of the user's activities, newest first, optionally limited to one activity type. Each item is a full summary: activityId, name, type, start time, distance (m), duration (s), speed (m/s), heart rate, calories and training effect. Page with start and limit.",
    toolset: "activities",
    access: "read",
    core: true,
    maxChars: MAX_CHARS,
    input: {
      start: offset("Number of activities to skip, for paging; 0 is the most recent"),
      limit: pageSize,
      activity_type: activityType,
      activity_sub_type: activitySubType,
    },
    async run(a, { garmin }) {
      const activities = await garmin.get(SEARCH, {
        start: a.start,
        limit: a.limit,
        activityType: a.activity_type,
        activitySubType: a.activity_type ? a.activity_sub_type : undefined,
      });
      return activities ?? [];
    },
  }),

  tool({
    name: "get_activities_by_date",
    title: "Activities in a date range",
    description:
      "Activities that started between two dates, newest first unless sort_order is asc, optionally limited to one activity type. Returns one page of full activity summaries; when exactly `limit` items come back there may be more, so call again with start raised by limit.",
    toolset: "activities",
    access: "read",
    core: true,
    maxChars: MAX_CHARS,
    input: {
      start_date: date("First day"),
      end_date: date("Last day").optional().describe("Last day, YYYY-MM-DD. Omit for everything from start_date onwards."),
      activity_type: activityType,
      sort_order: sortOrder,
      start,
      limit: pageSize,
    },
    async run(a, { garmin }) {
      if (a.end_date) assertRange(a.start_date, a.end_date);
      const activities = await garmin.get(SEARCH, {
        startDate: a.start_date,
        start: a.start,
        limit: a.limit,
        endDate: a.end_date,
        activityType: a.activity_type,
        sortOrder: a.sort_order,
      });
      return activities ?? [];
    },
  }),

  tool({
    name: "search_activities",
    title: "Search activities",
    description:
      "Search the user's activities with the full filter set of Garmin Connect's activity list: free text, type, dates, favourites, event type, and distance, duration or elevation ranges, with a choice of sort field. Returns one page of full activity summaries; page with start and limit.",
    toolset: "activities",
    access: "read",
    maxChars: MAX_CHARS,
    input: {
      start,
      limit: pageSize,
      search: z.string().min(1).optional().describe("Free text to look for, e.g. part of an activity name"),
      activity_type: activityType,
      activity_sub_type: activitySubType,
      start_date: date("Earliest day").optional().describe("Earliest day, YYYY-MM-DD"),
      end_date: date("Latest day").optional().describe("Latest day, YYYY-MM-DD"),
      favorite: z.boolean().optional().describe("Set true to return only favourite activities; false is the same as leaving it out"),
      event_type: z.string().min(1).optional().describe("Event type key, e.g. race or training (typeKey from get_activity_event_types)"),
      exclude_children: z.boolean().optional().describe("Leave out the individual legs of multisport activities"),
      min_distance: z.number().min(0).optional().describe("Shortest distance, metres"),
      max_distance: z.number().min(0).optional().describe("Longest distance, metres"),
      min_duration: z.number().min(0).optional().describe("Shortest duration, seconds"),
      max_duration: z.number().min(0).optional().describe("Longest duration, seconds"),
      min_elevation: z.number().optional().describe("Least elevation gain, as Garmin's activity list filters it"),
      max_elevation: z.number().optional().describe("Most elevation gain, as Garmin's activity list filters it"),
      sort_by: z
        .string()
        .regex(/^[A-Za-z][A-Za-z0-9]*$/, "Letters and digits only")
        .optional()
        .describe("Field to sort by, named as Garmin Connect's activity list names it; the default is startLocal (start time)"),
      sort_order: sortOrder,
      extra_filters: z
        .record(
          z.string().regex(/^[A-Za-z][A-Za-z0-9]*$/, "Filter names are letters and digits only"),
          z.union([z.string(), z.number(), z.boolean()]),
        )
        .optional()
        .describe("Any other query parameter of Garmin's activity search, by its exact camelCase name. The named arguments win over a duplicate here."),
    },
    async run(a, { garmin }) {
      if (a.start_date && a.end_date) assertRange(a.start_date, a.end_date);
      const query: Query = {
        start: a.start,
        limit: a.limit,
        search: a.search,
        activityType: a.activity_type,
        activitySubType: a.activity_sub_type,
        startDate: a.start_date,
        endDate: a.end_date,
        favorite: a.favorite ? 1 : undefined,
        eventType: a.event_type,
        excludeChildren: a.exclude_children,
        minDistance: a.min_distance,
        maxDistance: a.max_distance,
        minDuration: a.min_duration,
        maxDuration: a.max_duration,
        minElevation: a.min_elevation,
        maxElevation: a.max_elevation,
        sortBy: a.sort_by,
        sortOrder: a.sort_order,
      };
      for (const [key, value] of Object.entries(a.extra_filters ?? {})) {
        if (query[key] === undefined) query[key] = value;
      }
      return garmin.get(SEARCH, query);
    },
  }),

  tool({
    name: "get_last_activity",
    title: "Most recent activity",
    description: "The summary of the user's latest activity: activityId, name, type, start time, distance (m), duration (s), heart rate and calories.",
    toolset: "activities",
    access: "read",
    core: true,
    input: {},
    async run(_a, { garmin }) {
      const data = await garmin.get(SEARCH, { start: 0, limit: 1 });
      const list: unknown[] = Array.isArray(data) ? data : Array.isArray(data?.activityList) ? data.activityList : [];
      return list[list.length - 1] ?? null;
    },
  }),

  tool({
    name: "get_activities_fordate",
    title: "Activities and heart rate for one day",
    description:
      "The activities recorded on one day together with that day's all-day heart-rate samples, as the mobile app's day view loads them. For the activities alone, get_activities_by_date is lighter.",
    toolset: "activities",
    access: "read",
    input: { date: dateOrToday() },
    async run(a, ctx) {
      return ctx.garmin.get(`/mobile-gateway/heartRate/forDate/${a.date ?? (await ctx.today())}`);
    },
  }),

  tool({
    name: "get_favorite_activities",
    title: "Favourite activities",
    description: "Activities the user has marked as favourite (activityList), newest first.",
    toolset: "activities",
    access: "read",
    maxChars: MAX_CHARS,
    input: { limit: limit(5, 50, "Number of favourite activities to return") },
    async run(a, { garmin }) {
      return garmin.get(`${ACTIVITY_LIST}/favorite/{displayName}`, { limit: a.limit });
    },
  }),

  tool({
    name: "get_activity",
    title: "Activity summary",
    description:
      "The full summary of one activity: type, start time, distance (m), duration (s), speed (m/s), elevation, heart rate, power, calories, training effect, plus device, privacy and photo metadata. Start here for questions about a single activity.",
    toolset: "activities",
    access: "read",
    core: true,
    input: { activity_id: activityId },
    async run(a, { garmin }) {
      return garmin.get(`${ACTIVITY}/${a.activity_id}`);
    },
  }),

  tool({
    name: "get_activity_details",
    title: "Activity chart series",
    description:
      "The recorded series of an activity over time (heart rate, speed, elevation, cadence, power, position, ...) plus a GPS track, for analysing pacing or drift. Each sample's `metrics` array is positional: match positions to metricDescriptors[].metricsIndex to find each key and unit.",
    toolset: "activities",
    access: "read",
    core: true,
    maxChars: SERIES_CHARS,
    input: { activity_id: activityId, max_chart_size: maxChartSize, max_polyline_size: maxPolylineSize },
    async run(a, { garmin }) {
      return garmin.get(`${ACTIVITY}/${a.activity_id}/details`, {
        maxChartSize: a.max_chart_size,
        maxPolylineSize: a.max_polyline_size,
      });
    },
  }),

  tool({
    name: "get_activity_splits",
    title: "Activity splits",
    description:
      "The laps of an activity (lapDTOs): distance (m), duration (s), speed (m/s), heart rate, elevation, cadence and power for each one. Use for per-kilometre or per-lap pacing.",
    toolset: "activities",
    access: "read",
    core: true,
    input: { activity_id: activityId },
    async run(a, { garmin }) {
      return garmin.get(`${ACTIVITY}/${a.activity_id}/splits`);
    },
  }),

  tool({
    name: "get_activity_typed_splits",
    title: "Activity splits by type",
    description:
      "Splits of an activity labelled by type (run, walk, rest, climbing routes, ...). Similar to get_activity_splits, with more detail for some sports such as bouldering.",
    toolset: "activities",
    access: "read",
    input: { activity_id: activityId },
    async run(a, { garmin }) {
      return garmin.get(`${ACTIVITY}/${a.activity_id}/typedsplits`);
    },
  }),

  tool({
    name: "get_activity_split_summaries",
    title: "Activity split summaries",
    description: "Totals per split type for an activity, e.g. time and distance spent running versus walking, or in active versus rest intervals.",
    toolset: "activities",
    access: "read",
    input: { activity_id: activityId },
    async run(a, { garmin }) {
      return garmin.get(`${ACTIVITY}/${a.activity_id}/split_summaries`);
    },
  }),

  tool({
    name: "get_activity_laps",
    title: "Activity laps",
    description: "The laps of an activity (lapDTOs) from Garmin's laps endpoint, with distance (m), duration (s), speed (m/s) and heart rate per lap.",
    toolset: "activities",
    access: "read",
    input: { activity_id: activityId },
    async run(a, { garmin }) {
      return garmin.get(`${ACTIVITY}/${a.activity_id}/laps`);
    },
  }),

  tool({
    name: "get_activity_hr_in_timezones",
    title: "Heart-rate zones of an activity",
    description: "Time spent in each heart-rate zone during an activity, in seconds, with the lower bound of each zone in bpm.",
    toolset: "activities",
    access: "read",
    core: true,
    input: { activity_id: activityId },
    async run(a, { garmin }) {
      return garmin.get(`${ACTIVITY}/${a.activity_id}/hrTimeInZones`);
    },
  }),

  tool({
    name: "get_activity_power_in_timezones",
    title: "Power zones of an activity",
    description: "Time spent in each power zone during an activity, in seconds, with the lower bound of each zone in watts. Only for activities recorded with power.",
    toolset: "activities",
    access: "read",
    input: { activity_id: activityId },
    async run(a, { garmin }) {
      return garmin.get(`${ACTIVITY}/${a.activity_id}/powerTimeInZones`);
    },
  }),

  tool({
    name: "get_activity_weather",
    title: "Weather during an activity",
    description:
      "The weather Garmin stored for an activity: temperature, apparent temperature, dew point, humidity, wind speed and direction, and conditions. Garmin reports these temperatures in °F and wind speed in mph.",
    toolset: "activities",
    access: "read",
    core: true,
    input: { activity_id: activityId },
    async run(a, { garmin }) {
      return garmin.get(`${ACTIVITY}/${a.activity_id}/weather`);
    },
  }),

  tool({
    name: "get_activity_exercise_sets",
    title: "Exercise sets of a strength activity",
    description:
      "The sets of a strength activity: exercise category and name, repetitions, weight (grams), duration and start time of each set, including rest sets.",
    toolset: "activities",
    access: "read",
    core: true,
    input: { activity_id: activityId },
    async run(a, { garmin }) {
      return garmin.get(`${ACTIVITY}/${a.activity_id}/exerciseSets`);
    },
  }),

  tool({
    name: "get_activity_rounds",
    title: "Rounds of an activity",
    description: "The rounds of a round-based activity (HIIT, boxing, ...) with the exercise sets inside each round.",
    toolset: "activities",
    access: "read",
    input: { activity_id: activityId },
    async run(a, { garmin }) {
      return garmin.get(`${ACTIVITY}/${a.activity_id}/rounds`);
    },
  }),

  tool({
    name: "get_activity_step_details",
    title: "Workout steps of an activity",
    description: "Per-step results of an activity that followed a structured workout: what each workout step asked for and what was done.",
    toolset: "activities",
    access: "read",
    input: { activity_id: activityId },
    async run(a, { garmin }) {
      return garmin.get(`${ACTIVITY}/${a.activity_id}/stepdetails`);
    },
  }),

  tool({
    name: "get_activity_jump_details",
    title: "Jumps of an activity",
    description: "Jump data of an activity such as jump rope. Empty when the activity recorded no jumps.",
    toolset: "activities",
    access: "read",
    input: { activity_id: activityId },
    async run(a, { garmin }) {
      return garmin.get(`${ACTIVITY}/${a.activity_id}/jumpDetails`);
    },
  }),

  tool({
    name: "get_activity_subsecond_details",
    title: "Sub-second samples of an activity",
    description:
      "Sub-second sample series of an activity. Only available when get_activity reports metadataDTO.hasSubsecondData; for the ordinary series use get_activity_details.",
    toolset: "activities",
    access: "read",
    maxChars: SERIES_CHARS,
    input: { activity_id: activityId, max_chart_size: maxChartSize },
    async run(a, { garmin }) {
      return garmin.get(`${ACTIVITY}/${a.activity_id}/subseconddetails`, { maxChartSize: a.max_chart_size });
    },
  }),

  tool({
    name: "get_activity_swim_details",
    title: "Pool swim chart series",
    description:
      "The recorded series of a lap-swimming (pool) activity. Use it instead of get_activity_details for pool swims; the samples are positional in the same way.",
    toolset: "activities",
    access: "read",
    maxChars: SERIES_CHARS,
    input: { activity_id: activityId, max_chart_size: maxChartSize, max_polyline_size: maxPolylineSize },
    async run(a, { garmin }) {
      return garmin.get(`${ACTIVITY}/${a.activity_id}/swimDetails`, {
        maxChartSize: a.max_chart_size,
        maxPolylineSize: a.max_polyline_size,
      });
    },
  }),

  tool({
    name: "get_activity_map_details",
    title: "GPS track and heat map of an activity",
    description: "The GPS track (latitude, longitude, time per point) and heat map of an activity, without the chart series. Use to describe or draw the route.",
    toolset: "activities",
    access: "read",
    maxChars: SERIES_CHARS,
    input: {
      activity_id: activityId,
      max_polyline_size: z.number().int().min(0).max(4000).default(300).describe("Most GPS track points to return (0-4000, default 300)"),
      max_heat_map_size: z.number().int().min(0).max(4000).default(100).describe("Most heat map points to return (0-4000, default 100)"),
    },
    async run(a, { garmin }) {
      return garmin.get(`${ACTIVITY}/${a.activity_id}/mapdetails`, {
        maxPolylineSize: a.max_polyline_size,
        maxHeatMapSize: a.max_heat_map_size,
      });
    },
  }),

  tool({
    name: "get_activity_polyline",
    title: "Encoded track of an activity",
    description:
      "The whole GPS track of an activity as one encoded polyline string (gPolyline), the compact form mapping libraries decode. For readable coordinates use get_activity_map_details.",
    toolset: "activities",
    access: "read",
    maxChars: SERIES_CHARS,
    input: { activity_id: activityId },
    async run(a, { garmin }) {
      return garmin.get(`${ACTIVITY}/polyline/${a.activity_id}`);
    },
  }),

  tool({
    name: "get_activity_segments",
    title: "Segments matched in an activity",
    description: "The segments (timed stretches of road or trail) that an activity passed through, with the result on each.",
    toolset: "activities",
    access: "read",
    input: { activity_id: activityId },
    async run(a, { garmin }) {
      return garmin.get(`/segment-service/segment/list/${a.activity_id}`);
    },
  }),

  tool({
    name: "get_activity_images",
    title: "Photos of an activity",
    description:
      "The photos attached to an activity: imageId, url and photoDate for each. The urls are presigned links that stop working after 24 hours. An empty list means no photos.",
    toolset: "activities",
    access: "read",
    input: { activity_id: activityId },
    async run(a, { garmin }) {
      const activity = await garmin.get(`${ACTIVITY}/${a.activity_id}`);
      return activity?.metadataDTO?.activityImages ?? [];
    },
  }),

  tool({
    name: "get_adjacent_activities",
    title: "Previous and next activity",
    description: "The activityIds of the activities recorded just before and just after a given one; a side is missing when there is none.",
    toolset: "activities",
    access: "read",
    input: { activity_id: activityId },
    async run(a, { garmin }) {
      const [previous, next] = await Promise.all([
        garmin.get(`${ACTIVITY}/${a.activity_id}/prev`),
        garmin.get(`${ACTIVITY}/${a.activity_id}/next`),
      ]);
      return { previous: previous?.activityId ?? null, next: next?.activityId ?? null };
    },
  }),

  tool({
    name: "get_activity_types",
    title: "Activity types",
    description:
      "Every activity type Garmin knows, with typeId, typeKey and parentTypeId. Look up the values that set_activity_type, create_manual_activity and the activity_type filters expect.",
    toolset: "activities",
    access: "read",
    input: {},
    async run(_a, { garmin }) {
      return garmin.get(`${ACTIVITY}/activityTypes`);
    },
  }),

  tool({
    name: "get_activity_event_types",
    title: "Activity event types",
    description: "The event types an activity can be tagged with (race, training, recreation, ...), with their typeId and typeKey.",
    toolset: "activities",
    access: "read",
    input: {},
    async run(_a, { garmin }) {
      return garmin.get(`${ACTIVITY}/eventTypes`);
    },
  }),

  tool({
    name: "get_progress_summary_between_dates",
    title: "Activity totals for a date range",
    description:
      "One metric (distance in metres, duration in seconds, ...) totalled over all activities between two dates, optionally broken down by activity type. Use for questions like how far the user ran this year.",
    toolset: "activities",
    access: "read",
    input: {
      start_date: date("First day"),
      end_date: date("Last day"),
      metric: z
        .string()
        .min(1)
        .default("distance")
        .describe("Metric to total: distance, duration, movingDuration or elevationGain; get_available_metrics lists the others with data"),
      group_by_activity_type: z.boolean().default(true).describe("Break the totals down by parent activity type"),
    },
    async run(a, { garmin }) {
      assertRange(a.start_date, a.end_date);
      return garmin.get(FITNESS_STATS, {
        startDate: a.start_date,
        endDate: a.end_date,
        aggregation: "lifetime",
        groupByParentActivityType: a.group_by_activity_type,
        metric: a.metric,
      });
    },
  }),

  tool({
    name: "get_available_metrics",
    title: "Metrics with activity data",
    description:
      "Which progress-summary metrics have data for each activity type between two dates. Check it before get_progress_summary_between_dates to pick a metric that exists.",
    toolset: "activities",
    access: "read",
    input: {
      start_date: date("First day"),
      end_date: date("Last day"),
      activity_types: z
        .array(z.string().trim().min(1))
        .optional()
        .describe('Only these activity type keys, e.g. ["running", "cycling"]. Omit for all types.'),
    },
    async run(a, { garmin }) {
      assertRange(a.start_date, a.end_date);
      return garmin.get("/fitnessstats-service/activity/availableMetrics", {
        startDate: a.start_date,
        endDate: a.end_date,
        activityType: a.activity_types?.length ? a.activity_types : undefined,
      });
    },
  }),

  tool({
    name: "get_weekly_activity_stats",
    title: "Weekly activity aggregates",
    description: "Week-by-week activity aggregates (distance, duration, VO2 max, ...) between two week start dates, optionally split by activity type.",
    toolset: "activities",
    access: "read",
    input: {
      start_date: date("Start date of the first week"),
      end_date: date("Start date of the last week"),
      group_by_activity_type: z.boolean().default(true).describe("Split each week's figures by activity type"),
    },
    async run(a, { garmin }) {
      assertRange(a.start_date, a.end_date);
      return garmin.get("/userstats-service/activities/weekly/{displayName}", {
        fromWeekStartDate: a.start_date,
        untilWeekStartDate: a.end_date,
        grpActType: a.group_by_activity_type,
      });
    },
  }),

  tool({
    name: "get_training_load_activities",
    title: "Training load per activity",
    description:
      "Every activity between two dates with its training load and training effect label, in a compact form. Use it to see which sessions drove training load without fetching full activity summaries.",
    toolset: "activities",
    access: "read",
    input: {
      start_date: date("First day"),
      end_date: date("Last day"),
      metrics: z
        .array(z.string().min(1))
        .optional()
        .describe("Metric fields to return per activity. Defaults to activityTrainingLoad, trainingEffectLabel and trainingEffectLabelSrvrCalc."),
      activity_type: activityType,
    },
    async run(a, { garmin }) {
      assertRange(a.start_date, a.end_date);
      return garmin.get(`${FITNESS_STATS}/all`, {
        startDate: a.start_date,
        endDate: a.end_date,
        metric: a.metrics ?? ["activityTrainingLoad", "trainingEffectLabel", "trainingEffectLabelSrvrCalc"],
        activityType: a.activity_type,
      });
    },
  }),

  tool({
    name: "get_fastest_splits",
    title: "Fastest splits in a date range",
    description: "The user's best times over standard distances within a date range, for one activity type, with the activity each was set in.",
    toolset: "activities",
    access: "read",
    input: {
      start_date: date("First day"),
      end_date: date("Last day"),
      activity_type: z.string().trim().min(1).default("running").describe("Activity type key, e.g. running or cycling (default running)"),
      number_of_bests: z.number().int().min(1).max(100).default(10).describe("How many best efforts to return per distance (1-100, default 10)"),
    },
    async run(a, { garmin }) {
      assertRange(a.start_date, a.end_date);
      return garmin.get(`${ACTIVITY_LIST}/fastest-splits`, {
        numberOfBests: a.number_of_bests,
        startDate: a.start_date,
        endDate: a.end_date,
        activityType: a.activity_type.toLowerCase(),
      });
    },
  }),

  tool({
    name: "download_activity",
    title: "Download an activity file",
    description:
      "Export an activity as a file: original (a ZIP holding the FIT file the device recorded), tcx, gpx, kml, or csv (a table of the splits). Returns a short-lived download link, or the file text itself for the text formats when inline is true.",
    toolset: "activities",
    access: "read",
    core: true,
    maxChars: MAX_CHARS,
    input: {
      activity_id: activityId,
      format: z
        .enum(["original", "tcx", "gpx", "kml", "csv"])
        .default("tcx")
        .describe("File format: original (ZIP with the FIT file), tcx, gpx, kml, or csv (splits only). Default tcx."),
      inline: z
        .boolean()
        .default(false)
        .describe("Return the file text in the result instead of a link. A file too large to fit (about 120 000 characters) still comes back as a link. Ignored for original."),
    },
    async run(a, ctx) {
      const { path, extension } = EXPORTS[a.format];
      const spec = { path: `${path}/${a.activity_id}`, filename: `activity_${a.activity_id}.${extension}` };
      if (a.inline && a.format !== "original") {
        const file = await ctx.garmin.download(spec.path);
        const inlined = { filename: spec.filename, content: new TextDecoder().decode(file.bytes) };
        if (JSON.stringify(inlined).length <= MAX_CHARS) return inlined;
      }
      return ctx.downloadLink(spec);
    },
  }),

  tool({
    name: "upload_activity",
    title: "Upload an activity file",
    description:
      "Add an activity to Garmin Connect from a FIT, GPX or TCX file, as if it had synced from a device. Returns Garmin's import result, or says so when the activity is already there. Garmin may answer before it has processed the file: `successes` is then empty and carries no activityId, and the new activity appears a few seconds later in get_activities_by_date for the day it was recorded.",
    toolset: "activities",
    access: "write",
    core: true,
    input: activityFile,
    async run(a, { garmin }) {
      return (await sendActivityFile(garmin, a, false)) ?? done(`Uploaded ${a.filename}.`);
    },
  }),

  tool({
    name: "import_activity",
    title: "Import an activity file",
    description:
      "Add an activity from a FIT, GPX or TCX file through Garmin's import route, so it counts as an import and is not passed on to connected services such as Strava. Returns the import result. Garmin usually answers before it has processed the file: `successes` and `failures` are then both empty and no activityId is given, and the new activity appears a few seconds later in get_activities_by_date for the day it was recorded.",
    toolset: "activities",
    access: "write",
    input: activityFile,
    async run(a, { garmin }) {
      return (await sendActivityFile(garmin, a, true)) ?? { status: "uploaded", fileName: a.filename };
    },
  }),

  tool({
    name: "upload_activity_image",
    title: "Add a photo to an activity",
    description:
      "Attach a JPEG or PNG photo to an activity. Returns the new image with its imageId (needed to delete it later) and presigned urls that stop working after 24 hours.",
    toolset: "activities",
    access: "write",
    input: {
      activity_id: activityId,
      filename: z
        .string()
        .regex(/^[^\\/]+\.(jpe?g|png)$/i, "Must be a file name ending in .jpg, .jpeg or .png")
        .describe("Image file name with its extension: .jpg, .jpeg or .png"),
      content_base64: z.string().min(1).describe("The image bytes, base64-encoded"),
    },
    async run(a, { garmin }) {
      const data = decodeBase64(a.content_base64);
      if (data.byteLength === 0) throw new ToolInputError("The image content is empty.");
      const result = await garmin.upload(`${ACTIVITY}/${a.activity_id}/image`, {
        filename: a.filename,
        data,
        contentType: /\.png$/i.test(a.filename) ? "image/png" : "image/jpeg",
      });
      return result ?? done(`Added ${a.filename} to activity ${a.activity_id}.`);
    },
  }),

  tool({
    name: "create_manual_activity",
    title: "Log a manual activity",
    description:
      "Create a private activity by hand from its type, start time, duration and distance, for a session no device recorded. Garmin estimates the calories. Returns the created activity.",
    toolset: "activities",
    access: "write",
    core: true,
    input: {
      activity_name: z.string().min(1).describe("Title of the activity"),
      type_key: z
        .string()
        .min(1)
        .describe("Activity type key, e.g. running, cycling, lap_swimming, strength_training, resort_skiing (typeKey from get_activity_types)"),
      start_time: z
        .string()
        .min(1)
        .describe("When the activity started, as ISO 8601 (e.g. 2026-12-01T07:30:00). Without an offset it is read as local time."),
      duration_min: z.number().positive().describe("Duration in minutes"),
      distance_km: z.number().min(0).describe("Distance in kilometres; 0 for an activity without distance"),
      time_zone: z
        .string()
        .min(1)
        .optional()
        .describe("IANA time zone the activity took place in, e.g. Europe/Paris. Defaults to the user's Garmin time zone."),
    },
    async run(a, ctx) {
      const when = await ctx.moment(a.start_time);
      const result = await ctx.garmin.post(ACTIVITY, {
        activityTypeDTO: { typeKey: a.type_key },
        accessControlRuleDTO: { typeId: 2, typeKey: "private" },
        timeZoneUnitDTO: { unitKey: a.time_zone ?? (await ctx.timeZone()) },
        activityName: a.activity_name,
        metadataDTO: { autoCalcCalories: true },
        summaryDTO: { startTimeLocal: when.local, distance: a.distance_km * 1000, duration: a.duration_min * 60 },
      });
      return result ?? done(`Created "${a.activity_name}" starting ${when.local}.`);
    },
  }),

  tool({
    name: "create_manual_activity_from_json",
    title: "Log a manual activity from a payload",
    description:
      "Create a manual activity from a complete Garmin activity payload, for fields create_manual_activity does not cover (calories, heart rate, privacy, ...). The payload is sent as is, in the shape get_activity returns.",
    toolset: "activities",
    access: "write",
    input: {
      payload: payloadObject(
        "Full activity payload: activityTypeDTO, accessControlRuleDTO, timeZoneUnitDTO, activityName, metadataDTO and summaryDTO (startTimeLocal, distance in metres, duration in seconds)",
      ),
    },
    async run(a, { garmin }) {
      return (await garmin.post(ACTIVITY, a.payload)) ?? done("Created the activity.");
    },
  }),

  tool({
    name: "update_activity",
    title: "Edit several fields of an activity",
    description:
      "Change one or more fields of an activity in a single call; fields that are not sent stay as they are. Use it for edits without a dedicated tool, such as the event type or privacy.",
    toolset: "activities",
    access: "write",
    input: {
      activity_id: activityId,
      fields: z
        .record(z.string().min(1), z.unknown())
        .refine((value) => Object.keys(value).length > 0, "Give at least one field")
        .describe(
          "Fields to change, shaped as get_activity returns them, e.g. activityName, description, activityTypeDTO, eventTypeDTO, metadataDTO (favorite) or accessControlRuleDTO (privacy)",
        ),
    },
    async run(a, { garmin }) {
      return putActivity(garmin, a.activity_id, a.fields, `Updated ${Object.keys(a.fields).join(", ")} on activity ${a.activity_id}.`);
    },
  }),

  tool({
    name: "set_activity_name",
    title: "Rename an activity",
    description: "Change the title of an activity.",
    toolset: "activities",
    access: "write",
    core: true,
    input: { activity_id: activityId, name: z.string().describe("New title") },
    async run(a, { garmin }) {
      return putActivity(garmin, a.activity_id, { activityName: a.name }, `Renamed activity ${a.activity_id} to "${a.name}".`);
    },
  }),

  tool({
    name: "set_activity_description",
    title: "Set an activity's description",
    description: "Replace the description (notes) of an activity. An empty string clears it.",
    toolset: "activities",
    access: "write",
    core: true,
    input: { activity_id: activityId, description: z.string().describe("New description text") },
    async run(a, { garmin }) {
      return putActivity(garmin, a.activity_id, { description: a.description }, `Updated the description of activity ${a.activity_id}.`);
    },
  }),

  tool({
    name: "set_activity_type",
    title: "Change an activity's type",
    description: "Change what kind of activity this is, e.g. from running to trail running. Take all three values from one entry of get_activity_types.",
    toolset: "activities",
    access: "write",
    input: {
      activity_id: activityId,
      type_id: z.number().int().min(0).describe("typeId of the new type"),
      type_key: z.string().min(1).describe("typeKey of the new type, e.g. trail_running"),
      parent_type_id: z.number().int().min(0).describe("parentTypeId of the new type"),
    },
    async run(a, { garmin }) {
      return putActivity(
        garmin,
        a.activity_id,
        { activityTypeDTO: { typeId: a.type_id, typeKey: a.type_key, parentTypeId: a.parent_type_id } },
        `Changed activity ${a.activity_id} to ${a.type_key}.`,
      );
    },
  }),

  tool({
    name: "set_activity_favorite",
    title: "Mark an activity as favourite",
    description: "Mark an activity as a favourite, or remove the mark.",
    toolset: "activities",
    access: "write",
    input: { activity_id: activityId, favorite: z.boolean().default(true).describe("true to mark as favourite, false to unmark") },
    async run(a, { garmin }) {
      return putActivity(
        garmin,
        a.activity_id,
        { metadataDTO: { favorite: a.favorite } },
        a.favorite ? `Marked activity ${a.activity_id} as favourite.` : `Activity ${a.activity_id} is no longer a favourite.`,
      );
    },
  }),

  tool({
    name: "set_activity_dogs",
    title: "Set the dogs on an activity",
    description: "Set which of the user's dogs took part in an activity. The list replaces the current one; an empty list removes all dogs.",
    toolset: "activities",
    access: "write",
    input: {
      activity_id: activityId,
      dog_ids: z.array(id("Dog profile id")).describe("Profile ids of the dogs that joined, from the dog tools; [] removes them all"),
    },
    async run(a, { garmin }) {
      const ids = [...new Set(a.dog_ids.map(Number))];
      return putActivity(
        garmin,
        a.activity_id,
        { metadataDTO: { hasDog: ids.length > 0, dogProfileIds: ids } },
        `Activity ${a.activity_id} now has ${ids.length} dog(s).`,
      );
    },
  }),

  tool({
    name: "set_activity_exercise_sets",
    title: "Replace a strength activity's sets",
    description:
      "Overwrite all exercise sets of a strength activity. Send the whole object in the shape get_activity_exercise_sets returns: sets left out are removed. Garmin rejects exercise categories and names it does not know.",
    toolset: "activities",
    access: "write",
    input: {
      activity_id: activityId,
      payload: payloadObject(
        "Full exercise-sets body as get_activity_exercise_sets returns it, with the edited exerciseSets array. In each exercise, `category` must be a known category and `name` a known exercise of it, or null.",
      ),
    },
    async run(a, { garmin }) {
      const result = await garmin.put(`${ACTIVITY}/${a.activity_id}/exerciseSets`, a.payload);
      return result ?? done(`Replaced the exercise sets of activity ${a.activity_id}.`);
    },
  }),

  tool({
    name: "delete_activity",
    title: "Delete an activity",
    description: "Permanently delete an activity from Garmin Connect, with all of its data.",
    toolset: "activities",
    access: "delete",
    input: { activity_id: activityId },
    async run(a, { garmin }) {
      await garmin.delete(`${ACTIVITY}/${a.activity_id}`);
      return done(`Deleted activity ${a.activity_id}.`);
    },
  }),

  tool({
    name: "delete_activity_image",
    title: "Remove a photo from an activity",
    description: "Delete one photo from an activity by its imageId (from get_activity_images or upload_activity_image).",
    toolset: "activities",
    access: "delete",
    input: {
      activity_id: activityId,
      image_id: z
        .string()
        .trim()
        .regex(/^[0-9a-fA-F]{8}-?[0-9a-fA-F]{4}-?[0-9a-fA-F]{4}-?[0-9a-fA-F]{4}-?[0-9a-fA-F]{12}$/, "Not an image UUID")
        .describe("imageId of the photo (a UUID)"),
    },
    async run(a, { garmin }) {
      await garmin.delete(`${ACTIVITY}/${a.activity_id}/image/${a.image_id}`);
      return done(`Deleted photo ${a.image_id} from activity ${a.activity_id}.`);
    },
  }),
];
