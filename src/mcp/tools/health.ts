import { z } from "zod";
import {
  assertRange,
  chunkRange,
  date,
  dateOrToday,
  done,
  id,
  timestamp,
  tool,
  ToolInputError,
  type AnyTool,
  type ToolContext,
} from "../define";

/** Daily health and wellness: summaries, steps, heart rate, HRV, stress, Body Battery, sleep, hydration, Health Snapshot, ECG and jet lag. */

const SUMMARY = "/usersummary-service/usersummary";
const STATS = "/usersummary-service/stats";
const WELLNESS = "/wellness-service/wellness";
const USERSTATS = "/userstats-service";
const SLEEP = "/sleep-service";
const HRV = "/hrv-service/hrv";
const SNAPSHOT = "/wellnessactivity-service/activity";
const SNAPSHOT_FILES = "/download-service/files/wellness";
const JETLAG = "/jetlag-service/jetlag";
const ECG = "https://ghs.garmin.com/ghs/ecg/v1/ecg";

/** Some stats endpoints take at most 28 days per request; one tool call walks up to 8 such windows. */
const CHUNK_DAYS = 28;
const MAX_CHUNKED_DAYS = CHUNK_DAYS * 8;
/** For day endpoints that carry per-minute series. */
const SERIES_CHARS = 100_000;

const DAY = { date: dateOrToday() };
const RANGE = { start_date: date("First day"), end_date: date("Last day") };
const WEEKS = {
  end_date: dateOrToday("Last day of the window"),
  weeks: z.number().int().min(1).default(52).describe("Number of weeks to return, counting back from end_date (default 52, one year)"),
};

type DateRange = { start_date: string; end_date: string };
type MetricRow = { calendarDate?: string | null; value?: number | null };

async function dailySeries(ctx: ToolContext, series: string, a: DateRange): Promise<unknown> {
  assertRange(a.start_date, a.end_date);
  return ctx.garmin.get(`${STATS}/${series}/daily/${a.start_date}/${a.end_date}`);
}

async function weeklySeries(ctx: ToolContext, series: string, a: { end_date?: string; weeks: number }): Promise<unknown> {
  return ctx.garmin.get(`${STATS}/${series}/weekly/${a.end_date ?? (await ctx.today())}/${a.weeks}`);
}

/** Daily wellness metrics by id (60 resting heart rate, 22 active calories, 23 resting calories), keyed by metric name. */
async function wellnessMetrics(ctx: ToolContext, a: DateRange, metricId: number | number[]): Promise<Record<string, MetricRow[] | null>> {
  assertRange(a.start_date, a.end_date);
  const data = await ctx.garmin.get(`${USERSTATS}/wellness/daily/{displayName}`, {
    fromDate: a.start_date,
    untilDate: a.end_date,
    metricId,
  });
  return data?.allMetrics?.metricsMap ?? {};
}

const metricIds = z
  .array(z.number().int())
  .default([60])
  .describe("Garmin wellness metric ids to return. 60 is resting heart rate (the default), 22 active calories, 23 resting (BMR) calories.");

const snapshotUuid = z
  .string()
  .trim()
  .regex(/^[0-9a-fA-F]{8}-?[0-9a-fA-F]{4}-?[0-9a-fA-F]{4}-?[0-9a-fA-F]{4}-?[0-9a-fA-F]{12}$/, "Not a UUID")
  .describe("Snapshot id: the `activityUuid.uuid` of an entry from get_health_snapshots or get_health_snapshots_range");

// ── Sleep window editing ─────────────────────────────────────────────────────

const HAS_OFFSET_RE = /(?:z|[+-]\d{2}:?\d{2})$/i;

const sleepTime = (what: string) =>
  z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/, "Use ISO 8601 with a date and a time, e.g. 2026-11-30T23:15:00")
    .describe(`${what}, as ISO 8601 with date and time (e.g. 2026-11-30T23:15:00). Without an offset it is read in the user's Garmin time zone.`);

/** Wall-clock time of an instant in a zone, `YYYY-MM-DDTHH:mm:ss`. */
function wallClock(zone: string, epochMs: number): string {
  const two = "2-digit";
  const format = new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: two, day: two, hour: two, minute: two, second: two });
  const parts: Record<string, string> = {};
  for (const part of format.formatToParts(new Date(epochMs))) parts[part.type] = part.value;
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}`;
}

/** Resolve one end of a sleep window, refusing a wall-clock time that a DST change skips: its GMT and local values would disagree. */
async function sleepMoment(ctx: ToolContext, name: string, value: string) {
  const when = await ctx.moment(value);
  if (!HAS_OFFSET_RE.test(value.trim()) && wallClock(await ctx.timeZone(), when.epochMs) !== when.local.slice(0, 19)) {
    throw new ToolInputError(`${name} (${value}) does not exist in the user's time zone because of a daylight-saving change.`);
  }
  return when;
}

// ── Jet lag flights ──────────────────────────────────────────────────────────

const UTC_OFFSET_RE = /^([+-])(\d{2}):([0-5]\d)$/;
const LOCAL_STAMP_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?$/;

function isUtcOffset(value: string): boolean {
  const match = UTC_OFFSET_RE.exec(value);
  if (!match) return false;
  const minutes = (match[1] === "-" ? -1 : 1) * (Number(match[2]) * 60 + Number(match[3]));
  return minutes >= -12 * 60 && minutes <= 14 * 60;
}

function isLocalStamp(value: string): boolean {
  const match = LOCAL_STAMP_RE.exec(value);
  if (!match) return false;
  const [year = 0, month = 0, day = 0, hour = 0, minute = 0, second = 0] = match.slice(1).map((part) => Number(part ?? 0));
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return parsed.getUTCMonth() === month - 1 && parsed.getUTCDate() === day && hour < 24 && minute < 60 && second < 60;
}

const utcOffset = (place: string) =>
  z
    .string()
    .regex(UTC_OFFSET_RE, "Use a UTC offset such as -07:00")
    .refine(isUtcOffset, "Must be between -12:00 and +14:00")
    .describe(`UTC offset at the ${place} on that date, e.g. -07:00. Garmin does not look the place up, so the offset must be right.`);

const localStamp = (what: string, place: string) =>
  z
    .string()
    .regex(LOCAL_STAMP_RE, "Use local date and time without an offset, e.g. 2026-10-04T15:20:00")
    .refine(isLocalStamp, "Not a real date and time")
    .describe(`${what}, in local time at the ${place} and without an offset, e.g. 2026-10-04T15:20:00`);

const flights = z
  .array(
    z.looseObject({
      originLocation: z.string().min(1).describe("Departure place, free text (an airport code or city)"),
      originTimezone: utcOffset("departure place"),
      originTimestamp: localStamp("Departure time", "departure place"),
      destinationLocation: z.string().min(1).describe("Arrival place, free text"),
      destinationTimezone: utcOffset("arrival place"),
      destinationTimestamp: localStamp("Arrival time", "arrival place"),
      flightId: z
        .union([z.number(), z.string().min(1)])
        .optional()
        .describe("Only when updating a trip: the flightId from get_jetlag_trips, kept on each flight that stays"),
    }),
  )
  .min(1)
  .describe("Every flight of the trip, in order. Each flight is one leg, so a connection is two flights. Other keys are sent to Garmin unchanged.");

export const healthTools: AnyTool[] = [
  // ── Daily summaries ────────────────────────────────────────────────────────

  tool({
    name: "get_user_summary",
    title: "Daily summary",
    description:
      "One day's totals: steps, distance, floors, calories (total, active, resting), resting/min/max heart rate, stress, Body Battery, intensity minutes, SpO2 and respiration. Start here for how a day went.",
    toolset: "health",
    access: "read",
    core: true,
    input: DAY,
    async run(a, ctx) {
      const day = a.date ?? (await ctx.today());
      const summary = await ctx.garmin.get(`${SUMMARY}/daily/{displayName}`, { calendarDate: day });
      if (!summary || Object.keys(summary).length === 0) throw new ToolInputError(`Garmin returned no daily summary for ${day}.`);
      if (summary.privacyProtected === true) {
        throw new ToolInputError(
          "Garmin withheld the daily summary as privacy protected, which normally means it no longer accepts this connection as the account owner. If it keeps happening, the user should link their Garmin account again.",
        );
      }
      return summary;
    },
  }),

  tool({
    name: "get_daily_summaries",
    title: "Daily summaries for a date range",
    description:
      "The full daily summary (same fields as get_user_summary) for every day between two dates, in one call. Each day is large, so keep the range to two or three weeks; for longer trends use the per-metric daily stats tools.",
    toolset: "health",
    access: "read",
    core: true,
    input: RANGE,
    async run(a, { garmin }) {
      assertRange(a.start_date, a.end_date);
      return garmin.get("/usersummary-service/v2/dailysummaries", { startDate: a.start_date, endDate: a.end_date });
    },
  }),

  tool({
    name: "get_daily_stats",
    title: "Daily steps, pushes or calories with aggregations",
    description:
      "A per-day series of steps, wheelchair pushes or calories between two dates, returned as `values` plus `aggregations`. This is the series Garmin's own reports use.",
    toolset: "health",
    access: "read",
    input: {
      ...RANGE,
      stats_type: z.enum(["STEPS", "PUSHES", "CALORIES"]).default("STEPS").describe("Which series to return"),
      current_date: dateOrToday("Date Garmin should treat as today (its currentDate parameter)"),
      aggregated: z.boolean().default(false).describe("Call the daily/aggregated variant of the endpoint instead of daily"),
    },
    async run(a, ctx) {
      assertRange(a.start_date, a.end_date);
      return ctx.garmin.get(`${STATS}/${a.aggregated ? "daily/aggregated" : "daily"}/${a.start_date}/${a.end_date}`, {
        statsType: a.stats_type,
        currentDate: a.current_date ?? (await ctx.today()),
      });
    },
  }),

  tool({
    name: "get_stats_averages",
    title: "Average steps and resting heart rate",
    description: "Average daily steps and average resting heart rate over a date range.",
    toolset: "health",
    access: "read",
    input: RANGE,
    async run(a, { garmin }) {
      assertRange(a.start_date, a.end_date);
      return garmin.get(`${STATS}/averages/${a.start_date}/${a.end_date}`);
    },
  }),

  tool({
    name: "get_lifetime_totals",
    title: "Lifetime totals",
    description: "Totals across the whole life of the account: distance, steps, calories, active days and similar.",
    toolset: "health",
    access: "read",
    input: {},
    async run(_a, { garmin }) {
      return garmin.get(`${STATS}/connectLifetimeTotals/{displayName}`);
    },
  }),

  tool({
    name: "get_user_statistics",
    title: "Profile statistics",
    description: "The statistics block of the user's Garmin profile: totals per activity type.",
    toolset: "health",
    access: "read",
    input: {},
    async run(_a, { garmin }) {
      return garmin.get(`${USERSTATS}/statistics/{displayName}`);
    },
  }),

  tool({
    name: "get_sync_timestamp",
    title: "Last device sync time",
    description: "When a device last synced wellness data to Garmin Connect, as a UTC timestamp without an offset. Use it to judge how fresh today's data is.",
    toolset: "health",
    access: "read",
    input: {},
    async run(_a, { garmin }) {
      return garmin.get(`${WELLNESS}/syncTimestamp`);
    },
  }),

  tool({
    name: "get_all_day_events",
    title: "Detected events for a day",
    description:
      "Events Garmin detected during one day, including auto-detected activities (walks, runs and similar) that were never recorded on the watch.",
    toolset: "health",
    access: "read",
    input: DAY,
    async run(a, ctx) {
      return ctx.garmin.get(`${WELLNESS}/dailyEvents`, { calendarDate: a.date ?? (await ctx.today()) });
    },
  }),

  tool({
    name: "get_daily_movement",
    title: "Movement chart for a day",
    description: "How much the user moved in each 15-minute block of one day.",
    toolset: "health",
    access: "read",
    input: DAY,
    async run(a, ctx) {
      return ctx.garmin.get(`${WELLNESS}/dailyMovement`, { calendarDate: a.date ?? (await ctx.today()) });
    },
  }),

  tool({
    name: "get_lifestyle_logging_data",
    title: "Lifestyle log for a day",
    description: "The lifestyle log for one day: the habits the user tracks in Garmin Connect (such as caffeine or alcohol) and what was logged.",
    toolset: "health",
    access: "read",
    input: DAY,
    async run(a, ctx) {
      return ctx.garmin.get(`/lifestylelogging-service/dailyLog/${a.date ?? (await ctx.today())}`);
    },
  }),

  // ── Steps and floors ───────────────────────────────────────────────────────

  tool({
    name: "get_steps_data",
    title: "Steps through a day",
    description: "Steps in 15-minute blocks for one day, with the activity level of each block. For day totals over a range use get_daily_steps.",
    toolset: "health",
    access: "read",
    core: true,
    input: DAY,
    async run(a, ctx) {
      const blocks = await ctx.garmin.get(`${WELLNESS}/dailySummaryChart/{displayName}`, { date: a.date ?? (await ctx.today()) });
      return blocks ?? [];
    },
  }),

  tool({
    name: "get_daily_steps",
    title: "Steps per day for a date range",
    description: `Total steps, distance (metres) and step goal for each day between two dates. Accepts up to ${MAX_CHUNKED_DAYS} days per call.`,
    toolset: "health",
    access: "read",
    core: true,
    input: RANGE,
    async run(a, { garmin }) {
      assertRange(a.start_date, a.end_date, MAX_CHUNKED_DAYS);
      const chunks = chunkRange(a.start_date, a.end_date, CHUNK_DAYS);
      if (chunks.length === 1) return garmin.get(`${STATS}/steps/daily/${a.start_date}/${a.end_date}`);
      const days: unknown[] = [];
      for (const chunk of chunks) {
        const rows = await garmin.get(`${STATS}/steps/daily/${chunk.start}/${chunk.end}`);
        if (Array.isArray(rows)) days.push(...rows);
      }
      return days;
    },
  }),

  tool({
    name: "get_weekly_steps",
    title: "Weekly step totals",
    description: "Step totals and daily averages per week, with total and average distance (metres) and the number of days that have data.",
    toolset: "health",
    access: "read",
    input: WEEKS,
    run: (a, ctx) => weeklySeries(ctx, "steps", a),
  }),

  tool({
    name: "get_monthly_steps",
    title: "Monthly step totals",
    description: "Step totals per month for a number of months ending at a date.",
    toolset: "health",
    access: "read",
    input: {
      end_date: dateOrToday("Last day of the window"),
      months: z.number().int().min(1).default(12).describe("Number of months to return, counting back from end_date (default 12)"),
    },
    async run(a, ctx) {
      return ctx.garmin.get(`${STATS}/steps/monthly/${a.end_date ?? (await ctx.today())}/${a.months}`);
    },
  }),

  tool({
    name: "set_steps_goal",
    title: "Set the daily step goal",
    description:
      "Set a fixed daily step goal, or pass 0 to go back to the automatic goal that Garmin adjusts by itself. Returns the goal as Garmin stored it.",
    toolset: "health",
    access: "write",
    input: {
      steps: z.number().int().min(0).describe("Daily step goal. 0 restores the automatic goal."),
      date: dateOrToday("Day the goal is set for"),
    },
    async run(a, ctx) {
      const path = `${WELLNESS}/wellness-goals/consolidated/steps/${a.date ?? (await ctx.today())}`;
      const current = await ctx.garmin.get(path);
      const goal = current && typeof current === "object" && !Array.isArray(current) ? current : { goalType: "STEPS" };
      const result = await ctx.garmin.put(path, {
        ...goal,
        userGoal: a.steps,
        userGoalCategory: a.steps > 0 ? "manual" : "my-auto",
      });
      return result ?? done(a.steps > 0 ? `Step goal set to ${a.steps}.` : "Step goal set back to automatic.");
    },
  }),

  tool({
    name: "get_floors",
    title: "Floors through a day",
    description: "Floors climbed and descended in 15-minute blocks for one day.",
    toolset: "health",
    access: "read",
    core: true,
    input: DAY,
    async run(a, ctx) {
      const day = a.date ?? (await ctx.today());
      const floors = await ctx.garmin.get(`${WELLNESS}/floorsChartData/daily/${day}`);
      if (floors === null) throw new ToolInputError(`Garmin returned no floors data for ${day}.`);
      return floors;
    },
  }),

  tool({
    name: "get_daily_floors_stats",
    title: "Floors per day for a date range",
    description: "Floors climbed and descended and the floors goal for each day between two dates.",
    toolset: "health",
    access: "read",
    input: RANGE,
    run: (a, ctx) => dailySeries(ctx, "floors", a),
  }),

  tool({
    name: "get_weekly_floors_stats",
    title: "Weekly floors totals",
    description: "Floors climbed and descended per week.",
    toolset: "health",
    access: "read",
    input: WEEKS,
    run: (a, ctx) => weeklySeries(ctx, "floors", a),
  }),

  // ── Heart rate and HRV ─────────────────────────────────────────────────────

  tool({
    name: "get_heart_rates",
    title: "Heart rate through a day",
    description:
      "Heart rate for one day: resting, minimum and maximum, the 7-day average resting rate, and the timeline of readings every couple of minutes (epoch milliseconds, beats per minute).",
    toolset: "health",
    access: "read",
    core: true,
    maxChars: SERIES_CHARS,
    input: DAY,
    async run(a, ctx) {
      const day = a.date ?? (await ctx.today());
      const heartRates = await ctx.garmin.get(`${WELLNESS}/dailyHeartRate/{displayName}`, { date: day });
      if (heartRates === null) throw new ToolInputError(`Garmin returned no heart rate data for ${day}.`);
      return heartRates;
    },
  }),

  tool({
    name: "get_rhr_day",
    title: "Resting heart rate for a day",
    description: "Resting heart rate for one day, in beats per minute.",
    toolset: "health",
    access: "read",
    core: true,
    input: DAY,
    async run(a, ctx) {
      const day = a.date ?? (await ctx.today());
      return ctx.garmin.get(`${USERSTATS}/wellness/daily/{displayName}`, { fromDate: day, untilDate: day, metricId: 60 });
    },
  }),

  tool({
    name: "get_rhr_daily",
    title: "Resting heart rate per day for a date range",
    description:
      "Resting heart rate for each day between two dates, as a compact list of calendarDate and value (beats per minute). One call covers up to about a year; days without a reading are left out.",
    toolset: "health",
    access: "read",
    input: RANGE,
    async run(a, ctx) {
      const metrics = await wellnessMetrics(ctx, a, 60);
      return (metrics.WELLNESS_RESTING_HEART_RATE ?? [])
        .filter((row) => row.value !== null && row.value !== undefined)
        .map((row) => ({ calendarDate: row.calendarDate, value: row.value }));
    },
  }),

  tool({
    name: "get_week_average_resting_hr",
    title: "7-day average resting heart rate",
    description: "The average resting heart rate over the seven days ending on a date.",
    toolset: "health",
    access: "read",
    input: DAY,
    async run(a, ctx) {
      return ctx.garmin.get(`${SUMMARY}/weekAverageRestingHR/{displayName}`, { calendarDate: a.date ?? (await ctx.today()) });
    },
  }),

  tool({
    name: "get_daily_heart_rate_stats",
    title: "Heart rate stats per day for a date range",
    description: "Resting, minimum and maximum heart rate for each day between two dates.",
    toolset: "health",
    access: "read",
    input: RANGE,
    run: (a, ctx) => dailySeries(ctx, "heartRate", a),
  }),

  tool({
    name: "get_weekly_heart_rate_stats",
    title: "Weekly heart rate averages",
    description: "Heart rate averages per week, including counts of abnormal heart rate alerts.",
    toolset: "health",
    access: "read",
    input: WEEKS,
    run: (a, ctx) => weeklySeries(ctx, "heartRate", a),
  }),

  tool({
    name: "get_hrv_data",
    title: "HRV for a night",
    description:
      "Heart rate variability for one night: last-night average and highest 5-minute value, the 7-day average, the personal baseline, the HRV status and the 5-minute readings (milliseconds). The date is the day the user woke up.",
    toolset: "health",
    access: "read",
    core: true,
    input: DAY,
    async run(a, ctx) {
      return ctx.garmin.get(`${HRV}/${a.date ?? (await ctx.today())}`);
    },
  }),

  tool({
    name: "get_hrv_data_range",
    title: "HRV per night for a date range",
    description: "Nightly heart rate variability summaries between two dates (averages, baseline and status per night, without the 5-minute readings). Use it for HRV trends.",
    toolset: "health",
    access: "read",
    core: true,
    input: RANGE,
    async run(a, { garmin }) {
      assertRange(a.start_date, a.end_date);
      return garmin.get(`${HRV}/daily/${a.start_date}/${a.end_date}`);
    },
  }),

  tool({
    name: "get_weekly_wellness_stats",
    title: "Weekly wellness metrics",
    description: "Weekly values of Garmin wellness metrics (resting heart rate by default) between two weeks. Both dates should be week start dates.",
    toolset: "health",
    access: "read",
    input: {
      start_date: date("Start date of the first week"),
      end_date: date("Start date of the last week"),
      metric_ids: metricIds,
    },
    async run(a, { garmin }) {
      assertRange(a.start_date, a.end_date);
      return garmin.get(`${USERSTATS}/wellness/weekly/{displayName}`, {
        fromWeekStartDate: a.start_date,
        untilWeekStartDate: a.end_date,
        metricId: a.metric_ids.length > 0 ? a.metric_ids : [60],
        grpParentActType: false,
      });
    },
  }),

  tool({
    name: "get_monthly_wellness_stats",
    title: "Monthly wellness metrics",
    description:
      "Monthly values of Garmin wellness metrics (resting heart rate by default) between two months. Both dates should be the first day of a month.",
    toolset: "health",
    access: "read",
    input: {
      start_date: date("First day of the first month"),
      end_date: date("First day of the last month"),
      metric_ids: metricIds,
    },
    async run(a, { garmin }) {
      assertRange(a.start_date, a.end_date);
      return garmin.get(`${USERSTATS}/wellness/monthly/{displayName}`, {
        fromMonthStartDate: a.start_date,
        untilMonthStartDate: a.end_date,
        metricId: a.metric_ids.length > 0 ? a.metric_ids : [60],
        grpParentActType: false,
      });
    },
  }),

  // ── Stress and Body Battery ────────────────────────────────────────────────

  tool({
    name: "get_stress_data",
    title: "Stress through a day",
    description:
      "Stress for one day: average and maximum level (0-100) and the timeline of readings every few minutes, with the Body Battery values recorded alongside. Timestamps are epoch milliseconds.",
    toolset: "health",
    access: "read",
    core: true,
    maxChars: SERIES_CHARS,
    input: DAY,
    async run(a, ctx) {
      return ctx.garmin.get(`${WELLNESS}/dailyStress/${a.date ?? (await ctx.today())}`);
    },
  }),

  tool({
    name: "get_daily_stress_stats",
    title: "Stress per day for a date range",
    description: "Overall stress level and the time spent at each stress level for each day between two dates.",
    toolset: "health",
    access: "read",
    input: RANGE,
    run: (a, ctx) => dailySeries(ctx, "stress", a),
  }),

  tool({
    name: "get_weekly_stress",
    title: "Weekly stress averages",
    description: "The overall stress value per week, each with the week's start date.",
    toolset: "health",
    access: "read",
    input: WEEKS,
    run: (a, ctx) => weeklySeries(ctx, "stress", a),
  }),

  tool({
    name: "get_body_battery",
    title: "Body Battery for a date range",
    description:
      "Body Battery (energy reserve, 0-100) for each day between two dates: amount charged and drained and the timeline of levels through the day. Ask for one day, or a few, when the timeline matters.",
    toolset: "health",
    access: "read",
    core: true,
    maxChars: SERIES_CHARS,
    input: {
      start_date: date("First day"),
      end_date: date("Last day").optional().describe("Last day, YYYY-MM-DD. Defaults to start_date."),
    },
    async run(a, { garmin }) {
      const end = a.end_date ?? a.start_date;
      assertRange(a.start_date, end);
      return garmin.get(`${WELLNESS}/bodyBattery/reports/daily`, { startDate: a.start_date, endDate: end });
    },
  }),

  tool({
    name: "get_body_battery_events",
    title: "Body Battery events for a day",
    description:
      "What charged or drained Body Battery on one day: sleep, naps, recorded activities and auto-detected activities, each with its impact.",
    toolset: "health",
    access: "read",
    core: true,
    maxChars: SERIES_CHARS,
    input: DAY,
    async run(a, ctx) {
      return ctx.garmin.get(`${WELLNESS}/bodyBattery/events/${a.date ?? (await ctx.today())}`);
    },
  }),

  tool({
    name: "get_daily_body_battery_stats",
    title: "Body Battery low and high per day",
    description: "The lowest and highest Body Battery value for each day between two dates.",
    toolset: "health",
    access: "read",
    input: RANGE,
    run: (a, ctx) => dailySeries(ctx, "bodybattery", a),
  }),

  // ── Sleep ──────────────────────────────────────────────────────────────────

  tool({
    name: "get_sleep_data",
    title: "Sleep for a night",
    description:
      "One night's sleep: duration, time in deep, light, REM and awake, sleep score, and the overnight movement, heart rate, HRV, SpO2, respiration, stress and Body Battery series. The date is the day the user woke up. If the local start and end timestamps look shifted, trust the GMT fields.",
    toolset: "health",
    access: "read",
    core: true,
    maxChars: SERIES_CHARS,
    input: { date: dateOrToday("Day the user woke up") },
    async run(a, ctx) {
      return ctx.garmin.get(`${WELLNESS}/dailySleepData/{displayName}`, {
        date: a.date ?? (await ctx.today()),
        nonSleepBufferMinutes: 60,
      });
    },
  }),

  tool({
    name: "get_daily_sleep",
    title: "Sleep for a night (sleep service)",
    description:
      "One night's sleep from Garmin's newer sleep service, the one the Sleep page of Garmin Connect uses. Same payload as get_sleep_data; prefer get_sleep_data unless that one fails or the buffer needs changing.",
    toolset: "health",
    access: "read",
    maxChars: SERIES_CHARS,
    input: {
      date: dateOrToday("Day the user woke up"),
      non_sleep_buffer_minutes: z
        .number()
        .int()
        .min(0)
        .nullable()
        .default(60)
        .describe("Garmin's nonSleepBufferMinutes: minutes of data around the sleep to include (default 60). Pass null to leave it out."),
    },
    async run(a, ctx) {
      return ctx.garmin.get(`${SLEEP}/sleep/dailySleepData`, {
        date: a.date ?? (await ctx.today()),
        nonSleepBufferMinutes: a.non_sleep_buffer_minutes,
      });
    },
  }),

  tool({
    name: "get_sleep_daily",
    title: "Sleep per night for a date range",
    description: `One sleep summary per night between two dates, sorted by date, without the overnight series. Use it for sleep trends. Accepts up to ${MAX_CHUNKED_DAYS} days per call.`,
    toolset: "health",
    access: "read",
    input: RANGE,
    async run(a, { garmin }) {
      assertRange(a.start_date, a.end_date, MAX_CHUNKED_DAYS);
      const nights = new Map<string, unknown>();
      for (const chunk of chunkRange(a.start_date, a.end_date, CHUNK_DAYS)) {
        const data = await garmin.get(`${SLEEP}/stats/sleep/daily/${chunk.start}/${chunk.end}`);
        for (const row of data?.individualStats ?? []) {
          if (row?.calendarDate && !nights.has(row.calendarDate)) nights.set(row.calendarDate, row);
        }
      }
      return [...nights.entries()].sort(([x], [y]) => (x < y ? -1 : 1)).map(([, row]) => row);
    },
  }),

  tool({
    name: "get_sleep_stats_weekly",
    title: "Weekly sleep stats",
    description: "Sleep statistics per week, with the overall averages across the whole window.",
    toolset: "health",
    access: "read",
    input: WEEKS,
    async run(a, ctx) {
      return ctx.garmin.get(`${SLEEP}/stats/sleep/weekly/${a.end_date ?? (await ctx.today())}/${a.weeks}`);
    },
  }),

  tool({
    name: "get_sleep_stats_overall",
    title: "Average sleep over a date range",
    description: "Overall sleep averages for the nights between two dates.",
    toolset: "health",
    access: "read",
    input: RANGE,
    async run(a, { garmin }) {
      assertRange(a.start_date, a.end_date);
      return garmin.get(`${SLEEP}/stats/sleep/overall/${a.start_date}/${a.end_date}`);
    },
  }),

  tool({
    name: "get_naps",
    title: "Naps for a day",
    description: "The naps recorded on one day.",
    toolset: "health",
    access: "read",
    input: {
      date: dateOrToday(),
      include_overlaps: z.boolean().default(true).describe("Garmin's includeOverlaps flag: also return naps that overlap another sleep period"),
    },
    async run(a, ctx) {
      return ctx.garmin.get(`${SLEEP}/sleep/naps/${a.date ?? (await ctx.today())}`, { includeOverlaps: a.include_overlaps });
    },
  }),

  tool({
    name: "set_sleep_window",
    title: "Edit a night's sleep times",
    description:
      "Change when the sleep recorded for a day started and ended, as the Edit sleep dialog in Garmin Connect does. Garmin recalculates the night (duration and stages) for the new window. Returns the sleep record as read back afterwards; fails when the day has no sleep record.",
    toolset: "health",
    access: "write",
    input: {
      date: date("Calendar date of the sleep (the day the user woke up)"),
      sleep_start: sleepTime("When the sleep started"),
      sleep_end: sleepTime("When the sleep ended"),
    },
    async run(a, ctx) {
      const start = await sleepMoment(ctx, "sleep_start", a.sleep_start);
      const end = await sleepMoment(ctx, "sleep_end", a.sleep_end);
      if (end.epochMs <= start.epochMs) throw new ToolInputError("sleep_end must be after sleep_start.");

      const path = `${SLEEP}/sleep/dailySleep`;
      const current = await ctx.garmin.get(path, { date: a.date });
      if (!current || typeof current !== "object" || !/^[1-9]\d*$/.test(String(current.id ?? ""))) {
        throw new ToolInputError(`No sleep record found for ${a.date}.`);
      }
      // Garmin's "local" epoch values are the wall-clock time encoded as if it were UTC.
      await ctx.garmin.put(`${path}/${current.id}`, {
        ...current,
        sleepStartTimestampGMT: start.epochMs,
        sleepEndTimestampGMT: end.epochMs,
        sleepStartTimestampLocal: Date.parse(`${start.local}Z`),
        sleepEndTimestampLocal: Date.parse(`${end.local}Z`),
      });
      return ctx.garmin.get(path, { date: a.date });
    },
  }),

  // ── Respiration, SpO2 and intensity minutes ────────────────────────────────

  tool({
    name: "get_respiration_data",
    title: "Respiration through a day",
    description:
      "Breathing rate for one day in breaths per minute: waking and sleeping averages, lowest and highest, and the timeline of readings (epoch milliseconds).",
    toolset: "health",
    access: "read",
    core: true,
    maxChars: SERIES_CHARS,
    input: DAY,
    async run(a, ctx) {
      return ctx.garmin.get(`${WELLNESS}/daily/respiration/${a.date ?? (await ctx.today())}`);
    },
  }),

  tool({
    name: "get_daily_respiration_stats",
    title: "Respiration per day for a date range",
    description: "Average waking and sleeping respiration (breaths per minute) for each day between two dates.",
    toolset: "health",
    access: "read",
    input: RANGE,
    run: (a, ctx) => dailySeries(ctx, "respiration", a),
  }),

  tool({
    name: "get_spo2_data",
    title: "Blood oxygen through a day",
    description:
      "Blood oxygen saturation (SpO2, percent) for one day: average, lowest and latest values, the sleep average, the 7-day average and the timeline of readings.",
    toolset: "health",
    access: "read",
    core: true,
    maxChars: SERIES_CHARS,
    input: DAY,
    async run(a, ctx) {
      const data = await ctx.garmin.get(`${WELLNESS}/daily/spo2/${a.date ?? (await ctx.today())}`);
      // Garmin sometimes sends this one average as text.
      const average = typeof data?.lastSevenDaysAvgSpO2 === "string" ? Number(data.lastSevenDaysAvgSpO2) : Number.NaN;
      return Number.isFinite(average) ? { ...data, lastSevenDaysAvgSpO2: average } : data;
    },
  }),

  tool({
    name: "get_intensity_minutes_data",
    title: "Intensity minutes for a day",
    description:
      "Intensity minutes for one day: moderate and vigorous minutes, the running total for the week and the weekly goal, with the timeline of when they were earned.",
    toolset: "health",
    access: "read",
    core: true,
    input: DAY,
    async run(a, ctx) {
      return ctx.garmin.get(`${WELLNESS}/daily/im/${a.date ?? (await ctx.today())}`);
    },
  }),

  tool({
    name: "get_daily_intensity_minutes_stats",
    title: "Intensity minutes per day for a date range",
    description: "Moderate and vigorous intensity minutes for each day between two dates, with the weekly goal.",
    toolset: "health",
    access: "read",
    input: RANGE,
    run: (a, ctx) => dailySeries(ctx, "im", a),
  }),

  tool({
    name: "get_weekly_intensity_minutes",
    title: "Weekly intensity minutes",
    description: "Moderate and vigorous intensity minutes per week between two dates, with the weekly goal and each week's start date.",
    toolset: "health",
    access: "read",
    input: RANGE,
    async run(a, { garmin }) {
      assertRange(a.start_date, a.end_date);
      return garmin.get(`${STATS}/im/weekly/${a.start_date}/${a.end_date}`);
    },
  }),

  tool({
    name: "get_hourly_intensity_minutes",
    title: "Intensity minutes per hour",
    description:
      "Intensity minutes for each hour, for the days of one Monday-to-Sunday week up to and including end_date. Garmin does not answer across a week boundary, so on a Wednesday at most three days (Monday to Wednesday) are available.",
    toolset: "health",
    access: "read",
    input: {
      end_date: dateOrToday("Last day"),
      days: z
        .number()
        .int()
        .min(1)
        .max(7)
        .optional()
        .describe("Number of days to return, counting back from end_date. Defaults to every day of that week so far; cannot reach back past its Monday."),
    },
    async run(a, ctx) {
      const end = a.end_date ?? (await ctx.today());
      // Monday = 1 ... Sunday = 7: how many days of end_date's week have happened by end_date.
      const intoWeek = new Date(`${end}T00:00:00Z`).getUTCDay() || 7;
      if (a.days !== undefined && a.days > intoWeek) {
        throw new ToolInputError(
          `Garmin only returns days inside one Monday-to-Sunday week. ${end} is day ${intoWeek} of its week, so days can be at most ${intoWeek}; ask for the earlier week separately.`,
        );
      }
      return ctx.garmin.get(`/wellness-service/stats/hourly/im/${end}/${a.days ?? intoWeek}`);
    },
  }),

  // ── Hydration and calories ─────────────────────────────────────────────────

  tool({
    name: "get_hydration_data",
    title: "Hydration for a day",
    description: "Water intake for one day in millilitres, with the daily goal and the estimated sweat loss.",
    toolset: "health",
    access: "read",
    core: true,
    input: DAY,
    async run(a, ctx) {
      return ctx.garmin.get(`${SUMMARY}/hydration/daily/${a.date ?? (await ctx.today())}`);
    },
  }),

  tool({
    name: "get_hydration_all_data",
    title: "Hydration details for a day",
    description:
      "Everything Garmin Connect shows on its hydration page for one day: intake, goal, sweat loss and the user's drink container settings. get_hydration_data is the lighter version.",
    toolset: "health",
    access: "read",
    input: DAY,
    async run(a, ctx) {
      return ctx.garmin.get(`${SUMMARY}/hydration/allData/${a.date ?? (await ctx.today())}`);
    },
  }),

  tool({
    name: "add_hydration_data",
    title: "Log water intake",
    description:
      "Add water to a day's hydration log, in millilitres; a negative value takes that amount off again. Logs against now unless a timestamp or a date is given. Returns the day's updated hydration totals.",
    toolset: "health",
    access: "write",
    core: true,
    input: {
      value_in_ml: z.number().min(-10_000).max(10_000).describe("Millilitres to add. Negative subtracts from the day's total."),
      timestamp: timestamp("When the drink was taken"),
      date: date()
        .optional()
        .describe("Day to log against when the time is not known, YYYY-MM-DD; it is logged at midnight. If timestamp is also given, both must fall on the same day."),
    },
    async run(a, ctx) {
      // A date alone means midnight on that day; otherwise the timestamp (or now) decides the day.
      const when = a.timestamp || !a.date ? await ctx.moment(a.timestamp) : undefined;
      if (when && a.date && when.date !== a.date) {
        throw new ToolInputError(`timestamp date (${when.date}) does not match date (${a.date}).`);
      }
      const day = when?.date ?? a.date;
      const result = await ctx.garmin.put(`${SUMMARY}/hydration/log`, {
        calendarDate: day,
        timestampLocal: when?.local ?? `${a.date}T00:00:00.000`,
        valueInML: a.value_in_ml,
        userProfileId: ctx.user.profileId,
      });
      return result ?? done(`Logged ${a.value_in_ml} ml on ${day}.`);
    },
  }),

  tool({
    name: "get_daily_hydration_stats",
    title: "Hydration per day for a date range",
    description: "Water intake for each day between two dates.",
    toolset: "health",
    access: "read",
    input: RANGE,
    run: (a, ctx) => dailySeries(ctx, "hydration", a),
  }),

  tool({
    name: "get_weekly_hydration_stats",
    title: "Weekly hydration totals",
    description: "Water intake totals per week.",
    toolset: "health",
    access: "read",
    input: WEEKS,
    run: (a, ctx) => weeklySeries(ctx, "hydration", a),
  }),

  tool({
    name: "get_calories_daily",
    title: "Calories burned per day for a date range",
    description:
      "Calories burned for each day between two dates, as a compact list of calendarDate, active, resting (BMR) and total, in kilocalories.",
    toolset: "health",
    access: "read",
    input: RANGE,
    async run(a, ctx) {
      const metrics = await wellnessMetrics(ctx, a, [22, 23]);
      const byDate = (key: string) => {
        const values = new Map<string, number>();
        for (const row of metrics[key] ?? []) {
          if (typeof row.calendarDate === "string" && typeof row.value === "number") values.set(row.calendarDate, row.value);
        }
        return values;
      };
      const active = byDate("WELLNESS_ACTIVE_CALORIES");
      const resting = byDate("WELLNESS_BMR_CALORIES");
      return [...new Set([...active.keys(), ...resting.keys()])].sort().map((calendarDate) => {
        const activeKcal = active.get(calendarDate);
        const restingKcal = resting.get(calendarDate);
        return { calendarDate, active: activeKcal, resting: restingKcal, total: (activeKcal ?? 0) + (restingKcal ?? 0) };
      });
    },
  }),

  tool({
    name: "get_weekly_calories_stats",
    title: "Weekly calories burned",
    description: "Resting, active and total calories burned per week.",
    toolset: "health",
    access: "read",
    input: WEEKS,
    run: (a, ctx) => weeklySeries(ctx, "calories", a),
  }),

  // ── Health Snapshot ────────────────────────────────────────────────────────

  tool({
    name: "get_health_snapshots",
    title: "Health Snapshots for a day",
    description: "The Health Snapshot sessions (the two-minute recording of heart rate, HRV, SpO2, respiration and stress) taken on one day.",
    toolset: "health",
    access: "read",
    input: DAY,
    async run(a, ctx) {
      return ctx.garmin.get(`${SNAPSHOT}/summary/${a.date ?? (await ctx.today())}`);
    },
  }),

  tool({
    name: "get_health_snapshots_range",
    title: "Health Snapshots for a date range",
    description: "The Health Snapshot sessions taken between two dates. Each entry carries `activityUuid.uuid`, the id the other snapshot tools need.",
    toolset: "health",
    access: "read",
    input: RANGE,
    async run(a, { garmin }) {
      assertRange(a.start_date, a.end_date);
      return garmin.get(`${SNAPSHOT}/summary/range/${a.start_date}/${a.end_date}`);
    },
  }),

  tool({
    name: "get_health_snapshot",
    title: "One Health Snapshot",
    description: "The summary of a single Health Snapshot session.",
    toolset: "health",
    access: "read",
    input: { date: date("Day the snapshot was taken"), snapshot_uuid: snapshotUuid },
    async run(a, { garmin }) {
      return garmin.get(`${SNAPSHOT}/summary/${a.date}/${a.snapshot_uuid}`);
    },
  }),

  tool({
    name: "get_health_snapshot_epochs",
    title: "Health Snapshot samples",
    description: "The individual samples of one Health Snapshot session: heart rate, HRV, SpO2 and the other readings through the recording.",
    toolset: "health",
    access: "read",
    input: { snapshot_uuid: snapshotUuid },
    async run(a, { garmin }) {
      return garmin.get(`${SNAPSHOT}/epoch/${a.snapshot_uuid}`);
    },
  }),

  tool({
    name: "download_health_snapshot",
    title: "Download a day's Health Snapshot files",
    description: "A download link for the ZIP file holding all Health Snapshot data of one day.",
    toolset: "health",
    access: "read",
    input: DAY,
    async run(a, ctx) {
      const day = a.date ?? (await ctx.today());
      return ctx.downloadLink({ path: `${SNAPSHOT_FILES}/${day}`, filename: `health-snapshot-${day}.zip` });
    },
  }),

  tool({
    name: "download_health_snapshot_session",
    title: "Download one Health Snapshot as FIT",
    description: "A download link for the FIT file of a single Health Snapshot session.",
    toolset: "health",
    access: "read",
    input: { date: date("Day the snapshot was taken"), snapshot_uuid: snapshotUuid },
    async run(a, ctx) {
      return ctx.downloadLink({
        path: `${SNAPSHOT_FILES}/activity/${a.date}/${a.snapshot_uuid}`,
        filename: `health-snapshot-${a.date}-${a.snapshot_uuid}.fit`,
      });
    },
  }),

  // ── ECG ────────────────────────────────────────────────────────────────────

  tool({
    name: "get_ecg_daily",
    title: "ECG recordings per day",
    description: "ECG recordings grouped by day between two dates. Only accounts with the ECG feature have this; others get a not-found error.",
    toolset: "health",
    access: "read",
    input: RANGE,
    async run(a, { garmin }) {
      assertRange(a.start_date, a.end_date);
      return garmin.get(`${ECG}/daily`, { firstDay: a.start_date, lastDay: a.end_date });
    },
  }),

  tool({
    name: "get_ecg_list",
    title: "ECG recordings list",
    description:
      "One page of ECG recordings between two dates, with their ids. Pass the page token from a response to get the next page. Only accounts with the ECG feature have this.",
    toolset: "health",
    access: "read",
    input: {
      start_date: date("First day").default("2021-01-01").describe("First day, YYYY-MM-DD. Defaults to 2021-01-01."),
      end_date: dateOrToday("Last day"),
      page_size: z.number().int().min(1).default(20).describe("Recordings per page (default 20)"),
      page: z.string().min(1).optional().describe("Page token from the previous response. Omit for the first page."),
    },
    async run(a, ctx) {
      const end = a.end_date ?? (await ctx.today());
      assertRange(a.start_date, end);
      return ctx.garmin.get(`${ECG}/list`, { firstDay: a.start_date, lastDay: end, pageSize: a.page_size, page: a.page });
    },
  }),

  tool({
    name: "get_ecg",
    title: "One ECG recording",
    description: "A single ECG recording with its waveform and classification.",
    toolset: "health",
    access: "read",
    input: {
      ecg_id: z
        .string()
        .regex(/^[A-Za-z0-9_-]+$/, "Letters, digits, - and _ only")
        .describe("Id of the recording, from get_ecg_list or get_ecg_daily"),
    },
    async run(a, { garmin }) {
      return garmin.get(`${ECG}/${a.ecg_id}`);
    },
  }),

  // ── Jet lag ────────────────────────────────────────────────────────────────

  tool({
    name: "get_jetlag_status",
    title: "Jet lag guidance for a day",
    description: "Jet Lag Adviser guidance for one day. Empty when the user has no trip around that date.",
    toolset: "health",
    access: "read",
    input: DAY,
    async run(a, ctx) {
      return ctx.garmin.get(`${JETLAG}/status/daily/${a.date ?? (await ctx.today())}`);
    },
  }),

  tool({
    name: "get_jetlag_trips",
    title: "Jet lag trips",
    description: "All Jet Lag Adviser trips with their flights, tripId and each flight's flightId. Daily guidance appears on a trip only once travel has started.",
    toolset: "health",
    access: "read",
    input: {},
    async run(_a, { garmin }) {
      return garmin.get(`${JETLAG}/trip/all`);
    },
  }),

  tool({
    name: "add_jetlag_trip",
    title: "Add a jet lag trip",
    description:
      "Create a Jet Lag Adviser trip from its flights, so Garmin can give guidance on adapting to the new time zone. Returns the trip with its tripId and a flightId per flight. Garmin refuses a trip whose dates overlap an existing one.",
    toolset: "health",
    access: "write",
    input: { start_date: date("First day of the trip"), end_date: date("Last day of the trip"), flights },
    async run(a, ctx) {
      assertRange(a.start_date, a.end_date);
      const trip = await ctx.garmin.post(`${JETLAG}/trip`, {
        startDate: a.start_date,
        endDate: a.end_date,
        flights: a.flights,
        userId: ctx.user.profileId,
      });
      return trip ?? done(`Created jet lag trip from ${a.start_date} to ${a.end_date}.`);
    },
  }),

  tool({
    name: "update_jetlag_trip",
    title: "Replace a jet lag trip",
    description:
      "Replace a Jet Lag Adviser trip: its dates and its whole flight list. Send every flight that should remain, each with the flightId that get_jetlag_trips returned; flights left out are removed.",
    toolset: "health",
    access: "write",
    input: {
      trip_id: id("tripId of the trip, from get_jetlag_trips"),
      start_date: date("First day of the trip"),
      end_date: date("Last day of the trip"),
      flights,
    },
    async run(a, ctx) {
      assertRange(a.start_date, a.end_date);
      const tripId = Number(a.trip_id);
      const result = await ctx.garmin.put(`${JETLAG}/trip`, {
        startDate: a.start_date,
        endDate: a.end_date,
        flights: a.flights.map((flight) => ({ ...flight, tripId })),
        userId: ctx.user.profileId,
        tripId,
      });
      return result ?? done(`Updated jet lag trip ${tripId}.`);
    },
  }),

  tool({
    name: "delete_jetlag_trip",
    title: "Delete a jet lag trip",
    description: "Delete a Jet Lag Adviser trip and its flights by tripId (from get_jetlag_trips).",
    toolset: "health",
    access: "delete",
    input: { trip_id: id("tripId of the trip, from get_jetlag_trips") },
    async run(a, { garmin }) {
      await garmin.delete(`${JETLAG}/trip/${a.trip_id}`);
      return done(`Deleted jet lag trip ${a.trip_id}.`);
    },
  }),
];
