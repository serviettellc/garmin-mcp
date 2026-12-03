import { z } from "zod";
import type { Env } from "../env";
import type { GarminClient, Query } from "../garmin/client";
import type { Moment } from "../lib/time";

export type { Moment } from "../lib/time";

export const TOOLSETS = [
  "profile",
  "activities",
  "health",
  "metrics",
  "body",
  "nutrition",
  "workouts",
  "calendar",
  "courses",
  "gear",
  "devices",
  "womens_health",
  "achievements",
  "golf",
  "dogs",
  "advanced",
] as const;
export type Toolset = (typeof TOOLSETS)[number];

/**
 * - `read`: never changes anything in Garmin.
 * - `write`: creates or updates something. Needs the `garmin:write` scope.
 * - `delete`: removes data. Needs `garmin:write`, and the caller must pass `confirm: true`
 *   (the framework adds that field and enforces it).
 */
export type Access = "read" | "write" | "delete";

export interface DownloadSpec {
  /** Garmin API path, exactly as `GarminClient.download` would take it. */
  path: string;
  query?: Query;
  /** Suggested file name, with extension. */
  filename: string;
  accept?: string;
}

export interface DownloadLink {
  download_url: string;
  filename: string;
  expires_in_seconds: number;
  note: string;
}

export interface ToolContext {
  /** Calls Garmin as the signed-in user. Paths may use `{displayName}` and `{profileId}`. */
  garmin: GarminClient;
  user: {
    /** This service's account id, as shown on /account. */
    userId: string;
    /** Garmin `userProfilePk` / profile number. */
    profileId: number;
    displayName: string;
    fullName: string;
  };
  /**
   * A short-lived link the user (or the client) can open to download a file
   * straight from Garmin. Use it for binary or large files instead of inlining them.
   */
  downloadLink(spec: DownloadSpec): Promise<DownloadLink>;
  /** The user's IANA time zone from their Garmin settings (UTC if Garmin has none). Cached. */
  timeZone(): Promise<string>;
  /** Today's date, `YYYY-MM-DD`, where the user is. Use it to default an omitted date. */
  today(): Promise<string>;
  /**
   * Resolve an optional ISO 8601 timestamp into Garmin's local and GMT formats.
   * No offset means the user's own time zone; omitted means now.
   * Throws `ToolInputError` when the text is not a timestamp.
   */
  moment(timestamp?: string | null): Promise<Moment>;
  env: Env;
}

export interface ToolDef<Shape extends z.ZodRawShape> {
  /** snake_case, unique across the whole catalogue. */
  name: string;
  /** Short human title, e.g. "Sleep for a night". */
  title: string;
  /** What it returns or changes, and when to reach for it. Written for the model. */
  description: string;
  toolset: Toolset;
  access: Access;
  /** Listed by default. Non-core tools stay reachable through `find_tools` / `call_tool`. */
  core?: boolean;
  /** Zod raw shape; argument names are snake_case. */
  input: Shape;
  /** Return any JSON-serialisable value. Throw `ToolInputError` for bad arguments. */
  run(args: z.infer<z.ZodObject<Shape>>, ctx: ToolContext): Promise<unknown>;
  /** Cap on the serialised result. Defaults to 60 000 characters; large arrays are sampled to fit. */
  maxChars?: number;
}

export interface AnyTool {
  name: string;
  title: string;
  description: string;
  toolset: Toolset;
  access: Access;
  core: boolean;
  schema: z.ZodObject<any>;
  run(args: any, ctx: ToolContext): Promise<unknown>;
  maxChars?: number;
}

const confirmField = z
  .boolean()
  .optional()
  .describe("Must be true. Set it only after the user has explicitly agreed to this deletion; it cannot be undone.");

export function tool<Shape extends z.ZodRawShape>(def: ToolDef<Shape>): AnyTool {
  const shape = def.access === "delete" ? { ...def.input, confirm: confirmField } : def.input;
  return {
    name: def.name,
    title: def.title,
    description: def.description,
    toolset: def.toolset,
    access: def.access,
    core: def.core ?? false,
    schema: z.strictObject(shape),
    run: def.run as AnyTool["run"],
    maxChars: def.maxChars,
  };
}

/** A problem with the arguments. The message is shown to the model as the tool's error. */
export class ToolInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolInputError";
  }
}

// ── Shared argument fields ───────────────────────────────────────────────────

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** A calendar date. Tools never guess "today": the model passes the user's local date. */
export const date = (what = "Date") =>
  z
    .string()
    .regex(DATE_RE, "Use YYYY-MM-DD")
    .refine((value) => {
      // Round-trip: Date rolls 2026-02-30 over to March instead of rejecting it.
      const parsed = new Date(`${value}T00:00:00Z`);
      return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
    }, "Not a real calendar date")
    .describe(`${what}, as YYYY-MM-DD in the user's local time zone`);

/** An optional single day; default it in the tool body with `args.date ?? (await ctx.today())`. */
export const dateOrToday = (what = "Date") =>
  date(what)
    .optional()
    .describe(`${what}, as YYYY-MM-DD in the user's local time zone. Defaults to today.`);

/** An ISO 8601 instant for a write, e.g. `2026-12-01T07:30:00` or with an offset. */
export const timestamp = (what = "When it happened") =>
  z
    .string()
    .optional()
    .describe(`${what}, as ISO 8601 (e.g. 2026-12-01T07:30:00). Without an offset it is read in the user's Garmin time zone. Defaults to now.`);

/** A Garmin numeric id. Accepts a number or a string of digits; interpolate it straight into paths. */
export const id = (what: string) =>
  z.union([z.number().int().positive(), z.string().regex(/^\d+$/, "Digits only")]).describe(what);

export const limit = (defaultValue: number, max: number, what = "Maximum number of items to return") =>
  z.number().int().min(1).max(max).default(defaultValue).describe(`${what} (1-${max}, default ${defaultValue})`);

export const offset = (what = "Number of items to skip, for paging") =>
  z.number().int().min(0).default(0).describe(what);

// ── Helpers for tool bodies ──────────────────────────────────────────────────

const DAY_MS = 86_400_000;

function dayNumber(value: string): number {
  return Math.round(Date.parse(`${value}T00:00:00Z`) / DAY_MS);
}

/** Inclusive day count; 1 when start equals end. */
export function daysInRange(start: string, end: string): number {
  return dayNumber(end) - dayNumber(start) + 1;
}

/** Reject reversed ranges and, optionally, ranges longer than an endpoint accepts. */
export function assertRange(start: string, end: string, maxDays?: number): void {
  const days = daysInRange(start, end);
  if (days < 1) throw new ToolInputError(`start_date (${start}) must not be after end_date (${end})`);
  if (maxDays !== undefined && days > maxDays) {
    throw new ToolInputError(`Date range is ${days} days; this tool accepts at most ${maxDays}. Split it into smaller ranges.`);
  }
}

export function addDays(value: string, days: number): string {
  return new Date((dayNumber(value) + days) * DAY_MS).toISOString().slice(0, 10);
}

/** Every date from start to end, inclusive. */
export function eachDay(start: string, end: string): string[] {
  const out: string[] = [];
  for (let day = dayNumber(start); day <= dayNumber(end); day++) out.push(new Date(day * DAY_MS).toISOString().slice(0, 10));
  return out;
}

/** Split an inclusive range into consecutive windows of at most `maxDays`, for endpoints with a range limit. */
export function chunkRange(start: string, end: string, maxDays: number): Array<{ start: string; end: string }> {
  const chunks: Array<{ start: string; end: string }> = [];
  let cursor = start;
  while (dayNumber(cursor) <= dayNumber(end)) {
    const last = addDays(cursor, maxDays - 1);
    const chunkEnd = dayNumber(last) > dayNumber(end) ? end : last;
    chunks.push({ start: cursor, end: chunkEnd });
    cursor = addDays(chunkEnd, 1);
  }
  return chunks;
}

/** Keep only the named keys that are present. For trimming list items to what a model needs. */
export function pick<T extends Record<string, any>>(source: T | null | undefined, keys: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!source) return out;
  for (const key of keys) if (source[key] !== undefined && source[key] !== null) out[key] = source[key];
  return out;
}

/** Decode base64 file content passed as a tool argument. */
export function decodeBase64(value: string, what = "content_base64"): Uint8Array<ArrayBuffer> {
  try {
    const binary = atob(value.replace(/\s+/g, ""));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    throw new ToolInputError(`${what} is not valid base64`);
  }
}

/** Standard answer for a write whose Garmin response is empty. */
export function done(message: string, extra?: Record<string, unknown>): Record<string, unknown> {
  return { ok: true, message, ...extra };
}
