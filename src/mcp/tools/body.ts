import { z } from "zod";
import { encodeWeightFit } from "../../lib/fit";
import {
  addDays,
  assertRange,
  date,
  dateOrToday,
  done,
  id,
  timestamp,
  tool,
  ToolInputError,
  type AnyTool,
} from "../define";

/** Weight, body composition and blood pressure. */

const WEIGHT = "/weight-service";
const BLOOD_PRESSURE = "/bloodpressure-service/bloodpressure";

export const bodyTools: AnyTool[] = [
  tool({
    name: "get_body_composition",
    title: "Body composition for a date range",
    description:
      "Weight, BMI, body fat, body water, bone and muscle mass readings between two dates, with the average over the range. Use for weight trends from a Garmin Index scale or manual entries.",
    toolset: "body",
    access: "read",
    core: true,
    input: {
      start_date: date("First day"),
      end_date: date("Last day").optional().describe("Last day, YYYY-MM-DD. Defaults to start_date."),
    },
    async run(a, { garmin }) {
      const end = a.end_date ?? a.start_date;
      assertRange(a.start_date, end);
      return garmin.get(`${WEIGHT}/weight/dateRange`, { startDate: a.start_date, endDate: end });
    },
  }),

  tool({
    name: "get_stats_and_body",
    title: "Daily summary plus body composition",
    description:
      "One day's activity summary (steps, calories, heart rate, stress, Body Battery) merged with that day's average body composition.",
    toolset: "body",
    access: "read",
    input: { date: dateOrToday() },
    async run(a, ctx) {
      const day = a.date ?? (await ctx.today());
      const [stats, body] = await Promise.all([
        ctx.garmin.get<Record<string, unknown>>("/usersummary-service/usersummary/daily/{displayName}", { calendarDate: day }),
        ctx.garmin.get<Record<string, unknown>>(`${WEIGHT}/weight/dateRange`, { startDate: day, endDate: day }),
      ]);
      const average = body?.totalAverage;
      return { ...(stats ?? {}), ...(average && typeof average === "object" ? average : {}) };
    },
  }),

  tool({
    name: "get_weigh_ins",
    title: "Weigh-ins for a date range",
    description: "Every individual weigh-in between two dates, grouped by day, including each entry's samplePk (needed to delete one).",
    toolset: "body",
    access: "read",
    core: true,
    input: { start_date: date("First day"), end_date: date("Last day") },
    async run(a, { garmin }) {
      assertRange(a.start_date, a.end_date);
      return garmin.get(`${WEIGHT}/weight/range/${a.start_date}/${a.end_date}`, { includeAll: true });
    },
  }),

  tool({
    name: "get_daily_weigh_ins",
    title: "Weigh-ins for one day",
    description: "All weigh-ins recorded on one day, with each entry's samplePk.",
    toolset: "body",
    access: "read",
    input: { date: dateOrToday() },
    async run(a, ctx) {
      return ctx.garmin.get(`${WEIGHT}/weight/dayview/${a.date ?? (await ctx.today())}`, { includeAll: true });
    },
  }),

  tool({
    name: "get_latest_weight",
    title: "Latest weight",
    description: "The most recent weight reading on or before a date.",
    toolset: "body",
    access: "read",
    input: { date: dateOrToday("Look for the latest reading on or before this date") },
    async run(a, ctx) {
      return ctx.garmin.get(`${WEIGHT}/weight/latest`, { date: a.date ?? (await ctx.today()), ignorePriority: "true" });
    },
  }),

  tool({
    name: "get_first_weight",
    title: "First recorded weight",
    description: "The earliest weight reading in the account. Useful as the starting point of a long-term trend.",
    toolset: "body",
    access: "read",
    input: {},
    async run(_a, { garmin }) {
      return garmin.get(`${WEIGHT}/weight/first`);
    },
  }),

  tool({
    name: "get_daily_last_weight",
    title: "Last weight of each day",
    description: "One reading per day (the last of that day) between two dates. Compact input for a weight chart.",
    toolset: "body",
    access: "read",
    input: { start_date: date("First day"), end_date: date("Last day") },
    async run(a, { garmin }) {
      assertRange(a.start_date, a.end_date);
      return garmin.get(`${WEIGHT}/weight/daily/last`, { startDate: a.start_date, endDate: a.end_date });
    },
  }),

  tool({
    name: "get_weight_snapshot",
    title: "Weight change over a range",
    description: "Start weight, end weight and the change between two dates.",
    toolset: "body",
    access: "read",
    input: { start_date: date("First day"), end_date: date("Last day") },
    async run(a, { garmin }) {
      assertRange(a.start_date, a.end_date);
      return garmin.get(`${WEIGHT}/weight/daterangesnapshot`, { startDate: a.start_date, endDate: a.end_date });
    },
  }),

  tool({
    name: "get_weekly_weight",
    title: "Weekly weight averages for a year",
    description: "Weekly weight averages for the 52 weeks ending on a date.",
    toolset: "body",
    access: "read",
    input: { end_date: dateOrToday("Last day of the year-long window") },
    async run(a, ctx) {
      const end = a.end_date ?? (await ctx.today());
      return ctx.garmin.get(`${WEIGHT}/weight/weeklyRange/${addDays(end, -363)}/${end}`);
    },
  }),

  tool({
    name: "get_power_to_weight_range",
    title: "Power-to-weight ratio over time",
    description: "Cycling or running power-to-weight (W/kg) between two dates.",
    toolset: "body",
    access: "read",
    input: {
      start_date: date("First day"),
      end_date: date("Last day"),
      aggregation: z.enum(["daily", "weekly", "monthly"]).default("daily").describe("Bucket size"),
      sport: z
        .string()
        .regex(/^[A-Z_]+$/, "Upper-case sport key, e.g. CYCLING")
        .optional()
        .describe("Sport key such as CYCLING or RUNNING. Omit for all sports."),
    },
    async run(a, { garmin }) {
      assertRange(a.start_date, a.end_date);
      return garmin.get(`/biometric-service/stats/powerToWeight/range/${a.start_date}/${a.end_date}`, {
        aggregation: a.aggregation,
        sport: a.sport,
      });
    },
  }),

  tool({
    name: "add_weigh_in",
    title: "Log a weigh-in",
    description: "Record a manual weight entry in Garmin Connect.",
    toolset: "body",
    access: "write",
    core: true,
    input: {
      weight: z.number().positive().describe("Weight value, in the unit given by `unit`"),
      unit: z.enum(["kg", "lbs"]).default("kg").describe("Unit of `weight`"),
      timestamp: timestamp("When the weigh-in happened"),
    },
    async run(a, ctx) {
      const when = await ctx.moment(a.timestamp);
      const result = await ctx.garmin.post(`${WEIGHT}/user-weight`, {
        date: when.date,
        dateTimestamp: when.local,
        gmtTimestamp: when.gmt,
        unitKey: a.unit,
        sourceType: "MANUAL",
        value: a.weight,
      });
      return result ?? done(`Logged ${a.weight} ${a.unit} on ${when.date}.`);
    },
  }),

  tool({
    name: "add_body_composition",
    title: "Log a body-composition reading",
    description:
      "Record a full body-composition reading (weight plus optional body fat, hydration, bone and muscle mass, BMI and more), as a smart scale would. Weight is in kilograms.",
    toolset: "body",
    access: "write",
    input: {
      weight_kg: z.number().positive().max(650).describe("Weight in kilograms"),
      timestamp: timestamp("When the reading was taken"),
      percent_fat: z.number().min(0).max(100).optional().describe("Body fat, percent"),
      percent_hydration: z.number().min(0).max(100).optional().describe("Body water, percent"),
      visceral_fat_mass: z.number().min(0).optional().describe("Visceral fat mass, kg"),
      bone_mass: z.number().min(0).optional().describe("Bone mass, kg"),
      muscle_mass: z.number().min(0).optional().describe("Skeletal muscle mass, kg"),
      basal_met: z.number().min(0).optional().describe("Basal metabolic rate, kcal/day"),
      active_met: z.number().min(0).optional().describe("Active metabolic rate, kcal/day"),
      physique_rating: z.number().int().min(1).max(9).optional().describe("Physique rating, 1-9"),
      metabolic_age: z.number().int().min(1).max(150).optional().describe("Metabolic age, years"),
      visceral_fat_rating: z.number().int().min(1).max(60).optional().describe("Visceral fat rating"),
      bmi: z.number().min(1).max(200).optional().describe("Body mass index"),
    },
    async run(a, ctx) {
      const when = await ctx.moment(a.timestamp);
      const fit = encodeWeightFit({
        timestampMs: when.epochMs,
        weight: a.weight_kg,
        percentFat: a.percent_fat,
        percentHydration: a.percent_hydration,
        visceralFatMass: a.visceral_fat_mass,
        boneMass: a.bone_mass,
        muscleMass: a.muscle_mass,
        basalMet: a.basal_met,
        activeMet: a.active_met,
        physiqueRating: a.physique_rating,
        metabolicAge: a.metabolic_age,
        visceralFatRating: a.visceral_fat_rating,
        bmi: a.bmi,
      });
      const result = await ctx.garmin.upload("/upload-service/upload", { filename: "body_composition.fit", data: fit });
      return result ?? done(`Logged body composition (${a.weight_kg} kg) for ${when.date}.`);
    },
  }),

  tool({
    name: "delete_weigh_in",
    title: "Delete one weigh-in",
    description: "Delete a single weigh-in by its samplePk (from get_weigh_ins or get_daily_weigh_ins).",
    toolset: "body",
    access: "delete",
    input: {
      weight_pk: id("samplePk of the weigh-in"),
      date: date("Day the weigh-in was recorded"),
    },
    async run(a, { garmin }) {
      await garmin.delete(`${WEIGHT}/weight/${a.date}/byversion/${a.weight_pk}`);
      return done(`Deleted weigh-in ${a.weight_pk} from ${a.date}.`);
    },
  }),

  tool({
    name: "delete_weigh_ins",
    title: "Delete a day's weigh-ins",
    description:
      "Delete the weigh-in recorded on a day. If the day has several, nothing is deleted unless delete_all is true.",
    toolset: "body",
    access: "delete",
    input: {
      date: date("Day whose weigh-ins to delete"),
      delete_all: z.boolean().default(false).describe("Delete every weigh-in of that day when there is more than one"),
    },
    async run(a, { garmin }) {
      const day = await garmin.get<{ dateWeightList?: Array<{ samplePk?: number | string }> }>(
        `${WEIGHT}/weight/dayview/${a.date}`,
        { includeAll: true },
      );
      const entries = (day?.dateWeightList ?? []).filter((entry) => entry.samplePk !== undefined && entry.samplePk !== null);
      if (entries.length === 0) return { ok: true, deleted: 0, message: `No weigh-ins found on ${a.date}.` };
      if (entries.length > 1 && !a.delete_all) {
        throw new ToolInputError(
          `${a.date} has ${entries.length} weigh-ins. Pass delete_all: true to delete all of them, or use delete_weigh_in for one.`,
        );
      }
      for (const entry of entries) await garmin.delete(`${WEIGHT}/weight/${a.date}/byversion/${entry.samplePk}`);
      return { ok: true, deleted: entries.length, message: `Deleted ${entries.length} weigh-in(s) from ${a.date}.` };
    },
  }),

  tool({
    name: "get_blood_pressure",
    title: "Blood pressure for a date range",
    description: "Blood pressure measurements between two dates, with each entry's version (needed to edit or delete it).",
    toolset: "body",
    access: "read",
    core: true,
    input: {
      start_date: date("First day"),
      end_date: date("Last day").optional().describe("Last day, YYYY-MM-DD. Defaults to start_date."),
    },
    async run(a, { garmin }) {
      const end = a.end_date ?? a.start_date;
      assertRange(a.start_date, end);
      return garmin.get(`${BLOOD_PRESSURE}/range/${a.start_date}/${end}`, { includeAll: true });
    },
  }),

  tool({
    name: "get_blood_pressure_day",
    title: "Blood pressure for one day",
    description: "All blood pressure measurements recorded on one day.",
    toolset: "body",
    access: "read",
    input: { date: dateOrToday() },
    async run(a, ctx) {
      return ctx.garmin.get(`${BLOOD_PRESSURE}/dayview/${a.date ?? (await ctx.today())}`);
    },
  }),

  tool({
    name: "get_daily_last_blood_pressure",
    title: "Last blood pressure of each day",
    description: "One measurement per day (the last of that day) between two dates.",
    toolset: "body",
    access: "read",
    input: { start_date: date("First day"), end_date: date("Last day") },
    async run(a, { garmin }) {
      assertRange(a.start_date, a.end_date);
      return garmin.get(`${BLOOD_PRESSURE}/daily/last/${a.start_date}/${a.end_date}`);
    },
  }),

  tool({
    name: "get_weekly_blood_pressure",
    title: "Weekly blood pressure averages for a year",
    description: "Weekly blood pressure averages for the 52 weeks ending on a date.",
    toolset: "body",
    access: "read",
    input: { end_date: dateOrToday("Last day of the year-long window") },
    async run(a, ctx) {
      const end = a.end_date ?? (await ctx.today());
      return ctx.garmin.get(`${BLOOD_PRESSURE}/weeklyRange/${addDays(end, -363)}/${end}`);
    },
  }),

  tool({
    name: "set_blood_pressure",
    title: "Log a blood pressure measurement",
    description: "Record a manual blood pressure measurement, optionally with pulse and a note.",
    toolset: "body",
    access: "write",
    core: true,
    input: {
      systolic: z.number().int().min(70).max(260).describe("Systolic pressure, mmHg"),
      diastolic: z.number().int().min(40).max(150).describe("Diastolic pressure, mmHg"),
      pulse: z.number().int().min(20).max(250).optional().describe("Pulse, beats per minute"),
      timestamp: timestamp("When the measurement was taken"),
      notes: z.string().max(500).default("").describe("Optional note"),
    },
    async run(a, ctx) {
      const when = await ctx.moment(a.timestamp);
      return ctx.garmin.post(BLOOD_PRESSURE, {
        measurementTimestampLocal: when.local,
        measurementTimestampGMT: when.gmt,
        systolic: a.systolic,
        diastolic: a.diastolic,
        sourceType: "MANUAL",
        notes: a.notes,
        ...(a.pulse !== undefined ? { pulse: a.pulse } : {}),
      });
    },
  }),

  tool({
    name: "update_blood_pressure_notes",
    title: "Change a blood pressure note",
    description:
      "Replace the note on an existing blood pressure measurement. Pass the whole measurement object exactly as get_blood_pressure returned it.",
    toolset: "body",
    access: "write",
    input: {
      measurement: z
        .record(z.string(), z.unknown())
        .describe("The measurement entry from get_blood_pressure, unchanged; it must include `version`"),
      notes: z.string().max(500).describe("New note text"),
    },
    async run(a, { garmin }) {
      if (!a.measurement.version) {
        throw new ToolInputError("measurement must be an entry from get_blood_pressure and include its `version`.");
      }
      return garmin.put(BLOOD_PRESSURE, { ...a.measurement, notes: a.notes });
    },
  }),

  tool({
    name: "delete_blood_pressure",
    title: "Delete a blood pressure measurement",
    description: "Delete one blood pressure measurement by its version (from get_blood_pressure).",
    toolset: "body",
    access: "delete",
    input: {
      version: id("`version` of the measurement"),
      date: date("Day the measurement was recorded"),
    },
    async run(a, { garmin }) {
      await garmin.delete(`${BLOOD_PRESSURE}/${a.date}/${a.version}`);
      return done(`Deleted blood pressure measurement ${a.version} from ${a.date}.`);
    },
  }),
];
