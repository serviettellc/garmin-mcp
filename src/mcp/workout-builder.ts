import { z } from "zod";
import { ToolInputError } from "./define";

/**
 * Turns a workout described in plain terms (steps, seconds, metres, pace per km)
 * into the JSON Garmin's workout-service stores. No Garmin calls happen here.
 *
 * Ids and keys come from Garmin's `/workout-service/workout/types` dictionary.
 */

export const WORKOUT_SPORTS = [
  "running",
  "cycling",
  "swimming",
  "strength_training",
  "cardio_training",
  "hiit",
  "yoga",
  "pilates",
  "mobility",
  "other",
  "multi_sport",
  "walking",
  "hiking",
] as const;
type Sport = (typeof WORKOUT_SPORTS)[number];

interface GarminSportType {
  sportTypeId: number;
  sportTypeKey: string;
  displayOrder?: number;
}

/** Sports this builder can produce. The three missing ones are refused in `buildWorkout`. */
const SPORT_TYPES: Partial<Record<Sport, GarminSportType>> = {
  running: { sportTypeId: 1, sportTypeKey: "running", displayOrder: 1 },
  cycling: { sportTypeId: 2, sportTypeKey: "cycling", displayOrder: 2 },
  swimming: { sportTypeId: 4, sportTypeKey: "swimming", displayOrder: 3 },
  strength_training: { sportTypeId: 5, sportTypeKey: "strength_training", displayOrder: 5 },
  cardio_training: { sportTypeId: 6, sportTypeKey: "cardio_training", displayOrder: 6 },
  hiit: { sportTypeId: 9, sportTypeKey: "hiit" },
  yoga: { sportTypeId: 7, sportTypeKey: "yoga" },
  pilates: { sportTypeId: 8, sportTypeKey: "pilates" },
  mobility: { sportTypeId: 11, sportTypeKey: "mobility" },
  other: { sportTypeId: 3, sportTypeKey: "other" },
};

const EXERCISE_SPORTS: readonly Sport[] = ["strength_training", "cardio_training", "hiit"];

const STEP_TYPE_IDS = { warmup: 1, cooldown: 2, interval: 3, recovery: 4, rest: 5, other: 7 } as const;
const REPEAT_STEP_TYPE_ID = 6;
type StepKind = keyof typeof STEP_TYPE_IDS;

const END_CONDITIONS = {
  time: { id: 2, key: "time", unit: "seconds" },
  distance: { id: 3, key: "distance", unit: "metres" },
  lap_button: { id: 1, key: "lap.button", unit: "" },
  calories: { id: 4, key: "calories", unit: "kcal" },
  heart_rate: { id: 6, key: "heart.rate", unit: "bpm" },
  power: { id: 5, key: "power", unit: "watts" },
  reps: { id: 10, key: "reps", unit: "repetitions" },
  fixed_rest: { id: 8, key: "fixed.rest", unit: "seconds" },
  fixed_repetition: { id: 9, key: "fixed.repetition", unit: "seconds" },
} as const;
const ITERATIONS_CONDITION = { id: 7, key: "iterations" } as const;
type EndType = keyof typeof END_CONDITIONS;

/** `zones` marks a target chosen by zone number; the others take a min/max range. */
const TARGET_TYPES: Record<Exclude<TargetType, "none">, { id: number; key: string; zones?: number; unit?: string }> = {
  pace: { id: 6, key: "pace.zone", unit: "seconds per km" },
  speed: { id: 5, key: "speed.zone", unit: "km/h" },
  heart_rate_zone: { id: 4, key: "heart.rate.zone", zones: 5 },
  heart_rate: { id: 4, key: "heart.rate.zone", unit: "bpm" },
  power_zone: { id: 2, key: "power.zone", zones: 7 },
  power: { id: 2, key: "power.zone", unit: "watts" },
  cadence: { id: 3, key: "cadence", unit: "steps or revolutions per minute" },
};
const TARGET_NAMES = ["none", "pace", "speed", "heart_rate_zone", "heart_rate", "power_zone", "power", "cadence"] as const;
type TargetType = (typeof TARGET_NAMES)[number];

const NO_TARGET = { workoutTargetTypeId: 1, workoutTargetTypeKey: "no.target", displayOrder: 1 } as const;
const WEIGHT_UNIT_KILOGRAM = { unitId: 8, unitKey: "kilogram", factor: 1000.0 } as const;

/** Garmin's strength exercise categories; it rejects any other value. */
const EXERCISE_CATEGORIES = [
  "BANDED_EXERCISES",
  "BATTLE_ROPE",
  "BENCH_PRESS",
  "BIKE_OUTDOOR",
  "CALF_RAISE",
  "CARDIO",
  "CARRY",
  "CHOP",
  "CORE",
  "CRUNCH",
  "CURL",
  "DEADLIFT",
  "ELLIPTICAL",
  "FLOOR_CLIMB",
  "FLYE",
  "HIP_RAISE",
  "HIP_STABILITY",
  "HIP_SWING",
  "HYPEREXTENSION",
  "INDOOR_BIKE",
  "LADDER",
  "LATERAL_RAISE",
  "LEG_CURL",
  "LEG_RAISE",
  "LUNGE",
  "OLYMPIC_LIFT",
  "PLANK",
  "PLYO",
  "PULL_UP",
  "PUSH_UP",
  "ROW",
  "RUN",
  "RUN_INDOOR",
  "SANDBAG",
  "SHOULDER_PRESS",
  "SHOULDER_STABILITY",
  "SHRUG",
  "SIT_UP",
  "SLED",
  "SLEDGE_HAMMER",
  "SQUAT",
  "STAIR_STEPPER",
  "SUSPENSION",
  "TIRE",
  "TOTAL_BODY",
  "TRICEPS_EXTENSION",
  "WARM_UP",
] as const;

// ── Input schema ─────────────────────────────────────────────────────────────

const endSchema = z.strictObject({
  type: z
    .enum(Object.keys(END_CONDITIONS) as [EndType, ...EndType[]])
    .describe(
      "What ends the step: time (seconds), distance (metres), lap_button (runs until the lap button is pressed; no value), calories (kcal), heart_rate (bpm, with compare), power (watts, with compare), reps (repetition count), fixed_rest (seconds of rest, pool-swim rest steps) or fixed_repetition (send-off time in seconds, pool-swim rest steps)",
    ),
  value: z
    .number()
    .positive()
    .optional()
    .describe("Amount in the unit of `type`: seconds, metres, kcal, bpm, watts or repetitions. Required for every type except lap_button."),
  compare: z
    .enum(["above", "below"])
    .optional()
    .describe("Required for heart_rate and power: the step ends once the reading goes above or below `value`"),
});

const targetSchema = z.strictObject({
  type: z
    .enum(TARGET_NAMES)
    .describe(
      "none, pace (min/max in seconds per kilometre), speed (min/max in km/h), heart_rate_zone (zone 1-5), heart_rate (min/max in bpm), power_zone (zone 1-7), power (min/max in watts) or cadence (min/max in steps per minute running, rpm cycling)",
    ),
  zone: z
    .number()
    .int()
    .min(1)
    .max(7)
    .optional()
    .describe("Zone number from the user's own Garmin zones: 1-5 for heart_rate_zone, 1-7 for power_zone. Not used by other types."),
  min: z
    .number()
    .positive()
    .optional()
    .describe(
      "Lower bound of a range target, in the unit of `type`. For pace it is the fast end in seconds per kilometre (270 = 4:30/km); for swimming multiply the per-100 m pace by 10.",
    ),
  max: z
    .number()
    .positive()
    .optional()
    .describe(
      "Upper bound of a range target, in the unit of `type`. For pace it is the slow end in seconds per kilometre (290 = 4:50/km). Set it equal to min for a single value.",
    ),
});

const exerciseSchema = z.strictObject({
  category: z.enum(EXERCISE_CATEGORIES).describe("Garmin exercise category"),
  name: z
    .string()
    .regex(/^[A-Z][A-Z0-9_]*$/, "Upper-case Garmin exercise key, e.g. BARBELL_BENCH_PRESS")
    .optional()
    .describe(
      "Garmin exercise key inside the category, e.g. BARBELL_BENCH_PRESS (BENCH_PRESS), LAT_PULLDOWN (PULL_UP), SEATED_CABLE_ROW (ROW), FARMERS_CARRY (CARRY). Omit it when unsure: the watch then shows the category name.",
    ),
  weight_kg: z.number().positive().optional().describe("Target load in kilograms"),
});

const stepSchema = z.strictObject({
  kind: z
    .enum(Object.keys(STEP_TYPE_IDS) as [StepKind, ...StepKind[]])
    .describe(
      "warmup, interval (the work effort; also a strength exercise), recovery (easy movement between efforts), rest (standing rest, e.g. between strength sets), cooldown or other",
    ),
  end: endSchema.describe("When the step ends"),
  target: targetSchema.optional().describe("Intensity to hold during the step. Omit for no target."),
  secondary_target: targetSchema
    .optional()
    .describe("A second target of a different kind, e.g. cadence alongside power. Same fields and units as `target`."),
  notes: z.string().optional().describe("Free-text note shown with the step, e.g. a form cue"),
  exercise: exerciseSchema
    .optional()
    .describe("The exercise performed in this step. Only for strength_training, cardio_training and hiit workouts."),
});

const repeatSchema = z.strictObject({
  kind: z.literal("repeat").describe("A repeat group: its steps run `iterations` times"),
  iterations: z.number().int().min(1).describe("How many times the group's steps run"),
  steps: z
    .array(stepSchema)
    .min(1)
    .describe("Steps of one iteration, in order. Plain steps only: repeat groups cannot be nested."),
  skip_last_rest: z.boolean().optional().describe("Leave out the final recovery or rest step of the last iteration"),
});

export const workoutInputShape = {
  name: z.string().trim().min(1).describe("Workout name shown in Garmin Connect and on the watch"),
  sport: z
    .enum(WORKOUT_SPORTS)
    .describe(
      "Sport of the workout. Garmin has no walking or hiking workout sport, so those are rejected (use running or other), and multi_sport cannot be built here (use upload_workout).",
    ),
  description: z.string().optional().describe("Notes shown with the workout"),
  steps: z
    .array(z.discriminatedUnion("kind", [stepSchema, repeatSchema]))
    .min(1)
    .describe(
      "The workout from start to finish. Each element is a plain step (kind warmup, interval, recovery, rest, cooldown or other) or a repeat group (kind repeat) holding plain steps. Durations are seconds, distances metres.",
    ),
};

export type WorkoutInput = z.infer<z.ZodObject<typeof workoutInputShape>>;
type StepInput = z.infer<typeof stepSchema>;
type EndInput = z.infer<typeof endSchema>;
type TargetInput = z.infer<typeof targetSchema>;

// ── Garmin payload ───────────────────────────────────────────────────────────

export interface GarminWorkoutStep {
  type: "ExecutableStepDTO" | "RepeatGroupDTO";
  stepOrder: number;
  [field: string]: unknown;
}

export interface GarminWorkout {
  workoutName: string;
  description?: string;
  sportType: GarminSportType;
  estimatedDurationInSecs: number;
  workoutSegments: [{ segmentOrder: 1; sportType: GarminSportType; workoutSteps: GarminWorkoutStep[] }];
}

const stepType = (key: string, id: number) => ({ stepTypeId: id, stepTypeKey: key, displayOrder: id });

const condition = (spec: { id: number; key: string }, displayable = true) => ({
  conditionTypeId: spec.id,
  conditionTypeKey: spec.key,
  displayOrder: spec.id,
  displayable,
});

function sportTypeFor(sport: Sport): GarminSportType {
  const found = SPORT_TYPES[sport];
  if (found) return { ...found };
  if (sport === "multi_sport") {
    throw new ToolInputError(
      "A multi_sport workout needs one segment per sport, which this builder cannot express. Send the full Garmin workout JSON with upload_workout instead.",
    );
  }
  throw new ToolInputError(
    `Garmin has no ${sport} workout sport type, so the workout would be stored without one. Use "running" or "other" instead.`,
  );
}

function endFields(end: EndInput, where: string): Record<string, unknown> {
  const spec = END_CONDITIONS[end.type];
  const fields: Record<string, unknown> = { endCondition: condition(spec) };
  if (end.type === "lap_button") return fields;
  if (end.value === undefined) throw new ToolInputError(`${where}.end: ${end.type} needs \`value\` (${spec.unit}).`);
  if (end.type === "reps" && !Number.isInteger(end.value)) {
    throw new ToolInputError(`${where}.end: reps must be a whole number, got ${end.value}.`);
  }
  fields.endConditionValue = end.value;
  if (end.type === "heart_rate" || end.type === "power") {
    if (!end.compare) {
      throw new ToolInputError(`${where}.end: ${end.type} needs \`compare\` ("above" or "below") to say when ${end.value} ${spec.unit} ends the step.`);
    }
    fields.endConditionCompare = end.compare === "above" ? "gt" : "lt";
  }
  return fields;
}

/** Garmin keeps pace and speed as metres per second, with the slower value first. */
function targetRange(type: TargetType, min: number, max: number): [number, number] {
  if (type === "pace") return [1000 / max, 1000 / min];
  if (type === "speed") return [(min * 1000) / 3600, (max * 1000) / 3600];
  return [min, max];
}

function targetFields(target: TargetInput | undefined, slot: 1 | 2, sport: Sport, where: string): Record<string, unknown> {
  const prefix = (field: string) => (slot === 1 ? field : `secondary${field[0]!.toUpperCase()}${field.slice(1)}`);
  if (!target || target.type === "none") {
    if (target && (target.zone !== undefined || target.min !== undefined || target.max !== undefined)) {
      throw new ToolInputError(`${where}: a "none" target takes no zone, min or max. Pick the target type you mean.`);
    }
    return slot === 1 ? { targetType: NO_TARGET } : {};
  }

  const spec = TARGET_TYPES[target.type];
  const fields: Record<string, unknown> = {
    [prefix("targetType")]: { workoutTargetTypeId: spec.id, workoutTargetTypeKey: spec.key, displayOrder: slot },
  };
  const hasRange = target.min !== undefined || target.max !== undefined;

  if (spec.zones) {
    const range = target.type.replace("_zone", "");
    if (hasRange) throw new ToolInputError(`${where}: ${target.type} takes \`zone\`, not min/max. Use type "${range}" for a custom range.`);
    if (target.zone === undefined) throw new ToolInputError(`${where}: ${target.type} needs \`zone\` (1-${spec.zones}).`);
    if (target.zone > spec.zones) throw new ToolInputError(`${where}: ${target.type} zone must be 1-${spec.zones}, got ${target.zone}.`);
    fields[prefix("zoneNumber")] = target.zone;
    return fields;
  }

  if (target.zone !== undefined) {
    const zoned = `${target.type}_zone`;
    throw new ToolInputError(
      `${where}: ${target.type} takes min/max (${spec.unit}), not a zone.${zoned in TARGET_TYPES ? ` Use type "${zoned}" for a named zone.` : ""}`,
    );
  }
  if (target.min === undefined || target.max === undefined) {
    throw new ToolInputError(`${where}: ${target.type} needs both \`min\` and \`max\` (${spec.unit}); set them equal for a single value.`);
  }
  if (target.min > target.max) {
    throw new ToolInputError(`${where}: min (${target.min}) must not be greater than max (${target.max}).`);
  }
  if (target.type === "pace" && sport === "cycling") {
    throw new ToolInputError(`${where}: cycling workouts have no pace target. Use type "speed" (km/h) instead.`);
  }
  const [low, high] = targetRange(target.type, target.min, target.max);
  fields[prefix("targetValueOne")] = low;
  fields[prefix("targetValueTwo")] = high;
  return fields;
}

/** Build the body for `POST /workout-service/workout`. Throws `ToolInputError` for combinations Garmin rejects. */
export function buildWorkout(input: WorkoutInput): GarminWorkout {
  const sportType = sportTypeFor(input.sport);
  // One counter runs through the whole workout: a repeat group takes the next
  // number and its children carry on from there.
  let order = 0;
  let groups = 0;
  let seconds = 0;

  const executable = (step: StepInput, where: string, childStepId?: number, times = 1): GarminWorkoutStep => {
    const targetId = (target?: TargetInput) => (target && target.type !== "none" ? TARGET_TYPES[target.type].id : undefined);
    const primaryId = targetId(step.target);
    if (primaryId !== undefined && primaryId === targetId(step.secondary_target)) {
      throw new ToolInputError(`${where}: secondary_target must be a different kind of target than target.`);
    }
    if (step.exercise && !EXERCISE_SPORTS.includes(input.sport)) {
      throw new ToolInputError(`${where}: \`exercise\` is only for ${EXERCISE_SPORTS.join(", ")} workouts, not ${input.sport}.`);
    }
    if (step.end.type === "time" || step.end.type === "fixed_rest") seconds += (step.end.value ?? 0) * times;

    return {
      type: "ExecutableStepDTO",
      stepOrder: ++order,
      stepType: stepType(step.kind, STEP_TYPE_IDS[step.kind]),
      ...(childStepId !== undefined ? { childStepId } : {}),
      ...(step.notes ? { description: step.notes } : {}),
      ...endFields(step.end, where),
      ...targetFields(step.target, 1, input.sport, `${where}.target`),
      ...targetFields(step.secondary_target, 2, input.sport, `${where}.secondary_target`),
      ...(step.exercise
        ? {
            category: step.exercise.category,
            exerciseName: step.exercise.name ?? "",
            // Garmin stores the load in grams, tagged with the kilogram unit.
            ...(step.exercise.weight_kg !== undefined
              ? { weightValue: step.exercise.weight_kg * 1000, weightUnit: { ...WEIGHT_UNIT_KILOGRAM } }
              : {}),
          }
        : {}),
    };
  };

  const workoutSteps = input.steps.map((step, index): GarminWorkoutStep => {
    const where = `steps[${index}]`;
    if (step.kind !== "repeat") return executable(step, where);
    const stepOrder = ++order;
    // Garmin numbers repeat groups 1, 2, 3… and stamps that number on the group and on each of its children.
    const childStepId = ++groups;
    return {
      type: "RepeatGroupDTO",
      stepOrder,
      stepType: stepType("repeat", REPEAT_STEP_TYPE_ID),
      childStepId,
      numberOfIterations: step.iterations,
      smartRepeat: false,
      endCondition: condition(ITERATIONS_CONDITION, false),
      endConditionValue: step.iterations,
      ...(step.skip_last_rest !== undefined ? { skipLastRestStep: step.skip_last_rest } : {}),
      workoutSteps: step.steps.map((child, childIndex) =>
        executable(child, `${where}.steps[${childIndex}]`, childStepId, step.iterations),
      ),
    };
  });

  return {
    workoutName: input.name,
    ...(input.description ? { description: input.description } : {}),
    sportType,
    estimatedDurationInSecs: Math.round(seconds),
    workoutSegments: [{ segmentOrder: 1, sportType: { ...sportType }, workoutSteps }],
  };
}
