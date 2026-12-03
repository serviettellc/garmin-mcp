import { z } from "zod";
import { id, limit, offset, tool, type AnyTool } from "../define";

/** Golf scorecards, shots and club statistics. */

const GOLF = "/gcs-golfcommunity/api/v2";

/** Holes 1-18 separated by ',' or '-'; spaces are tolerated and removed before the call. */
const HOLE_NUMBERS_RE = /^ *([1-9]|1[0-8])( *[,-] *([1-9]|1[0-8]))* *$/;

const scorecardId = () => id("Scorecard id, from get_golf_summary");

export const golfTools: AnyTool[] = [
  tool({
    name: "get_golf_summary",
    title: "Golf rounds",
    description:
      "The user's golf scorecards, newest first, each with course, date, strokes and its scorecard id. Start here to find a round, then use the id with the other golf tools.",
    toolset: "golf",
    access: "read",
    core: true,
    input: {
      start: offset("Number of scorecards to skip, for paging"),
      limit: limit(100, 1000, "Maximum number of scorecards to return"),
    },
    async run(a, { garmin }) {
      return garmin.get(`${GOLF}/scorecard/summary`, { "per-page": a.limit, start: a.start });
    },
  }),

  tool({
    name: "get_golf_scorecard",
    title: "Golf scorecard",
    description: "Full detail of one golf round: hole-by-hole strokes, putts, fairways and penalties, plus the longest shot distance.",
    toolset: "golf",
    access: "read",
    input: { scorecard_id: scorecardId() },
    async run(a, { garmin }) {
      return garmin.get(`${GOLF}/scorecard/detail`, {
        "scorecard-ids": a.scorecard_id,
        "include-longest-shot-distance": true,
      });
    },
  }),

  tool({
    name: "get_golf_shot_data",
    title: "Golf shots for a round",
    description:
      "Every tracked shot of one golf round, by hole: club, distance and start and end positions. Optionally limited to some holes.",
    toolset: "golf",
    access: "read",
    maxChars: 120_000,
    input: {
      scorecard_id: scorecardId(),
      hole_numbers: z
        .string()
        .regex(HOLE_NUMBERS_RE, "Holes 1-18 separated by ',' or '-'")
        .optional()
        .describe(
          "Holes to return, separated by ',' or '-', e.g. \"1,2,3\" ('-' is a separator, not a range). Omit for every hole. A list that includes holes 10-18 returns all holes, because Garmin's filter drops double-digit holes.",
        ),
    },
    async run(a, { garmin }) {
      const holes = a.hole_numbers?.replace(/ /g, "").split(/[,-]/);
      const filter = holes?.every((hole) => Number(hole) <= 9) ? holes.join("-") : undefined;
      return garmin.get(`${GOLF}/shot/scorecard/${a.scorecard_id}/hole`, { "hole-numbers": filter });
    },
  }),

  tool({
    name: "get_golf_club_stats",
    title: "Golf club statistics",
    description: "The clubs in the user's bag with per-club statistics such as average and maximum distance and shot counts.",
    toolset: "golf",
    access: "read",
    input: { limit: limit(1000, 1000, "Maximum number of clubs to return") },
    async run(a, { garmin }) {
      return garmin.get(`${GOLF}/club/player`, { "per-page": a.limit, "include-stats": true });
    },
  }),

  tool({
    name: "get_golf_user_stats",
    title: "Golf statistics overview",
    description: "Overview of the user's golf statistics, such as handicap, scoring averages and strokes gained.",
    toolset: "golf",
    access: "read",
    input: {},
    async run(_a, { garmin }) {
      return garmin.get(`${GOLF}/player/stats`);
    },
  }),
];
