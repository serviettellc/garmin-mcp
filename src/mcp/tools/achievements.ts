import { z } from "zod";
import { assertRange, date, dateOrToday, done, id, limit, offset, tool, type AnyTool } from "../define";

/** Personal records, badges, challenges and goals. */

const RECORDS = "/personalrecord-service";
const BADGE = "/badge-service/badge";
const BADGE_CHALLENGE = "/badgechallenge-service";
const ADHOC_CHALLENGE = "/adhocchallenge-service/adHocChallenge";
const GOAL = "/goal-service/goal";

/** Upstream pages one get_goals call may fetch. */
const MAX_GOAL_PAGES = 8;

const start = (what = "1-based index of the first item to return, for paging") =>
  z.number().int().min(1).default(1).describe(what);

const paging = { start: start(), limit: limit(30, 100) };

function inProgress(badge: Record<string, any>): boolean {
  const progress = badge.badgeProgressValue;
  if (!progress) return false;
  if (progress !== badge.badgeTargetValue) return true;
  if (badge.badgeLimitCount == null) return false;
  return (badge.badgeEarnedNumber ?? 0) < badge.badgeLimitCount;
}

export const achievementsTools: AnyTool[] = [
  tool({
    name: "get_personal_record",
    title: "Personal records",
    description:
      "Personal records across all sports, each with its typeId, value and the activity that set it. For running, typeId 1 = 1 km, 2 = 1 mile, 3 = 5 km, 4 = 10 km, 5 = half marathon, 6 = marathon (times in seconds) and 7 = longest run (metres). get_personal_record_types decodes the other ids.",
    toolset: "achievements",
    access: "read",
    core: true,
    input: {
      include_history: z.boolean().optional().describe("Also return the earlier records each current record replaced"),
      months: z.number().int().positive().optional().describe("Only records set in the last this many months"),
    },
    async run(a, { garmin }) {
      return garmin.get(`${RECORDS}/personalrecord/prs/{displayName}`, {
        includeHistory: a.include_history,
        months: a.months,
      });
    },
  }),

  tool({
    name: "get_earned_badges",
    title: "Earned badges",
    description: "Every badge the user has earned, with the date earned, points and how many times each was earned.",
    toolset: "achievements",
    access: "read",
    core: true,
    input: {},
    async run(_a, { garmin }) {
      return garmin.get(`${BADGE}/earned`);
    },
  }),

  tool({
    name: "get_available_badges",
    title: "Available badges",
    description: "Badges the user has not earned yet, including exclusive ones, with any progress toward each.",
    toolset: "achievements",
    access: "read",
    input: {},
    async run(_a, { garmin }) {
      return garmin.get(`${BADGE}/available`, { showExclusiveBadge: true });
    },
  }),

  tool({
    name: "get_in_progress_badges",
    title: "Badges in progress",
    description:
      "Badges the user has started but not finished, plus repeatable badges that can be earned again, with progress and target values.",
    toolset: "achievements",
    access: "read",
    input: {},
    async run(_a, { garmin }) {
      const [earned, available] = await Promise.all([
        garmin.get(`${BADGE}/earned`),
        garmin.get(`${BADGE}/available`, { showExclusiveBadge: true }),
      ]);
      const combined = new Map<unknown, unknown>();
      for (const list of [earned, available]) {
        for (const badge of Array.isArray(list) ? list : []) {
          if (badge && inProgress(badge)) combined.set(badge.badgeId, badge);
        }
      }
      return [...combined.values()];
    },
  }),

  tool({
    name: "get_adhoc_challenges",
    title: "Past ad-hoc challenges",
    description:
      "Historical ad-hoc (friend) challenges the user took part in. For challenges still running use get_active_adhoc_challenges.",
    toolset: "achievements",
    access: "read",
    input: { start: offset("Index of the first challenge to return, for paging"), limit: limit(30, 100) },
    async run(a, { garmin }) {
      return garmin.get(`${ADHOC_CHALLENGE}/historical`, { start: a.start, limit: a.limit });
    },
  }),

  tool({
    name: "get_badge_challenges",
    title: "Completed badge challenges",
    description: "Badge challenges the user has completed.",
    toolset: "achievements",
    access: "read",
    input: paging,
    async run(a, { garmin }) {
      return garmin.get(`${BADGE_CHALLENGE}/badgeChallenge/completed`, { start: a.start, limit: a.limit });
    },
  }),

  tool({
    name: "get_available_badge_challenges",
    title: "Available badge challenges",
    description: "Badge challenges that are open to join.",
    toolset: "achievements",
    access: "read",
    input: paging,
    async run(a, { garmin }) {
      return garmin.get(`${BADGE_CHALLENGE}/badgeChallenge/available`, { start: a.start, limit: a.limit });
    },
  }),

  tool({
    name: "get_non_completed_badge_challenges",
    title: "Badge challenges not completed",
    description: "Badge challenges the user has joined but not completed yet, with progress.",
    toolset: "achievements",
    access: "read",
    input: paging,
    async run(a, { garmin }) {
      return garmin.get(`${BADGE_CHALLENGE}/badgeChallenge/non-completed`, { start: a.start, limit: a.limit });
    },
  }),

  tool({
    name: "get_inprogress_virtual_challenges",
    title: "Virtual challenges in progress",
    description: "Virtual (expedition) challenges the user is currently working through, with progress.",
    toolset: "achievements",
    access: "read",
    input: paging,
    async run(a, { garmin }) {
      return garmin.get(`${BADGE_CHALLENGE}/virtualChallenge/inProgress`, { start: a.start, limit: a.limit });
    },
  }),

  tool({
    name: "get_goals",
    title: "Goals",
    description:
      "The user's goals with their progress, by status: active, future or past. Returns `goals`; when more remain than one call fetches it also returns `next_start` to pass as `start`.",
    toolset: "achievements",
    access: "read",
    core: true,
    input: {
      status: z.enum(["active", "future", "past"]).default("active").describe("Which goals to list"),
      start: start("1-based index of the first goal to return"),
      limit: limit(30, 100, `Goals per page; one call fetches up to ${MAX_GOAL_PAGES} pages`),
    },
    async run(a, { garmin }) {
      const goals: unknown[] = [];
      let next = a.start;
      for (let page = 0; page < MAX_GOAL_PAGES; page++) {
        // Without this header goal-service silently leaves out newer goal types.
        const batch = await garmin.get(
          `${GOAL}/goals`,
          { status: a.status, start: next, limit: a.limit, sortOrder: "asc" },
          { headers: { "Sec-Fetch-Site": "same-origin" } },
        );
        if (!Array.isArray(batch) || batch.length === 0) return { goals };
        goals.push(...batch);
        next += a.limit;
      }
      return { goals, next_start: next };
    },
  }),

  tool({
    name: "get_personal_record_candidates",
    title: "Personal record candidates",
    description: "Possible new personal records that are waiting for the user to confirm them.",
    toolset: "achievements",
    access: "read",
    input: {},
    async run(_a, { garmin }) {
      return garmin.get(`${RECORDS}/personalrecordcandidate/{displayName}`);
    },
  }),

  tool({
    name: "get_personal_record_types",
    title: "Personal record types",
    description: "Definitions of every personal-record type: id, key, sport and value bounds. Use it to decode typeId in get_personal_record.",
    toolset: "achievements",
    access: "read",
    input: {},
    async run(_a, { garmin }) {
      return garmin.get(`${RECORDS}/personalrecordtype/prtypes/{displayName}`);
    },
  }),

  tool({
    name: "get_personal_records_for_activity",
    title: "Personal records set by an activity",
    description: "The personal records that one activity set.",
    toolset: "achievements",
    access: "read",
    input: { activity_id: id("Activity id") },
    async run(a, { garmin }) {
      return garmin.get(`${RECORDS}/personalrecord/prByActivityId/${a.activity_id}`);
    },
  }),

  tool({
    name: "get_steps_goal",
    title: "Step goal for a day",
    description: "The step goal in effect on one day, showing the device's automatic goal and the user's own goal.",
    toolset: "achievements",
    access: "read",
    input: { date: dateOrToday() },
    async run(a, ctx) {
      return ctx.garmin.get(`/wellness-service/wellness/wellness-goals/consolidated/steps/${a.date ?? (await ctx.today())}`);
    },
  }),

  tool({
    name: "get_effective_goals",
    title: "Daily goals in effect",
    description:
      "The daily goals in effect on one day: intensity minutes, floors climbed, hydration and others. The goal type keys it returns are what set_daily_goal takes.",
    toolset: "achievements",
    access: "read",
    input: { date: dateOrToday() },
    async run(a, ctx) {
      return ctx.garmin.get(`${GOAL}/user/effective/${a.date ?? (await ctx.today())}`);
    },
  }),

  tool({
    name: "get_user_goals",
    title: "Wellness goals",
    description: "The user's configured wellness goals: steps, weight, calories and others.",
    toolset: "achievements",
    access: "read",
    input: {},
    async run(_a, { garmin }) {
      return garmin.get(`${GOAL}/user`);
    },
  }),

  tool({
    name: "get_weight_goal",
    title: "Weight goal for a date range",
    description: "The weight goal or goals in effect between two dates.",
    toolset: "achievements",
    access: "read",
    input: { start_date: date("First day"), end_date: date("Last day") },
    async run(a, { garmin }) {
      assertRange(a.start_date, a.end_date);
      return garmin.get(`${GOAL}/user/effective/weightgoal/${a.start_date}/${a.end_date}`);
    },
  }),

  tool({
    name: "set_daily_goal",
    title: "Set a daily wellness goal",
    description:
      "Set a daily wellness goal such as intensity minutes, floors climbed, hydration or weight, effective from a day. Not for the step goal, which has its own tool.",
    toolset: "achievements",
    access: "write",
    input: {
      goal_type: z
        .string()
        .trim()
        .toUpperCase()
        .regex(/^[A-Z_]+$/, "Letters and underscores only, e.g. FLOORS_CLIMBED")
        .describe("Goal type key from get_effective_goals: INTENSITY_MINUTES, FLOORS_CLIMBED, HYDRATION or WEIGHT_GRAMS"),
      value: z.number().positive().describe("New goal value in the goal's own unit: minutes, floors, millilitres or grams"),
      date: dateOrToday("Day the goal applies from"),
    },
    async run(a, ctx) {
      const day = a.date ?? (await ctx.today());
      const slug = a.goal_type === "WEIGHT_GRAMS" ? a.goal_type : a.goal_type.toLowerCase().replaceAll("_", "-");
      const result = await ctx.garmin.put(`${GOAL}/user/effective/${slug}/${day}`, {
        goalValue: a.value,
        goalType: a.goal_type,
      });
      return result ?? done(`Set the ${a.goal_type} goal to ${a.value} from ${day}.`);
    },
  }),

  tool({
    name: "get_badge_attributes",
    title: "Badge reference data",
    description: "Badge reference data: the types, categories and difficulty levels that badge entries refer to by id.",
    toolset: "achievements",
    access: "read",
    input: {},
    async run(_a, { garmin }) {
      return garmin.get(`${BADGE}/attributes`);
    },
  }),

  tool({
    name: "get_badge_detail",
    title: "Badge details",
    description: "Full details of one badge: what it takes to earn it, points and the user's progress.",
    toolset: "achievements",
    access: "read",
    input: { badge_id: id("badgeId of the badge") },
    async run(a, { garmin }) {
      return garmin.get(`${BADGE}/detail/v3/${a.badge_id}`);
    },
  }),

  tool({
    name: "get_latest_earned_badges",
    title: "Most recently earned badges",
    description: "The badges the user earned most recently, newest first.",
    toolset: "achievements",
    access: "read",
    input: { limit: limit(5, 100, "Number of badges to return") },
    async run(a, { garmin }) {
      return garmin.get(`${BADGE}/earned/latest/{displayName}`, { limit: a.limit });
    },
  }),

  tool({
    name: "get_badges_for_activity",
    title: "Badges earned by an activity",
    description: "The badges that one activity earned.",
    toolset: "achievements",
    access: "read",
    input: { activity_id: id("Activity id") },
    async run(a, { garmin }) {
      return garmin.get(`${BADGE}/{displayName}/earned/activity/${a.activity_id}`);
    },
  }),

  tool({
    name: "get_badges_for_day",
    title: "Badges earned on a day",
    description: "The badges the user earned on one day.",
    toolset: "achievements",
    access: "read",
    input: { date: dateOrToday() },
    async run(a, ctx) {
      return ctx.garmin.get(`${BADGE}/{displayName}/earned/dailysummary/${a.date ?? (await ctx.today())}`);
    },
  }),

  tool({
    name: "get_available_virtual_challenges",
    title: "Available virtual challenges",
    description: "Virtual (expedition) challenges that are open to join.",
    toolset: "achievements",
    access: "read",
    input: { start: start(), limit: limit(100, 100) },
    async run(a, { garmin }) {
      return garmin.get(`${BADGE_CHALLENGE}/virtualChallenge/available`, { start: a.start, limit: a.limit });
    },
  }),

  tool({
    name: "get_completed_virtual_challenges",
    title: "Completed virtual challenges",
    description: "Virtual (expedition) challenges the user has completed, newest first.",
    toolset: "achievements",
    access: "read",
    input: { start: start(), limit: limit(100, 100) },
    async run(a, { garmin }) {
      return garmin.get(`${BADGE_CHALLENGE}/virtualChallenge/completed`, { desc: true, start: a.start, limit: a.limit });
    },
  }),

  tool({
    name: "get_badge_challenge",
    title: "One badge challenge",
    description: "Details of one badge challenge by its UUID, as listed by the badge challenge tools.",
    toolset: "achievements",
    access: "read",
    input: {
      challenge_uuid: z
        .string()
        .trim()
        .regex(/^[0-9a-fA-F]{8}-?[0-9a-fA-F]{4}-?[0-9a-fA-F]{4}-?[0-9a-fA-F]{4}-?[0-9a-fA-F]{12}$/, "Not a UUID")
        .describe("UUID of the badge challenge"),
    },
    async run(a, { garmin }) {
      return garmin.get(`${BADGE_CHALLENGE}/badgeChallenge/${a.challenge_uuid}`);
    },
  }),

  tool({
    name: "get_active_adhoc_challenges",
    title: "Active ad-hoc challenges",
    description: "Ad-hoc (friend) challenges that are still running. get_adhoc_challenges returns the finished ones.",
    toolset: "achievements",
    access: "read",
    input: {},
    async run(_a, { garmin }) {
      return garmin.get(`${ADHOC_CHALLENGE}/nonCompleted`);
    },
  }),
];
