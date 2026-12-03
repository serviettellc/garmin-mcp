import { z } from "zod";
import { decodeBase64, done, id, pick, tool, ToolInputError, type AnyTool } from "../define";

/** Courses (saved routes), course files and PacePro pace bands. */

const COURSE = "/course-service/course";
/** Course tracks are GPS polylines; this is the most a result may carry. */
const MAX_CHARS = 120_000;
const UPLOAD_CONTENT_TYPES: Record<string, string> = {
  gpx: "application/gpx+xml",
  tcx: "application/vnd.garmin.tcx+xml",
};

/** Garmin activity type ids a course can be saved as. */
const COURSE_ACTIVITY_TYPES = {
  running: 1,
  cycling: 2,
  hiking: 3,
  mountain_biking: 5,
  trail_running: 6,
  walking: 9,
  road_biking: 10,
  gravel_cycling: 143,
} as const;

const saveAs = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .optional()
  .describe("Save the course to the user's account under this name, in one step. Omit to get the parsed course object back without saving.");

const activityType = z
  .enum(Object.keys(COURSE_ACTIVITY_TYPES) as [keyof typeof COURSE_ACTIVITY_TYPES, ...Array<keyof typeof COURSE_ACTIVITY_TYPES>])
  .default("running")
  .describe("Activity the saved course is for. Only used with save_as.");

interface GeoPoint {
  latitude: number;
  longitude: number;
  elevation?: number | null;
  [key: string]: unknown;
}

const toRadians = (degrees: number) => (degrees * Math.PI) / 180;

function haversineMeters(a: GeoPoint, b: GeoPoint): number {
  const dLat = toRadians(b.latitude - a.latitude);
  const dLon = toRadians(b.longitude - a.longitude);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRadians(a.latitude)) * Math.cos(toRadians(b.latitude)) * Math.sin(dLon / 2) ** 2;
  return 2 * 6_371_000 * Math.asin(Math.sqrt(h));
}

function initialBearing(a: GeoPoint, b: GeoPoint): number {
  const lat1 = toRadians(a.latitude);
  const lat2 = toRadians(b.latitude);
  const dLon = toRadians(b.longitude - a.longitude);
  const x = Math.sin(dLon) * Math.cos(lat2);
  const y = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLon);
  return ((Math.atan2(x, y) * 180) / Math.PI + 360) % 360;
}

/**
 * Turn what `/course/import` returns (a parsed track) into the body
 * `/course-service/course` accepts. Port of `_build_course_payload` from
 * Taxuspt/garmin_mcp (MIT); the fixed field values are that project's.
 */
export function buildCoursePayload(
  parsed: Record<string, unknown>,
  name: string,
  activityTypeId: number,
  description?: string,
): Record<string, unknown> {
  const raw = parsed.geoPoints;
  const geoPoints = (Array.isArray(raw) ? raw : []).filter(
    (point): point is GeoPoint =>
      !!point && typeof point === "object" && Number.isFinite((point as GeoPoint).latitude) && Number.isFinite((point as GeoPoint).longitude),
  );
  if (geoPoints.length < 2) throw new ToolInputError("Garmin found no usable track in that file, so there is nothing to save.");

  let distance = 0;
  let south = Infinity;
  let north = -Infinity;
  let west = Infinity;
  let east = -Infinity;
  geoPoints.forEach((point, index) => {
    if (index > 0) distance += haversineMeters(geoPoints[index - 1]!, point);
    if (point.elevation === null || point.elevation === undefined) point.elevation = 0;
    south = Math.min(south, point.latitude);
    north = Math.max(north, point.latitude);
    west = Math.min(west, point.longitude);
    east = Math.max(east, point.longitude);
  });
  const first = geoPoints[0]!;
  const last = geoPoints[geoPoints.length - 1]!;

  return {
    courseName: name,
    description: description ?? null,
    openStreetMap: false,
    matchedToSegments: false,
    userProfilePk: null,
    userGroupPk: null,
    rulePK: 2,
    geoRoutePk: null,
    sourceTypeId: 3,
    sourcePk: null,
    distanceMeter: distance,
    elevationGainMeter: 0,
    elevationLossMeter: 0,
    startPoint: { latitude: first.latitude, longitude: first.longitude, elevation: first.elevation ?? 0, distance: null, timestamp: null },
    coursePoints: [],
    boundingBox: {
      center: { latitude: (south + north) / 2, longitude: (west + east) / 2 },
      lowerLeft: { latitude: south, longitude: west },
      upperRight: { latitude: north, longitude: east },
      lowerLeftLatIsSet: true,
      lowerLeftLongIsSet: true,
      upperRightLatIsSet: true,
      upperRightLongIsSet: true,
    },
    hasShareableEvent: false,
    hasTurnDetectionDisabled: false,
    activityTypePk: activityTypeId,
    virtualPartnerId: null,
    includeLaps: false,
    elapsedSeconds: null,
    startBearing: initialBearing(first, last),
    endBearing: null,
    geoPoints,
  };
}

/** What to tell the model about a course that was just saved: the facts, not the whole track again. */
function savedSummary(saved: unknown, name: string): Record<string, unknown> {
  const fields = pick(saved as Record<string, unknown> | null, [
    "courseId",
    "courseName",
    "distanceMeter",
    "elevationGainMeter",
    "elevationLossMeter",
    "activityTypePk",
  ]);
  return { ok: true, message: `Saved course "${name}".`, ...fields };
}

const courseObject = (what: string) =>
  z
    .record(z.string(), z.unknown())
    .refine((value) => Object.keys(value).length > 0, "Must not be empty")
    .describe(what);

export const coursesTools: AnyTool[] = [
  tool({
    name: "get_courses",
    title: "The user's courses",
    description: "All courses (saved routes) the user owns, with each course's courseId, name, distance and activity type.",
    toolset: "courses",
    access: "read",
    core: true,
    input: {},
    async run(_a, { garmin }) {
      return garmin.get(`${COURSE}/owner/{displayName}`);
    },
  }),

  tool({
    name: "get_course",
    title: "One course with its track",
    description:
      "One course in full: name, distance, elevation, course points and the geoPoints of its track. A long track is sampled to fit; use download_course for the complete route.",
    toolset: "courses",
    access: "read",
    core: true,
    maxChars: MAX_CHARS,
    input: { course_id: id("courseId of the course") },
    async run(a, { garmin }) {
      return garmin.get(`${COURSE}/${a.course_id}`);
    },
  }),

  tool({
    name: "create_course",
    title: "Save a new course",
    description:
      "Save a new course from a full course object, in the shape get_course returns. The usual sources are convert_activity_to_course and import_course, whose results are not saved until passed here. Send every geoPoint: an object that was sampled for size is not the complete route.",
    toolset: "courses",
    access: "write",
    input: { course: courseObject("The course object, in the shape get_course returns") },
    async run(a, { garmin }) {
      const result = await garmin.post(COURSE, a.course, { timeoutMs: 30_000 });
      return result ?? done("Created the course.");
    },
  }),

  tool({
    name: "update_course",
    title: "Update a course",
    description:
      "Replace a course with a full course object: fetch it with get_course, change fields such as courseName, and send the whole object back. If get_course reported that geoPoints were sampled, do not send it back, because the course would lose track points.",
    toolset: "courses",
    access: "write",
    input: {
      course_id: id("courseId of the course"),
      course: courseObject("The complete course object from get_course, with the changes applied"),
    },
    async run(a, { garmin }) {
      const result = await garmin.put(`${COURSE}/${a.course_id}`, a.course, { timeoutMs: 30_000 });
      return result ?? done(`Updated course ${a.course_id}.`);
    },
  }),

  tool({
    name: "delete_course",
    title: "Delete a course",
    description: "Delete a course from the user's Garmin account by its courseId.",
    toolset: "courses",
    access: "delete",
    input: { course_id: id("courseId of the course") },
    async run(a, { garmin }) {
      const result = await garmin.delete(`${COURSE}/${a.course_id}`);
      return result ?? done(`Deleted course ${a.course_id}.`);
    },
  }),

  tool({
    name: "download_course",
    title: "Download a course file",
    description:
      "Export a course as a GPX or FIT file. Returns a short-lived download link, or the GPX text itself when inline is true.",
    toolset: "courses",
    access: "read",
    core: true,
    maxChars: MAX_CHARS,
    input: {
      course_id: id("courseId of the course"),
      format: z.enum(["gpx", "fit"]).default("gpx").describe("File format: gpx (text) or fit (binary, with elevation)"),
      inline: z
        .boolean()
        .default(false)
        .describe("Return the GPX text in the result instead of a link. A file too large to fit (about 120 000 characters) still comes back as a link. Ignored for FIT."),
    },
    async run(a, ctx) {
      const filename = `course_${a.course_id}.${a.format}`;
      const spec =
        a.format === "gpx"
          ? { path: `${COURSE}/gpx/${a.course_id}`, filename }
          : { path: `${COURSE}/fit/${a.course_id}/0`, query: { elevation: "true" }, filename };
      if (a.inline && a.format === "gpx") {
        const file = await ctx.garmin.download(spec.path);
        const inlined = { filename, content: new TextDecoder().decode(file.bytes) };
        if (JSON.stringify(inlined).length <= MAX_CHARS) return inlined;
      }
      return ctx.downloadLink(spec);
    },
  }),

  tool({
    name: "import_course",
    title: "Import a course file",
    description:
      "Turn a GPX, TCX or FIT route file into a Garmin course. With save_as, the course is saved to the user's account in one step and a short summary comes back. Without it, Garmin only parses the file and the course object (name and geoPoints) is returned unsaved.",
    toolset: "courses",
    access: "write",
    core: true,
    maxChars: MAX_CHARS,
    input: {
      filename: z
        .string()
        .regex(/^[^/\\]+\.(gpx|tcx|fit)$/i, "A file name ending in .gpx, .tcx or .fit, without a folder")
        .describe("File name with its extension: .gpx, .tcx or .fit"),
      content_text: z.string().min(1).optional().describe("File content as text, for GPX or TCX"),
      content_base64: z.string().min(1).optional().describe("File content as base64. Required for FIT; also accepted for GPX and TCX."),
      save_as: saveAs,
      activity_type: activityType,
      description: z.string().max(1000).optional().describe("Description for the saved course. Only used with save_as."),
    },
    async run(a, { garmin }) {
      const { content_text: text, content_base64: base64 } = a;
      const extension = a.filename.slice(a.filename.lastIndexOf(".") + 1).toLowerCase();
      if ((text === undefined) === (base64 === undefined)) {
        throw new ToolInputError("Pass exactly one of content_text or content_base64.");
      }
      if (extension === "fit" && base64 === undefined) {
        throw new ToolInputError("A FIT file is binary: pass it as content_base64.");
      }
      const data = base64 !== undefined ? decodeBase64(base64) : new TextEncoder().encode(text);
      const result = await garmin.upload(
        `${COURSE}/import`,
        { filename: a.filename, data, contentType: UPLOAD_CONTENT_TYPES[extension] },
        { timeoutMs: 60_000 },
      );
      if (!a.save_as) return result ?? done(`Uploaded ${a.filename}.`);
      if (!result || typeof result !== "object") throw new ToolInputError("Garmin could not parse that file into a course.");
      // Built here rather than by the model: a long track would not survive the round trip intact.
      const payload = buildCoursePayload(result as Record<string, unknown>, a.save_as, COURSE_ACTIVITY_TYPES[a.activity_type], a.description);
      return savedSummary(await garmin.post(COURSE, payload, { timeoutMs: 30_000 }), a.save_as);
    },
  }),

  tool({
    name: "convert_activity_to_course",
    title: "Course object from an activity",
    description:
      "Build a course object from the track of a recorded activity. Nothing is saved; use save_activity_as_course to add the route to the user's courses.",
    toolset: "courses",
    access: "read",
    maxChars: MAX_CHARS,
    input: { activity_id: id("Id of the activity to take the track from") },
    async run(a, { garmin }) {
      return garmin.get(`${COURSE}/convert/activity/${a.activity_id}`);
    },
  }),

  tool({
    name: "save_activity_as_course",
    title: "Save an activity's route as a course",
    description:
      "Turn the track of a recorded activity into a course and save it to the user's account in one step, so the route can be followed again on a device.",
    toolset: "courses",
    access: "write",
    core: true,
    input: {
      activity_id: id("Id of the activity to take the track from"),
      name: z.string().trim().min(1).max(100).describe("Name for the new course"),
    },
    async run(a, { garmin }) {
      const course = await garmin.get<Record<string, unknown> | null>(`${COURSE}/convert/activity/${a.activity_id}`);
      if (!course || typeof course !== "object") throw new ToolInputError(`Activity ${a.activity_id} has no track to make a course from.`);
      // Posted straight from Garmin's own conversion, so no point of the track is lost.
      return savedSummary(await garmin.post(COURSE, { ...course, courseName: a.name }, { timeoutMs: 30_000 }), a.name);
    },
  }),

  tool({
    name: "get_course_favorites",
    title: "Favorite courses",
    description: "The courses the user has marked as favorite.",
    toolset: "courses",
    access: "read",
    input: {},
    async run(_a, { garmin }) {
      return garmin.get(`${COURSE}/favorites`);
    },
  }),

  tool({
    name: "set_course_favorite",
    title: "Mark or unmark a favorite course",
    description: "Add a course to the user's favorites, or take it out again. The course itself is not changed.",
    toolset: "courses",
    access: "write",
    input: {
      course_id: id("courseId of the course"),
      favorite: z.boolean().default(true).describe("true to mark as favorite (default), false to unmark"),
    },
    async run(a, { garmin }) {
      const result = a.favorite
        ? await garmin.post(`${COURSE}/favorites`, { courseId: Number(a.course_id) })
        : await garmin.delete(`${COURSE}/favorites/course/${a.course_id}`);
      return result ?? done(`Course ${a.course_id} ${a.favorite ? "added to" : "removed from"} favorites.`);
    },
  }),

  tool({
    name: "get_pace_bands",
    title: "PacePro pace bands",
    description: "The user's PacePro pace bands: saved pacing plans for a course or distance.",
    toolset: "courses",
    access: "read",
    input: {},
    async run(_a, { garmin }) {
      return garmin.get("/course-service/pacebands");
    },
  }),
];
