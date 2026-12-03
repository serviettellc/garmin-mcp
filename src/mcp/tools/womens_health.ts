import { z } from "zod";
import { addDays, assertRange, date, dateOrToday, done, tool, ToolInputError, type AnyTool } from "../define";

/** Menstrual cycle and pregnancy tracking. */

const CYCLE = "/periodichealth-service/menstrualcycle";
const USER_SETTINGS = "/userprofile-service/userprofile/user-settings";

const FLOW = ["LIGHT", "MEDIUM", "HEAVY"] as const;
const SYMPTOMS = [
  "ACNE",
  "BACKACHE",
  "BLOATING",
  "BODY_ACHES",
  "CONSTIPATION",
  "CRAMPS",
  "CRAVINGS",
  "DIARRHEA",
  "DIZZINESS",
  "FATIGUE",
  "HEADACHE",
  "INSOMNIA",
  "NAUSEA",
  "TENDER_BREASTS",
] as const;
const MOODS = [
  "ENERGETIC",
  "EMOTIONAL",
  "FINE",
  "FRUSTRATED",
  "HAPPY",
  "IRRITABLE",
  "MOOD_SWINGS",
  "MOTIVATED",
  "OVERWHELMED",
  "SAD",
] as const;
const DISCHARGE = ["CREAMY", "EGG_WHITE", "NO_DISCHARGE", "SPOTTING", "STICKY", "UNUSUAL"] as const;
const SEX_DRIVE = ["AVERAGE", "HIGH", "LOW"] as const;
const SEXUAL_ACTIVITY = ["PROTECTED", "UNPROTECTED"] as const;

const periodLength = () => z.number().int().positive().describe("Period length, in days");
const cycleLength = () => z.number().int().positive().describe("Cycle length, in days");

const unique = <T>(values: T[] | undefined): T[] | undefined => (values ? [...new Set(values)] : undefined);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Drop unset and empty values. An empty note is kept: it is how a stored note is cleared. */
function cleanDailyLog(payload: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(payload).filter(([key, value]) => {
      if (value === undefined || value === null) return false;
      const empty = (typeof value === "string" || Array.isArray(value)) && value.length === 0;
      return !empty || key === "notes";
    }),
  );
}

/** Each period must be consecutive days, all inside the window being replaced. */
function assertPeriods(periods: string[][], start: string, end: string): void {
  periods.forEach((days, index) => {
    days.forEach((day, dayIndex) => {
      if (dayIndex > 0 && day !== addDays(days[dayIndex - 1]!, 1)) {
        throw new ToolInputError(`cycle_dates_lists[${index}] must be consecutive calendar dates`);
      }
      if (day < start || day > end) {
        throw new ToolInputError(`cycle_dates_lists[${index}][${dayIndex}] must be within start_date and end_date`);
      }
    });
  });
}

export const womensHealthTools: AnyTool[] = [
  tool({
    name: "get_menstrual_data_for_date",
    title: "Menstrual cycle day view",
    description:
      "Menstrual cycle details for one day: cycle day and phase, period and fertile-window status, predictions, and the symptoms, moods and notes logged that day.",
    toolset: "womens_health",
    access: "read",
    core: true,
    input: {
      date: dateOrToday("Day to look at"),
      today_date: dateOrToday("The user's current date; Garmin uses it to decide which days are predictions"),
    },
    async run(a, ctx) {
      const day = a.date ?? (await ctx.today());
      return ctx.garmin.get(`${CYCLE}/dayview/${day}`, { todayDate: a.today_date ?? (await ctx.today()) });
    },
  }),

  tool({
    name: "get_menstrual_calendar_data",
    title: "Menstrual cycles in a date range",
    description:
      "Summaries of every menstrual cycle (confirmed or predicted) that has days between two dates: period, fertile window and cycle lengths. Garmin rejects ranges of 92 days or more.",
    toolset: "womens_health",
    access: "read",
    core: true,
    input: { start_date: date("First day"), end_date: date("Last day") },
    async run(a, { garmin }) {
      assertRange(a.start_date, a.end_date, 91);
      return garmin.get(`${CYCLE}/calendar/${a.start_date}/${a.end_date}`);
    },
  }),

  tool({
    name: "get_menstrual_last_confirmed",
    title: "Last confirmed menstrual cycle",
    description: "The most recent menstrual cycle the user confirmed (not a prediction), as of a date.",
    toolset: "womens_health",
    access: "read",
    input: { date: dateOrToday("Look for the last confirmed cycle as of this date") },
    async run(a, ctx) {
      return ctx.garmin.get(`${CYCLE}/lastconfirmed/${a.date ?? (await ctx.today())}`);
    },
  }),

  tool({
    name: "get_menstrual_cycle_summary",
    title: "Menstrual cycle summary",
    description: "Summary of the menstrual cycle that contains a date: start date, period length, cycle length and phases.",
    toolset: "womens_health",
    access: "read",
    input: { date: dateOrToday("A day inside the cycle") },
    async run(a, ctx) {
      return ctx.garmin.get(`${CYCLE}/summary/${a.date ?? (await ctx.today())}`);
    },
  }),

  tool({
    name: "get_menstrual_reports",
    title: "Menstrual cycle reports",
    description:
      "Menstrual cycle report covering the 1, 6 or 12 cycles ending at a date: cycle and period lengths plus logged symptoms and moods. Use for trends across cycles.",
    toolset: "womens_health",
    access: "read",
    input: {
      date: dateOrToday("Report on the cycles ending at this date"),
      number_of_cycles: z.literal([1, 6, 12]).default(6).describe("How many cycles the report covers: 1, 6 or 12 (default 6)"),
      next_report: z.boolean().default(false).describe("Ask Garmin for the next report page instead of the one ending at `date`"),
      report_type: z.string().trim().min(1).default("CYCLE").describe("Garmin report type; CYCLE is the one Garmin Connect uses"),
      today_calendar_date: dateOrToday("The user's current date"),
    },
    async run(a, ctx) {
      const day = a.date ?? (await ctx.today());
      return ctx.garmin.get(`/periodichealth-service/reports/menstrualcycle/${a.number_of_cycles}/${day}`, {
        next: a.next_report,
        reportType: a.report_type,
        todayCalendarDate: a.today_calendar_date ?? (await ctx.today()),
      });
    },
  }),

  tool({
    name: "get_pregnancy_summary",
    title: "Pregnancy summary",
    description: "Pregnancy tracking snapshot for the user: due date, current week and related details. Empty when pregnancy tracking is off.",
    toolset: "womens_health",
    access: "read",
    input: {},
    async run(_a, { garmin }) {
      return garmin.get(`${CYCLE}/pregnancysnapshot`);
    },
  }),

  tool({
    name: "update_menstrual_daily_log",
    title: "Replace a day's menstrual log",
    description:
      "Replace the menstrual daily log for one day. It is a full-day snapshot, not a merge: omitted symptoms, moods, discharge, flow, sex_drive and sexual_activity are cleared and ovulation_day becomes false. To change one field, read get_menstrual_data_for_date first and pass every value to keep.",
    toolset: "womens_health",
    access: "write",
    input: {
      calendar_date: date("Day to log"),
      symptoms: z.array(z.enum(SYMPTOMS)).optional().describe("Symptoms for the day"),
      moods: z.array(z.enum(MOODS)).optional().describe("Moods for the day"),
      flow: z.enum(FLOW).optional().describe("Period flow"),
      discharge: z.array(z.enum(DISCHARGE)).optional().describe("Discharge types; NO_DISCHARGE cannot be combined with others"),
      sex_drive: z.enum(SEX_DRIVE).optional().describe("Sex drive"),
      sexual_activity: z.enum(SEXUAL_ACTIVITY).optional().describe("Sexual activity"),
      notes: z.string().optional().describe("Note for the day. Omit to keep the existing note; an empty string clears it."),
      ovulation_day: z.boolean().optional().describe("Mark the day as ovulation day; stored as false when omitted"),
    },
    async run(a, ctx) {
      const { calendar_date, ...fields } = a;
      if (Object.values(fields).every((value) => value === undefined)) {
        throw new ToolInputError("Pass at least one daily-log field; omitted lists and scalars are cleared on the server.");
      }
      const discharge = unique(a.discharge);
      if (discharge?.includes("NO_DISCHARGE") && discharge.length > 1) {
        throw new ToolInputError("discharge cannot combine NO_DISCHARGE with other values");
      }
      const result = await ctx.garmin.post(
        `${CYCLE}/dailylog/${calendar_date}`,
        cleanDailyLog({
          calendarDate: calendar_date,
          symptoms: unique(a.symptoms),
          moods: unique(a.moods),
          flow: a.flow,
          discharge,
          sexDrive: a.sex_drive,
          sexualActivity: a.sexual_activity,
          notes: a.notes,
          ovulationDay: a.ovulation_day ?? false,
          reportTimestamp: (await ctx.moment()).gmt,
          userProfilePk: ctx.user.profileId,
        }),
      );
      return result ?? done(`Saved the menstrual daily log for ${calendar_date}.`);
    },
  }),

  tool({
    name: "update_menstrual_calendar",
    title: "Replace period dates in a range",
    description:
      "Replace the confirmed period days between two dates with the given periods. It is a snapshot, not a merge: confirmed days in the range that are left out are removed. Read get_menstrual_calendar_data first, and do not post predicted cycles as confirmed periods.",
    toolset: "womens_health",
    access: "write",
    input: {
      start_date: date("First day of the window being replaced"),
      end_date: date("Last day of the window being replaced"),
      cycle_dates_lists: z
        .array(z.array(date("Period day")).min(1))
        .min(1)
        .describe("One inner list per period, each holding that period's consecutive days as YYYY-MM-DD, all within the window"),
      today_calendar_date: dateOrToday("The user's current date"),
    },
    async run(a, ctx) {
      assertRange(a.start_date, a.end_date);
      assertPeriods(a.cycle_dates_lists, a.start_date, a.end_date);
      const result = await ctx.garmin.post(`${CYCLE}/calendarupdates`, {
        todayCalendarDate: a.today_calendar_date ?? (await ctx.today()),
        startDate: a.start_date,
        endDate: a.end_date,
        reportTimestamp: (await ctx.moment()).gmt,
        cycleDatesLists: a.cycle_dates_lists,
        futureEditsByFE: true,
        userProfilePk: ctx.user.profileId,
      });
      return result ?? done(`Replaced period dates from ${a.start_date} to ${a.end_date}.`);
    },
  }),

  tool({
    name: "init_menstrual_cycle_setup",
    title: "Set up menstrual cycle tracking",
    description:
      "Initialise menstrual cycle tracking with the first confirmed period, as Garmin Connect's first-run wizard does. Only for an account that has no cycle tracking yet; do not use it to edit an account that is already set up.",
    toolset: "womens_health",
    access: "write",
    input: {
      period_start_date: date("First day of the most recent period"),
      period_length: periodLength(),
      cycle_length: cycleLength(),
    },
    async run(a, ctx) {
      const result = await ctx.garmin.post(`${CYCLE}/initCycleSetup`, {
        periodStartDate: a.period_start_date,
        periodLength: a.period_length,
        cycleLength: a.cycle_length,
        reportTimestamp: (await ctx.moment()).gmt,
        userProfilePk: ctx.user.profileId,
      });
      return result ?? done(`Set up menstrual cycle tracking from ${a.period_start_date}.`);
    },
  }),

  tool({
    name: "confirm_menstrual_period_start",
    title: "Confirm a period start date",
    description:
      "Confirm that a period started on a date, which can turn a predicted cycle into a confirmed one. Pass the period and cycle lengths shown in that day's summary rather than new values.",
    toolset: "womens_health",
    access: "write",
    input: {
      period_start_date: date("First day of the period"),
      period_length: periodLength(),
      cycle_length: cycleLength(),
      predicted_cycle: z.boolean().default(false).describe("True when the cycle being confirmed was a Garmin prediction"),
    },
    async run(a, ctx) {
      const result = await ctx.garmin.post(`${CYCLE}/${a.period_start_date}`, {
        periodStartDate: a.period_start_date,
        periodLength: a.period_length,
        cycleLength: a.cycle_length,
        predictedCycle: a.predicted_cycle,
        hasSpecifiedCycleLength: true,
        hasSpecifiedPeriodLength: true,
        reportTimestamp: (await ctx.moment()).gmt,
        userProfilePk: ctx.user.profileId,
      });
      return result ?? done(`Confirmed a period starting ${a.period_start_date}.`);
    },
  }),

  tool({
    name: "update_menstrual_settings",
    title: "Change menstrual tracking settings",
    description:
      "Change menstrual cycle tracking settings on the user's profile. The given keys are laid over the stored userMenstrualCycleSettings (see get_user_profile); keys left out keep their value.",
    toolset: "womens_health",
    access: "write",
    input: {
      settings: z
        .record(z.string(), z.unknown())
        .refine((value) => Object.keys(value).length > 0, "settings must not be empty")
        .describe("userMenstrualCycleSettings keys to change, named as Garmin names them, with their new values"),
      user_settings_id: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Id of the user-settings record. Defaults to the id on the stored settings."),
    },
    async run(a, { garmin }) {
      const profile = await garmin.get<unknown>(USER_SETTINGS);
      const stored = isRecord(profile) && isRecord(profile.userMenstrualCycleSettings) ? profile.userMenstrualCycleSettings : {};
      const storedId = isRecord(profile) && Number.isInteger(profile.id) ? profile.id : undefined;
      const result = await garmin.put(USER_SETTINGS, {
        userMenstrualCycleSettings: { ...stored, ...a.settings },
        id: a.user_settings_id ?? storedId,
      });
      return result ?? done("Updated menstrual cycle tracking settings.");
    },
  }),
];
