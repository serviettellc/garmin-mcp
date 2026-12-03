import { z } from "zod";
import { GarminError } from "../../garmin/client";
import { assertRange, date, dateOrToday, done, id, limit, tool, type AnyTool } from "../define";

/** Training plans and the calendar: race and goal events, notes and scheduled items. */

const PLANS = "/trainingplan-service/trainingplan";
const CALENDAR = "/calendar-service";

const eventObject = (what: string) =>
  z
    .record(z.string(), z.unknown())
    .refine((value) => Object.keys(value).length > 0, "Must not be empty")
    .describe(what);

const noteName = z.string().regex(/\S/, "Must not be blank").describe("Title of the note");

export const calendarTools: AnyTool[] = [
  tool({
    name: "get_active_training_plans",
    title: "Active training plans",
    description:
      "Training plans that are active on a date (trainingPlanList). Start here to find the plan the user is following and its trainingPlanId.",
    toolset: "calendar",
    access: "read",
    core: true,
    input: { date: dateOrToday("Day to check") },
    async run(a, ctx) {
      return ctx.garmin.get(`${PLANS}/active-plans`, { startDate: a.date ?? (await ctx.today()) });
    },
  }),

  tool({
    name: "get_training_plans",
    title: "All of the user's training plans",
    description:
      "Every training plan in the user's account, current and past (trainingPlanList), with each plan's trainingPlanId and trainingPlanCategory.",
    toolset: "calendar",
    access: "read",
    input: {
      limit: z.number().int().min(1).max(200).optional().describe("Maximum number of plans (1-200). Omit for Garmin's default."),
      start: z.number().int().min(0).optional().describe("Number of plans to skip, for paging"),
      status: z.string().trim().min(1).optional().describe("Plan status to filter by, passed to Garmin as given. Omit for all plans."),
    },
    async run(a, { garmin }) {
      return garmin.get(`${PLANS}/plans`, { limit: a.limit, start: a.start, status: a.status });
    },
  }),

  tool({
    name: "get_training_plan_by_id",
    title: "Training plan details",
    description:
      "Details of one phased training plan: its phases, weeks and workouts. For plans whose trainingPlanCategory is FBT_ADAPTIVE use get_adaptive_training_plan_by_id instead.",
    toolset: "calendar",
    access: "read",
    core: true,
    input: { plan_id: id("trainingPlanId of the plan") },
    async run(a, { garmin }) {
      return garmin.get(`${PLANS}/phased/${a.plan_id}`);
    },
  }),

  tool({
    name: "get_adaptive_training_plan_by_id",
    title: "Adaptive training plan details",
    description: "Details of one adaptive training plan, i.e. a plan whose trainingPlanCategory is FBT_ADAPTIVE.",
    toolset: "calendar",
    access: "read",
    input: { plan_id: id("trainingPlanId of the adaptive plan") },
    async run(a, { garmin }) {
      return garmin.get(`${PLANS}/fbt-adaptive/${a.plan_id}`);
    },
  }),

  tool({
    name: "get_training_plan_tasks",
    title: "Workout tasks of a training plan",
    description: "The workout tasks that make up a training plan, with names and descriptions in the requested language.",
    toolset: "calendar",
    access: "read",
    input: {
      plan_id: id("trainingPlanId of the plan"),
      locale: z.string().min(2).max(20).default("en").describe("Language for task names and descriptions, e.g. en or de"),
    },
    async run(a, { garmin }) {
      return garmin.get(`${PLANS}/tasks/${a.plan_id}`, { localeKey: a.locale });
    },
  }),

  tool({
    name: "search_training_plans",
    title: "Garmin's training plan catalogue",
    description:
      "Browse the training plans Garmin offers (trainingPlanList), one page at a time. Use it to find a plan id for schedule_training_plan; it does not list the user's own plans.",
    toolset: "calendar",
    access: "read",
    input: {
      start: z.number().int().min(1).default(1).describe("Position of the first plan to return, counting from 1, for paging"),
      limit: limit(20, 100, "Maximum number of plans to return"),
      locale: z.string().min(2).max(20).default("en").describe("Language for plan names and descriptions, e.g. en or de"),
      filters: z
        .record(
          z.string().regex(/^[A-Za-z][A-Za-z0-9]*$/, "Filter names are letters and digits only"),
          z.union([z.string(), z.number(), z.boolean(), z.array(z.union([z.string(), z.number()]))]),
        )
        .optional()
        .describe(
          "Extra query filters, passed to Garmin under the names its web app uses: types, subTypes, categories, version. A list is sent as a repeated parameter.",
        ),
    },
    async run(a, { garmin }) {
      return garmin.sendText("POST", `${PLANS}/search`, "", "application/x-www-form-urlencoded", {
        query: { ...a.filters, start: a.start, limit: a.limit, locale: a.locale },
        safeRead: true, // a search that Garmin takes as a POST
      });
    },
  }),

  tool({
    name: "schedule_training_plan",
    title: "Start a training plan",
    description:
      "Add a training plan from Garmin's catalogue to the user's calendar, starting on a given day. Find the plan id with search_training_plans.",
    toolset: "calendar",
    access: "write",
    input: {
      plan_id: id("Id of the catalogue plan"),
      start_date: date("First day of the plan"),
    },
    async run(a, { garmin }) {
      // A GET that changes the calendar, so ask for it to be recorded in the change log.
      const result = await garmin.get(`${PLANS}/schedule/${a.plan_id}`, { startDate: a.start_date }, { audit: true });
      return result ?? done(`Scheduled training plan ${a.plan_id} from ${a.start_date}.`);
    },
  }),

  tool({
    name: "delete_training_plan",
    title: "Remove a training plan",
    description: "Remove a scheduled training plan from the user's calendar.",
    toolset: "calendar",
    access: "delete",
    input: { plan_id: id("trainingPlanId of the scheduled plan") },
    async run(a, { garmin }) {
      const result = await garmin.delete(`${PLANS}/trainingplan/${a.plan_id}`);
      return result ?? done(`Removed training plan ${a.plan_id}.`);
    },
  }),

  tool({
    name: "get_calendar_year",
    title: "Calendar overview for a year",
    description: "Year overview of the calendar, showing which days have items. Use get_calendar_week to read the items themselves.",
    toolset: "calendar",
    access: "read",
    input: { year: z.number().int().min(2000).max(9999).describe("Calendar year, 2000 or later") },
    async run(a, { garmin }) {
      return garmin.get(`${CALENDAR}/year/${a.year}`);
    },
  }),

  tool({
    name: "get_calendar_week",
    title: "Calendar items for a week",
    description:
      "Everything on the Garmin calendar in the week containing a date: scheduled workouts, events, notes and other items, each with its id and itemType.",
    toolset: "calendar",
    access: "read",
    core: true,
    input: {
      date: dateOrToday("Any day in the week"),
      first_day_of_week: z
        .number()
        .int()
        .min(0)
        .max(6)
        .default(1)
        .describe("Day the week starts on: 0 Sunday, 1 Monday (default), up to 6 Saturday"),
    },
    async run(a, ctx) {
      const day = a.date ?? (await ctx.today());
      const year = Number(day.slice(0, 4));
      const monthIndex = Number(day.slice(5, 7)) - 1;
      const dayOfMonth = Number(day.slice(8, 10));
      return ctx.garmin.get(`${CALENDAR}/year/${year}/month/${monthIndex}/day/${dayOfMonth}/start/${a.first_day_of_week}`);
    },
  }),

  tool({
    name: "get_calendar_events",
    title: "Race and goal events in a date range",
    description: "Race and goal events on the calendar between two dates, each with its id.",
    toolset: "calendar",
    access: "read",
    core: true,
    input: { start_date: date("First day"), end_date: date("Last day") },
    async run(a, { garmin }) {
      assertRange(a.start_date, a.end_date);
      return garmin.get(`${CALENDAR}/events`, { startDate: a.start_date, endDate: a.end_date });
    },
  }),

  tool({
    name: "get_upcoming_events",
    title: "Upcoming race and goal events",
    description: "The next race and goal events on the calendar, looking a number of days ahead from today.",
    toolset: "calendar",
    access: "read",
    core: true,
    input: {
      days_forward: z.number().int().min(1).default(90).describe("How many days ahead to look (default 90)"),
      limit: limit(10, 100, "Maximum number of events to return"),
    },
    async run(a, { garmin }) {
      return garmin.get(`${CALENDAR}/events/upcoming`, { numDaysForward: a.days_forward, limit: a.limit });
    },
  }),

  tool({
    name: "get_primary_event",
    title: "Primary race event",
    description: "The user's primary (focus) race event, or a message saying none is set.",
    toolset: "calendar",
    access: "read",
    input: {},
    async run(_a, { garmin }) {
      const event = await garmin.get<Record<string, unknown> | null>(`${CALENDAR}/event/primary`).catch((error: unknown) => {
        if (error instanceof GarminError && error.status === 404) return null;
        throw error;
      });
      return event && Object.keys(event).length > 0 ? event : { message: "No primary event is set." };
    },
  }),

  tool({
    name: "get_calendar_event",
    title: "One calendar event",
    description:
      "One race or goal event in full. The object it returns is the shape create_calendar_event and update_calendar_event expect.",
    toolset: "calendar",
    access: "read",
    input: { event_id: id("Id of the event") },
    async run(a, { garmin }) {
      return garmin.get(`${CALENDAR}/event/${a.event_id}`);
    },
  }),

  tool({
    name: "create_calendar_event",
    title: "Create a race or goal event",
    description:
      "Create a race or goal event on the calendar from a full event object. Read an existing event with get_calendar_event first to see the fields Garmin uses, then send an object of the same shape without its id.",
    toolset: "calendar",
    access: "write",
    core: true,
    input: { event: eventObject("The event object, in the shape get_calendar_event returns") },
    async run(a, { garmin }) {
      const result = await garmin.post(`${CALENDAR}/event`, a.event);
      return result ?? done("Created the calendar event.");
    },
  }),

  tool({
    name: "update_calendar_event",
    title: "Update a race or goal event",
    description:
      "Replace a calendar event with a full event object: fetch it with get_calendar_event, change the fields, and send the whole object back. Fields left out are not kept.",
    toolset: "calendar",
    access: "write",
    core: true,
    input: {
      event_id: id("Id of the event"),
      event: eventObject("The complete event object from get_calendar_event, with the changes applied"),
    },
    async run(a, { garmin }) {
      const result = await garmin.put(`${CALENDAR}/event/${a.event_id}`, a.event);
      return result ?? done(`Updated calendar event ${a.event_id}.`);
    },
  }),

  tool({
    name: "delete_calendar_event",
    title: "Delete a race or goal event",
    description: "Delete a race or goal event from the calendar by its id.",
    toolset: "calendar",
    access: "delete",
    input: { event_id: id("Id of the event") },
    async run(a, { garmin }) {
      const result = await garmin.delete(`${CALENDAR}/event/${a.event_id}`);
      return result ?? done(`Deleted calendar event ${a.event_id}.`);
    },
  }),

  tool({
    name: "move_calendar_item",
    title: "Move a calendar item to another day",
    description:
      "Move a calendar item such as a scheduled workout or a note to another day. Take item_type and item_id from get_calendar_week.",
    toolset: "calendar",
    access: "write",
    input: {
      item_type: z
        .string()
        .regex(/^[A-Za-z_-]+$/, "Letters, underscores and hyphens only")
        .describe("The item's itemType, e.g. workout"),
      item_id: id("The item's id"),
      date: date("Day to move the item to"),
      item: z
        .record(z.string(), z.unknown())
        .optional()
        .describe("The calendar item object from get_calendar_week, sent along with the new date as Garmin's web app does. Optional."),
    },
    async run(a, { garmin }) {
      const result = await garmin.put(`${CALENDAR}/calendarItem/${a.item_type}/${a.item_id}/date/${a.date}`, {
        ...a.item,
        date: a.date,
      });
      return result ?? done(`Moved ${a.item_type} ${a.item_id} to ${a.date}.`);
    },
  }),

  tool({
    name: "create_calendar_note",
    title: "Add a calendar note",
    description: "Add a note to a day on the Garmin calendar. Returns the note with its id.",
    toolset: "calendar",
    access: "write",
    input: {
      date: date("Day the note belongs to"),
      name: noteName,
      content: z.string().default("").describe("Body text of the note"),
    },
    async run(a, { garmin }) {
      const result = await garmin.post(`${CALENDAR}/note`, { noteName: a.name, content: a.content, date: a.date });
      return result ?? done(`Added a note on ${a.date}.`);
    },
  }),

  tool({
    name: "update_calendar_note",
    title: "Change a calendar note",
    description:
      "Replace a calendar note's day, title and body text. All three are overwritten, so pass the current values for anything that should stay the same.",
    toolset: "calendar",
    access: "write",
    input: {
      note_id: id("Id of the note"),
      date: date("Day the note belongs to"),
      name: noteName,
      content: z.string().default("").describe("Body text of the note. Leaving it out clears the existing text."),
    },
    async run(a, { garmin }) {
      const result = await garmin.put(`${CALENDAR}/note/${a.note_id}`, {
        id: Number(a.note_id),
        noteName: a.name,
        content: a.content,
        date: a.date,
      });
      return result ?? done(`Updated note ${a.note_id}.`);
    },
  }),

  tool({
    name: "delete_calendar_note",
    title: "Delete a calendar note",
    description: "Delete a note from the Garmin calendar by its id.",
    toolset: "calendar",
    access: "delete",
    input: { note_id: id("Id of the note") },
    async run(a, { garmin }) {
      const result = await garmin.delete(`${CALENDAR}/note/${a.note_id}`);
      return result ?? done(`Deleted note ${a.note_id}.`);
    },
  }),
];
