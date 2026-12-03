import { z } from "zod";
import { assertRange, date, dateOrToday, done, id, tool, ToolInputError, type AnyTool } from "../define";

/** Performance metrics: VO2 max, training status and readiness, thresholds, zones, acclimation, fitness age. */

const METRICS = "/metrics-service/metrics";
const BIOMETRIC = "/biometric-service";
const FITNESS_STATS = "/fitnessstats-service";
const FITNESS_AGE = "/fitnessage-service";

const range = { start_date: date("First day"), end_date: date("Last day") };

const sportKey = (what: string) =>
  z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z_]+$/, "Letters and underscores only, e.g. CYCLING")
    .describe(what);

const lowerCase = (what: string) => z.string().trim().toLowerCase().describe(what);

const exerciseType = (what: string) =>
  z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z0-9_]+$/, "Letters, digits and underscores only, e.g. BENCH_PRESS")
    .describe(what);

const zoneList = (what: string) => z.array(z.record(z.string(), z.unknown())).min(1).describe(what);

/** For tools that take one day or a range: a range needs both ends. */
function rangeStart(start: string | undefined, end: string): string {
  if (start === undefined) throw new ToolInputError("end_date needs start_date as well.");
  assertRange(start, end);
  return start;
}

export const metricsTools: AnyTool[] = [
  tool({
    name: "get_max_metrics",
    title: "VO2 max for a day",
    description:
      "VO2 max (running and cycling) and related max metrics recorded on one day. Empty when the estimate was not updated that day; get_max_metrics_latest returns the current value.",
    toolset: "metrics",
    access: "read",
    core: true,
    input: { date: dateOrToday() },
    async run(a, ctx) {
      const day = a.date ?? (await ctx.today());
      return ctx.garmin.get(`${METRICS}/maxmet/daily/${day}/${day}`);
    },
  }),

  tool({
    name: "get_max_metrics_range",
    title: "VO2 max over a date range",
    description:
      "VO2 max history between two dates, per day or aggregated per week or month, optionally for one sport. Use for VO2 max trends.",
    toolset: "metrics",
    access: "read",
    input: {
      ...range,
      aggregation: z.enum(["daily", "weekly", "monthly"]).default("daily").describe("Bucket size"),
      sport: lowerCase("Sport filter such as running or cycling. Omit for all sports.").optional(),
    },
    async run(a, { garmin }) {
      assertRange(a.start_date, a.end_date);
      return garmin.get(`${METRICS}/maxmet/${a.aggregation}/${a.start_date}/${a.end_date}`, { sport: a.sport || undefined });
    },
  }),

  tool({
    name: "get_functional_threshold_power_range",
    title: "Functional threshold power history",
    description:
      "Functional threshold power (watts) for one sport between two dates. Use for FTP trends; get_cycling_ftp returns only the latest cycling value.",
    toolset: "metrics",
    access: "read",
    input: {
      ...range,
      sport: sportKey("Sport key such as RUNNING or CYCLING").default("RUNNING"),
      aggregation: z.enum(["daily", "weekly", "monthly", "yearly"]).default("daily").describe("Bucket size"),
    },
    async run(a, { garmin }) {
      assertRange(a.start_date, a.end_date);
      return garmin.get(`${BIOMETRIC}/stats/functionalThresholdPower/range/${a.start_date}/${a.end_date}`, {
        sport: a.sport,
        aggregation: a.aggregation,
        aggregationStrategy: "LATEST",
      });
    },
  }),

  tool({
    name: "get_lactate_threshold",
    title: "Running lactate threshold",
    description:
      "Running lactate threshold: speed, heart rate (bpm) and power. Without dates it returns the latest values; with start_date it returns the history of each over the range.",
    toolset: "metrics",
    access: "read",
    core: true,
    input: {
      start_date: date("First day of the history").optional().describe("First day of the history, YYYY-MM-DD. Omit for the latest values."),
      end_date: date("Last day of the history").optional().describe("Last day of the history, YYYY-MM-DD. Defaults to today; needs start_date."),
      aggregation: z
        .enum(["daily", "weekly", "monthly", "yearly"])
        .default("daily")
        .describe("Bucket size for the history; ignored for the latest values"),
    },
    async run(a, ctx) {
      const { garmin } = ctx;
      if (a.start_date === undefined) {
        if (a.end_date !== undefined) throw new ToolInputError("end_date needs start_date as well. Omit both for the latest values.");
        const power = await garmin.get(`${BIOMETRIC}/biometric/powerToWeight/latest/${await ctx.today()}`, { sport: "Running" });
        const entries = await garmin.get(`${BIOMETRIC}/biometric/latestLactateThreshold`);
        // Garmin answers with several near-identical entries, each carrying part of the picture.
        const merged: Record<string, unknown> = {};
        for (const entry of Array.isArray(entries) ? entries : []) {
          if (entry?.speed != null) {
            merged.userProfilePK = entry.userProfilePK;
            merged.version = entry.version;
            merged.calendarDate = entry.calendarDate;
            merged.sequence = entry.sequence;
            merged.speed = entry.speed;
          }
          const heartRate = entry?.heartRate || entry?.hearRate;
          if (heartRate != null) merged.heartRate = heartRate;
          if (entry?.heartRateCycling != null) merged.heartRateCycling = entry.heartRateCycling;
        }
        const powerEntry = Array.isArray(power) ? (power[0] ?? {}) : power && typeof power === "object" ? power : {};
        return { speed_and_heart_rate: merged, power: powerEntry };
      }
      const end = a.end_date ?? (await ctx.today());
      assertRange(a.start_date, end);
      const query = { sport: "RUNNING", aggregation: a.aggregation, aggregationStrategy: "LATEST" };
      const stats = `${BIOMETRIC}/stats`;
      const power = await garmin.get(`${stats}/functionalThresholdPower/range/${a.start_date}/${end}`, query);
      const speed = await garmin.get(`${stats}/lactateThresholdSpeed/range/${a.start_date}/${end}`, query);
      const heartRate = await garmin.get(`${stats}/lactateThresholdHeartRate/range/${a.start_date}/${end}`, query);
      return { speed, heart_rate: heartRate, power };
    },
  }),

  tool({
    name: "get_training_readiness",
    title: "Training readiness for a day",
    description:
      "Training readiness score (0-100) for one day with its factors: sleep, recovery time, HRV status, acute load and stress history. There is one entry per recalculation during the day; see inputContext.",
    toolset: "metrics",
    access: "read",
    core: true,
    input: { date: dateOrToday() },
    async run(a, ctx) {
      return ctx.garmin.get(`${METRICS}/trainingreadiness/${a.date ?? (await ctx.today())}`);
    },
  }),

  tool({
    name: "get_morning_training_readiness",
    title: "Morning training readiness",
    description:
      "The training readiness snapshot taken right after waking (the Morning Report score) for one day. Falls back to the day's first entry when the device does not label its snapshots.",
    toolset: "metrics",
    access: "read",
    input: { date: dateOrToday() },
    async run(a, ctx) {
      const data = await ctx.garmin.get(`${METRICS}/trainingreadiness/${a.date ?? (await ctx.today())}`);
      if (!Array.isArray(data)) return data ?? null;
      return data.find((entry) => entry?.inputContext === "AFTER_WAKEUP_RESET") ?? data[0] ?? null;
    },
  }),

  tool({
    name: "get_training_four_week_load_balance",
    title: "Four-week training load focus",
    description:
      "Training load balance (load focus) for the four weeks ending on a date: anaerobic, high aerobic and low aerobic load against their target ranges, with Garmin's feedback phrase.",
    toolset: "metrics",
    access: "read",
    core: true,
    input: { date: dateOrToday("Last day of the four-week period") },
    async run(a, ctx) {
      return ctx.garmin.get(`${METRICS}/trainingloadbalance/latest/${a.date ?? (await ctx.today())}`);
    },
  }),

  tool({
    name: "get_daily_training_status",
    title: "Training status for one day",
    description: "The training status phrase and the acute and chronic training load (ACWR) as of one day.",
    toolset: "metrics",
    access: "read",
    input: { date: dateOrToday() },
    async run(a, ctx) {
      return ctx.garmin.get(`${METRICS}/trainingstatus/daily/${a.date ?? (await ctx.today())}`);
    },
  }),

  tool({
    name: "get_endurance_score",
    title: "Endurance score",
    description:
      "Endurance score for one day, or with end_date the scores over a range aggregated per day or week. Use for the current endurance level and its trend.",
    toolset: "metrics",
    access: "read",
    core: true,
    input: {
      start_date: dateOrToday("The day, or the first day of a range"),
      end_date: date("Last day").optional().describe("Last day of a range, YYYY-MM-DD. Omit for a single day's precise values."),
      aggregation: z.enum(["daily", "weekly"]).default("weekly").describe("Bucket size for a range; ignored for a single day"),
    },
    async run(a, ctx) {
      if (a.end_date === undefined) {
        return ctx.garmin.get(`${METRICS}/endurancescore`, { calendarDate: a.start_date ?? (await ctx.today()) });
      }
      return ctx.garmin.get(`${METRICS}/endurancescore/stats`, {
        startDate: rangeStart(a.start_date, a.end_date),
        endDate: a.end_date,
        aggregation: a.aggregation,
      });
    },
  }),

  tool({
    name: "get_running_tolerance",
    title: "Running tolerance",
    description:
      "Running tolerance between two dates, per day or per week: the running impact load actually done against the load the body is adapted to.",
    toolset: "metrics",
    access: "read",
    input: {
      ...range,
      aggregation: z.enum(["daily", "weekly"]).default("weekly").describe("Bucket size"),
    },
    async run(a, { garmin }) {
      assertRange(a.start_date, a.end_date);
      return garmin.get(`${METRICS}/runningtolerance/stats`, {
        startDate: a.start_date,
        endDate: a.end_date,
        aggregation: a.aggregation,
      });
    },
  }),

  tool({
    name: "get_race_predictions",
    title: "Race time predictions",
    description:
      "Predicted race times, in seconds, for 5K, 10K, half marathon and marathon. Without arguments it returns the latest prediction; with start_date, end_date and type it returns the daily or monthly history (at most one year).",
    toolset: "metrics",
    access: "read",
    core: true,
    input: {
      start_date: date("First day of the history").optional().describe("First day of the history, YYYY-MM-DD. Omit all three arguments for the latest prediction."),
      end_date: date("Last day of the history").optional().describe("Last day of the history, YYYY-MM-DD, at most one year after start_date"),
      type: z
        .enum(["daily", "monthly"])
        .optional()
        .describe("daily: one prediction per day in the range. monthly: one aggregated prediction per month. Required with the dates."),
    },
    async run(a, { garmin }) {
      if (a.start_date === undefined && a.end_date === undefined && a.type === undefined) {
        return garmin.get(`${METRICS}/racepredictions/latest/{displayName}`);
      }
      if (a.start_date === undefined || a.end_date === undefined || a.type === undefined) {
        throw new ToolInputError("Pass start_date, end_date and type together, or none of them for the latest prediction.");
      }
      assertRange(a.start_date, a.end_date, 367);
      return garmin.get(`${METRICS}/racepredictions/${a.type}/{displayName}`, {
        fromCalendarDate: a.start_date,
        toCalendarDate: a.end_date,
      });
    },
  }),

  tool({
    name: "get_training_status",
    title: "Training status",
    description:
      "Aggregated training status as of a date: the status itself (productive, maintaining, unproductive and so on), latest VO2 max, training load balance and heat and altitude acclimation. Start here for how training is going.",
    toolset: "metrics",
    access: "read",
    core: true,
    input: { date: dateOrToday() },
    async run(a, ctx) {
      return ctx.garmin.get(`${METRICS}/trainingstatus/aggregated/${a.date ?? (await ctx.today())}`);
    },
  }),

  tool({
    name: "get_fitnessage_data",
    title: "Fitness age",
    description:
      "Fitness age as of a date next to chronological age, with the components that drive it. get_fitness_age_details adds the achievable target for each component.",
    toolset: "metrics",
    access: "read",
    core: true,
    input: { date: dateOrToday() },
    async run(a, ctx) {
      return ctx.garmin.get(`${FITNESS_AGE}/fitnessage/${a.date ?? (await ctx.today())}`);
    },
  }),

  tool({
    name: "get_hill_score",
    title: "Hill score",
    description:
      "Hill score (uphill running strength and endurance) for one day, or with end_date the daily scores over a range.",
    toolset: "metrics",
    access: "read",
    core: true,
    input: {
      start_date: dateOrToday("The day, or the first day of a range"),
      end_date: date("Last day").optional().describe("Last day of a range, YYYY-MM-DD. Omit for a single day."),
    },
    async run(a, ctx) {
      if (a.end_date === undefined) {
        return ctx.garmin.get(`${METRICS}/hillscore`, { calendarDate: a.start_date ?? (await ctx.today()) });
      }
      return ctx.garmin.get(`${METRICS}/hillscore/stats`, {
        startDate: rangeStart(a.start_date, a.end_date),
        endDate: a.end_date,
        aggregation: "daily",
      });
    },
  }),

  tool({
    name: "get_cycling_ftp",
    title: "Latest cycling FTP",
    description: "The latest cycling functional threshold power, in watts, with the date it was set.",
    toolset: "metrics",
    access: "read",
    core: true,
    input: {},
    async run(_a, { garmin }) {
      return garmin.get(`${BIOMETRIC}/biometric/latestFunctionalThresholdPower/CYCLING`);
    },
  }),

  tool({
    name: "get_heart_rate_zones",
    title: "Heart rate zones",
    description:
      "Configured heart rate zones for every sport profile: the floor of each zone in bpm, the max and resting heart rate used, and the calculation method.",
    toolset: "metrics",
    access: "read",
    core: true,
    input: {},
    async run(_a, { garmin }) {
      return garmin.get(`${BIOMETRIC}/heartRateZones`);
    },
  }),

  tool({
    name: "get_power_zones",
    title: "Power zones for all sports",
    description: "Configured power zones for every supported sport: the floor of each zone in watts and the functional threshold power they are based on.",
    toolset: "metrics",
    access: "read",
    input: {},
    async run(_a, { garmin }) {
      return garmin.get(`${BIOMETRIC}/powerZones/sports/all`);
    },
  }),

  tool({
    name: "get_power_zones_for_sport",
    title: "Power zones for one sport",
    description: "Configured power zones (zone floors in watts and the functional threshold power) for one sport.",
    toolset: "metrics",
    access: "read",
    input: { sport: sportKey("Sport key such as CYCLING or RUNNING") },
    async run(a, { garmin }) {
      return garmin.get(`${BIOMETRIC}/powerZones/sport/${a.sport}`);
    },
  }),

  tool({
    name: "get_max_metrics_latest",
    title: "Latest VO2 max",
    description:
      "The most recent VO2 max record on or before a date: generic (running), cycling, and heat and altitude acclimation. Use for the current VO2 max.",
    toolset: "metrics",
    access: "read",
    input: { date: dateOrToday("Look for the latest record on or before this date") },
    async run(a, ctx) {
      return ctx.garmin.get(`${METRICS}/maxmet/latest/${a.date ?? (await ctx.today())}`);
    },
  }),

  tool({
    name: "get_training_readiness_range",
    title: "Training readiness over a date range",
    description:
      "Training readiness entries between two dates. Several entries per day are possible, one per recalculation; see inputContext.",
    toolset: "metrics",
    access: "read",
    input: range,
    async run(a, { garmin }) {
      assertRange(a.start_date, a.end_date);
      return garmin.get(`${METRICS}/trainingreadiness/${a.start_date}/${a.end_date}`);
    },
  }),

  tool({
    name: "get_weekly_training_status",
    title: "Weekly training status history",
    description: "Weekly training status and training load history between two dates, the series behind the Training Status page.",
    toolset: "metrics",
    access: "read",
    input: range,
    async run(a, { garmin }) {
      assertRange(a.start_date, a.end_date);
      return garmin.get(`${METRICS}/trainingstatus/weekly/{displayName}`, {
        fromCalendarDate: a.start_date,
        toCalendarDate: a.end_date,
      });
    },
  }),

  tool({
    name: "get_heat_altitude_acclimation",
    title: "Heat and altitude acclimation",
    description: "The latest heat acclimation and altitude acclimation values on or before a date.",
    toolset: "metrics",
    access: "read",
    input: { date: dateOrToday("Look for the latest record on or before this date") },
    async run(a, ctx) {
      return ctx.garmin.get(`${METRICS}/heataltitudeacclimation/latest/${a.date ?? (await ctx.today())}`);
    },
  }),

  tool({
    name: "get_heat_altitude_acclimation_range",
    title: "Heat and altitude acclimation history",
    description: "Heat and altitude acclimation between two dates, per day, week or month.",
    toolset: "metrics",
    access: "read",
    input: {
      ...range,
      aggregation: z.enum(["daily", "weekly", "monthly"]).default("daily").describe("Bucket size"),
    },
    async run(a, { garmin }) {
      assertRange(a.start_date, a.end_date);
      return garmin.get(`${METRICS}/heataltitudeacclimation/${a.aggregation}/${a.start_date}/${a.end_date}`);
    },
  }),

  tool({
    name: "get_cycling_ability",
    title: "Cycling ability",
    description: "The latest Cycling Ability profile (rider type and strengths) on or before a date.",
    toolset: "metrics",
    access: "read",
    input: { date: dateOrToday("Look for the latest profile on or before this date") },
    async run(a, ctx) {
      return ctx.garmin.get(`${METRICS}/cycling-ability/latest`, { calendarDate: a.date ?? (await ctx.today()) });
    },
  }),

  tool({
    name: "get_cycling_ability_range",
    title: "Cycling ability history",
    description: "Cycling Ability history between two dates, as a map keyed by date.",
    toolset: "metrics",
    access: "read",
    input: {
      ...range,
      aggregation: z.string().trim().toUpperCase().default("DAILY").describe("Bucket size as Garmin names it, e.g. DAILY"),
    },
    async run(a, { garmin }) {
      assertRange(a.start_date, a.end_date);
      return garmin.get(`${METRICS}/cycling-ability`, {
        startDate: a.start_date,
        endDate: a.end_date,
        aggregation: a.aggregation,
      });
    },
  }),

  tool({
    name: "get_running_economy",
    title: "Running economy",
    description: "The latest Running Economy score on or before a date. Empty when no compatible device has recorded one.",
    toolset: "metrics",
    access: "read",
    input: { date: dateOrToday("Look for the latest score on or before this date") },
    async run(a, ctx) {
      return ctx.garmin.get(`${METRICS}/runningeconomy/latest/${a.date ?? (await ctx.today())}`);
    },
  }),

  tool({
    name: "get_running_economy_range",
    title: "Running economy history",
    description: "Running Economy scores between two dates, per day or per week.",
    toolset: "metrics",
    access: "read",
    input: {
      ...range,
      aggregation: z.enum(["daily", "weekly"]).default("daily").describe("Bucket size"),
    },
    async run(a, { garmin }) {
      assertRange(a.start_date, a.end_date);
      return garmin.get(`${METRICS}/runningeconomy/${a.aggregation}`, { startDate: a.start_date, endDate: a.end_date });
    },
  }),

  tool({
    name: "get_stamina_curve",
    title: "Stamina curve",
    description: "The latest stamina curve for running or cycling on or before a date.",
    toolset: "metrics",
    access: "read",
    input: {
      date: dateOrToday("Look for the latest curve on or before this date"),
      sport_type: lowerCase("Sport: running or cycling").default("running"),
    },
    async run(a, ctx) {
      return ctx.garmin.get(`${METRICS}/stamina-curve/latest`, {
        calendarDate: a.date ?? (await ctx.today()),
        sportType: a.sport_type,
      });
    },
  }),

  tool({
    name: "update_heart_rate_zones",
    title: "Update heart rate zones",
    description:
      "Replace the heart rate zone settings of one or more sports. Read the current objects with get_heart_rate_zones_v2, change the fields you need (trainingMethod HR_MAX, HR_RESERVE or LACTATE_THRESHOLD, maxHeartRateUsed, restingHeartRateUsed, lactateThresholdHeartRateUsed, zone1Floor to zone5Floor, in bpm) and pass back the complete objects of only the sports you changed.",
    toolset: "metrics",
    access: "write",
    input: {
      zones: zoneList("Per-sport zone objects from get_heart_rate_zones_v2, complete, with the changed fields edited"),
    },
    async run(a, { garmin }) {
      const result = await garmin.put(`${BIOMETRIC}/heartRateZones/`, a.zones);
      return result ?? done(`Updated heart rate zones for ${a.zones.length} sport(s).`);
    },
  }),

  tool({
    name: "update_power_zones",
    title: "Update power zones",
    description:
      "Replace the power zone settings of one or more sports. Read the current objects with get_power_zones, change functionalThresholdPower or zone1Floor to zone7Floor (watts) and pass back the complete objects.",
    toolset: "metrics",
    access: "write",
    input: {
      zones: zoneList("Per-sport zone objects from get_power_zones, complete, with the changed fields edited"),
    },
    async run(a, { garmin }) {
      const result = await garmin.put(`${BIOMETRIC}/powerZones/all`, a.zones);
      return result ?? done(`Updated power zones for ${a.zones.length} sport(s).`);
    },
  }),

  tool({
    name: "get_heart_rate_zones_v2",
    title: "Heart rate zones, editable form",
    description:
      "Heart rate zones per sport in the form update_heart_rate_zones accepts. Read these before changing zones; for a plain look at the zones use get_heart_rate_zones.",
    toolset: "metrics",
    access: "read",
    input: {
      generate_defaults: z.boolean().default(false).describe("Also return Garmin's default zones for sports that have none configured"),
    },
    async run(a, { garmin }) {
      return garmin.get(`${BIOMETRIC}/heartRateZones/v2`, { generateDefaults: a.generate_defaults });
    },
  }),

  tool({
    name: "get_biometric_stats",
    title: "Biometric statistics",
    description:
      "Aggregated biometric statistics (weight, body fat, lactate threshold and similar) per day, week, month or year between two dates.",
    toolset: "metrics",
    access: "read",
    input: {
      ...range,
      aggregation: z.enum(["daily", "weekly", "monthly", "yearly"]).default("daily").describe("Bucket size"),
      user_first_day: lowerCase("First day of the week for weekly buckets, e.g. monday or sunday").default("monday"),
    },
    async run(a, { garmin }) {
      assertRange(a.start_date, a.end_date);
      return garmin.get(`${BIOMETRIC}/stats`, {
        aggregation: a.aggregation,
        userFirstDay: a.user_first_day,
        startDate: a.start_date,
        endDate: a.end_date,
      });
    },
  }),

  tool({
    name: "get_critical_swim_speed",
    title: "Critical swim speed",
    description: "The latest Critical Swim Speed on or before a date. Empty when none has been recorded.",
    toolset: "metrics",
    access: "read",
    input: { date: dateOrToday("Look for the latest value on or before this date") },
    async run(a, ctx) {
      return ctx.garmin.get(`${BIOMETRIC}/criticalSwimSpeed/latest/${a.date ?? (await ctx.today())}`);
    },
  }),

  tool({
    name: "get_critical_swim_speed_range",
    title: "Critical swim speed history",
    description: "Critical Swim Speed values between two dates.",
    toolset: "metrics",
    access: "read",
    input: {
      ...range,
      aggregation: z.string().optional().describe("Bucket size such as daily, weekly or monthly. Omit for Garmin's default."),
    },
    async run(a, { garmin }) {
      assertRange(a.start_date, a.end_date);
      return garmin.get(`${BIOMETRIC}/criticalSwimSpeed/range/${a.start_date}/${a.end_date}`, {
        aggregation: a.aggregation || undefined,
      });
    },
  }),

  tool({
    name: "get_glucose_data",
    title: "Glucose readings for a day",
    description: "Blood glucose readings logged on one day.",
    toolset: "metrics",
    access: "read",
    input: { date: dateOrToday() },
    async run(a, ctx) {
      return ctx.garmin.get(`${BIOMETRIC}/biometric/glucose/${a.date ?? (await ctx.today())}`);
    },
  }),

  tool({
    name: "get_glucose_data_range",
    title: "Glucose readings for a date range",
    description: "Blood glucose readings logged between two dates.",
    toolset: "metrics",
    access: "read",
    input: range,
    async run(a, { garmin }) {
      assertRange(a.start_date, a.end_date);
      return garmin.get(`${BIOMETRIC}/biometric/glucose/${a.start_date}/${a.end_date}`);
    },
  }),

  tool({
    name: "get_current_biometrics",
    title: "Current biometric profile",
    description: "The user's current biometric profile: height, weight, VO2 max, lactate threshold and functional threshold power.",
    toolset: "metrics",
    access: "read",
    input: {},
    async run(_a, { garmin }) {
      return garmin.get("/userprofile-service/biometric/current/{displayName}");
    },
  }),

  tool({
    name: "get_power_curve",
    title: "Power curve",
    description: "Best average power, in watts, for each duration between two dates. Defaults to cycling.",
    toolset: "metrics",
    access: "read",
    input: {
      ...range,
      sport: lowerCase("Sport such as cycling or running").default("cycling"),
    },
    async run(a, { garmin }) {
      assertRange(a.start_date, a.end_date);
      return garmin.get(`${FITNESS_STATS}/powerCurve`, { startDate: a.start_date, endDate: a.end_date, sport: a.sport });
    },
  }),

  tool({
    name: "get_one_rep_max",
    title: "One-rep-max estimates",
    description:
      "Current estimated one-rep-max values from strength training as of a date, for every exercise or for one exercise type.",
    toolset: "metrics",
    access: "read",
    input: {
      date: dateOrToday(),
      exercise_type: exerciseType("Exercise type key such as BENCH_PRESS. Omit for all exercises.").optional(),
    },
    async run(a, ctx) {
      const day = a.date ?? (await ctx.today());
      const base = `${FITNESS_STATS}/vbt-stats/one-rep-max`;
      return ctx.garmin.get(a.exercise_type ? `${base}/${a.exercise_type}/current/${day}` : `${base}/current/${day}`);
    },
  }),

  tool({
    name: "get_one_rep_max_history",
    title: "One-rep-max history",
    description: "Estimated one-rep-max for one exercise type between two dates, per day or per month.",
    toolset: "metrics",
    access: "read",
    input: {
      exercise_type: exerciseType("Exercise type key such as BENCH_PRESS"),
      ...range,
      aggregation: z.enum(["daily", "monthly"]).default("daily").describe("Bucket size"),
    },
    async run(a, { garmin }) {
      assertRange(a.start_date, a.end_date);
      return garmin.get(`${FITNESS_STATS}/vbt-stats/one-rep-max/${a.exercise_type}/${a.aggregation}`, {
        startDate: a.start_date,
        endDate: a.end_date,
      });
    },
  }),

  tool({
    name: "get_fitness_age_details",
    title: "Fitness age details",
    description:
      "Fitness age as of a date with each component and the achievable target for it. The richer variant of get_fitnessage_data.",
    toolset: "metrics",
    access: "read",
    input: { date: dateOrToday() },
    async run(a, ctx) {
      return ctx.garmin.get(`${FITNESS_AGE}/fitnessage/v2/${a.date ?? (await ctx.today())}`);
    },
  }),

  tool({
    name: "get_fitness_age_daily",
    title: "Daily fitness age history",
    description: "Fitness age per day between two dates, with resting heart rate, body fat and its other inputs.",
    toolset: "metrics",
    access: "read",
    input: range,
    async run(a, { garmin }) {
      assertRange(a.start_date, a.end_date);
      return garmin.get(`${FITNESS_AGE}/stats/daily/${a.start_date}/${a.end_date}`);
    },
  }),

  tool({
    name: "get_fitness_age_weekly",
    title: "Weekly fitness age history",
    description: "Fitness age per week for a number of weeks ending on a date.",
    toolset: "metrics",
    access: "read",
    input: {
      end_date: dateOrToday("Last day of the window"),
      weeks: z.number().int().positive().default(52).describe("Number of weeks of history (default 52)"),
    },
    async run(a, ctx) {
      return ctx.garmin.get(`${FITNESS_AGE}/stats/weekly/${a.end_date ?? (await ctx.today())}/${a.weeks}`);
    },
  }),

  tool({
    name: "get_spo2_acclimation_data",
    title: "Pulse ox with acclimation",
    description:
      "One day's pulse ox (SpO2) readings together with altitude acclimation values. A superset of the plain daily SpO2 data.",
    toolset: "metrics",
    access: "read",
    input: { date: dateOrToday() },
    async run(a, ctx) {
      return ctx.garmin.get(`/wellness-service/wellness/daily/spo2acclimation/${a.date ?? (await ctx.today())}`);
    },
  }),

  tool({
    name: "get_acclimation_stats",
    title: "SpO2 acclimation statistics",
    description: "Daily SpO2 acclimation statistics between two dates.",
    toolset: "metrics",
    access: "read",
    input: range,
    async run(a, { garmin }) {
      assertRange(a.start_date, a.end_date);
      return garmin.get("/wellness-service/stats/daily/acclimation", { fromDate: a.start_date, untilDate: a.end_date });
    },
  }),

  tool({
    name: "get_activity_power_curve",
    title: "Power curve of an activity",
    description: "Best average power, in watts, for each duration within one activity. Empty when the activity has no power data.",
    toolset: "metrics",
    access: "read",
    input: { activity_id: id("Activity id") },
    async run(a, { garmin }) {
      return garmin.get(`/activity-service/activity/${a.activity_id}/powerCurve`);
    },
  }),
];
