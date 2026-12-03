import { describe, expect, it } from "vitest";
import { z } from "zod";
import { ToolInputError } from "../../src/mcp/define";
import { buildWorkout, workoutInputShape, type WorkoutInput } from "../../src/mcp/workout-builder";

const NO_TARGET = { workoutTargetTypeId: 1, workoutTargetTypeKey: "no.target", displayOrder: 1 };
const TIME = { conditionTypeId: 2, conditionTypeKey: "time", displayOrder: 2, displayable: true };
const DISTANCE = { conditionTypeId: 3, conditionTypeKey: "distance", displayOrder: 3, displayable: true };
const RUNNING = { sportTypeId: 1, sportTypeKey: "running", displayOrder: 1 };

const stepsOf = (input: WorkoutInput) => buildWorkout(input).workoutSegments[0].workoutSteps;
const run = (steps: WorkoutInput["steps"], sport: WorkoutInput["sport"] = "running"): WorkoutInput => ({ name: "Test", sport, steps });

describe("buildWorkout", () => {
  it("builds a simple run with a pace target", () => {
    const workout = buildWorkout({
      name: "Tempo 5k",
      sport: "running",
      description: "Steady tempo",
      steps: [
        { kind: "warmup", end: { type: "time", value: 600 } },
        {
          kind: "interval",
          end: { type: "distance", value: 5000 },
          target: { type: "pace", min: 270, max: 290 },
          notes: "Relaxed shoulders",
        },
        { kind: "cooldown", end: { type: "lap_button" } },
      ],
    });

    expect(workout).toEqual({
      workoutName: "Tempo 5k",
      description: "Steady tempo",
      sportType: RUNNING,
      estimatedDurationInSecs: 600,
      workoutSegments: [
        {
          segmentOrder: 1,
          sportType: RUNNING,
          workoutSteps: [
            {
              type: "ExecutableStepDTO",
              stepOrder: 1,
              stepType: { stepTypeId: 1, stepTypeKey: "warmup", displayOrder: 1 },
              endCondition: TIME,
              endConditionValue: 600,
              targetType: NO_TARGET,
            },
            {
              type: "ExecutableStepDTO",
              stepOrder: 2,
              stepType: { stepTypeId: 3, stepTypeKey: "interval", displayOrder: 3 },
              description: "Relaxed shoulders",
              endCondition: DISTANCE,
              endConditionValue: 5000,
              targetType: { workoutTargetTypeId: 6, workoutTargetTypeKey: "pace.zone", displayOrder: 1 },
              // Metres per second, slower end first: 4:50/km then 4:30/km.
              targetValueOne: expect.closeTo(3.44828, 5),
              targetValueTwo: expect.closeTo(3.7037, 5),
            },
            {
              type: "ExecutableStepDTO",
              stepOrder: 3,
              stepType: { stepTypeId: 2, stepTypeKey: "cooldown", displayOrder: 2 },
              endCondition: { conditionTypeId: 1, conditionTypeKey: "lap.button", displayOrder: 1, displayable: true },
              targetType: NO_TARGET,
            },
          ],
        },
      ],
    });
  });

  it("numbers stepOrder through repeat groups and tags children with childStepId", () => {
    const workout = buildWorkout(
      run([
        { kind: "warmup", end: { type: "time", value: 180 } },
        {
          kind: "repeat",
          iterations: 6,
          steps: [
            { kind: "interval", end: { type: "time", value: 60 } },
            { kind: "recovery", end: { type: "time", value: 60 } },
          ],
        },
        {
          kind: "repeat",
          iterations: 3,
          skip_last_rest: true,
          steps: [
            { kind: "interval", end: { type: "distance", value: 400 } },
            { kind: "rest", end: { type: "time", value: 30 } },
          ],
        },
        { kind: "cooldown", end: { type: "time", value: 120 } },
      ]),
    );
    const steps = workout.workoutSegments[0].workoutSteps;

    expect(steps.map((step) => [step.type, step.stepOrder, step.childStepId])).toEqual([
      ["ExecutableStepDTO", 1, undefined],
      ["RepeatGroupDTO", 2, 1],
      ["RepeatGroupDTO", 5, 2],
      ["ExecutableStepDTO", 8, undefined],
    ]);
    expect(steps[0]).not.toHaveProperty("childStepId");

    expect(steps[1]).toEqual({
      type: "RepeatGroupDTO",
      stepOrder: 2,
      stepType: { stepTypeId: 6, stepTypeKey: "repeat", displayOrder: 6 },
      childStepId: 1,
      numberOfIterations: 6,
      smartRepeat: false,
      endCondition: { conditionTypeId: 7, conditionTypeKey: "iterations", displayOrder: 7, displayable: false },
      endConditionValue: 6,
      workoutSteps: [
        {
          type: "ExecutableStepDTO",
          stepOrder: 3,
          stepType: { stepTypeId: 3, stepTypeKey: "interval", displayOrder: 3 },
          childStepId: 1,
          endCondition: TIME,
          endConditionValue: 60,
          targetType: NO_TARGET,
        },
        {
          type: "ExecutableStepDTO",
          stepOrder: 4,
          stepType: { stepTypeId: 4, stepTypeKey: "recovery", displayOrder: 4 },
          childStepId: 1,
          endCondition: TIME,
          endConditionValue: 60,
          targetType: NO_TARGET,
        },
      ],
    });

    expect(steps[2]).toMatchObject({
      numberOfIterations: 3,
      endConditionValue: 3,
      skipLastRestStep: true,
      workoutSteps: [
        { stepOrder: 6, childStepId: 2, endCondition: DISTANCE, endConditionValue: 400 },
        { stepOrder: 7, childStepId: 2, stepType: { stepTypeId: 5, stepTypeKey: "rest", displayOrder: 5 } },
      ],
    });
    expect(steps[1]).not.toHaveProperty("skipLastRestStep");

    // 180 + 6 x (60 + 60) + 3 x 30 + 120; distance steps add nothing.
    expect(workout.estimatedDurationInSecs).toBe(1110);
  });

  it("sends a heart-rate zone as zoneNumber and a custom range as bpm values", () => {
    const [zone, custom] = stepsOf(
      run([
        { kind: "interval", end: { type: "time", value: 1200 }, target: { type: "heart_rate_zone", zone: 4 } },
        { kind: "interval", end: { type: "time", value: 600 }, target: { type: "heart_rate", min: 140, max: 155 } },
      ]),
    );
    const heartRate = { workoutTargetTypeId: 4, workoutTargetTypeKey: "heart.rate.zone", displayOrder: 1 };

    expect(zone).toMatchObject({ targetType: heartRate, zoneNumber: 4 });
    expect(zone).not.toHaveProperty("targetValueOne");
    expect(zone).not.toHaveProperty("targetValueTwo");

    expect(custom).toMatchObject({ targetType: heartRate, targetValueOne: 140, targetValueTwo: 155 });
    expect(custom).not.toHaveProperty("zoneNumber");
  });

  it("maps power, cadence and speed targets, including a secondary target", () => {
    const [power, speed, zone] = stepsOf(
      run(
        [
          {
            kind: "interval",
            end: { type: "time", value: 300 },
            target: { type: "power", min: 220, max: 250 },
            secondary_target: { type: "cadence", min: 85, max: 95 },
          },
          { kind: "interval", end: { type: "distance", value: 10000 }, target: { type: "speed", min: 28.8, max: 36 } },
          { kind: "recovery", end: { type: "time", value: 180 }, target: { type: "power_zone", zone: 2 }, secondary_target: { type: "none" } },
        ],
        "cycling",
      ),
    );

    expect(power).toMatchObject({
      targetType: { workoutTargetTypeId: 2, workoutTargetTypeKey: "power.zone", displayOrder: 1 },
      targetValueOne: 220,
      targetValueTwo: 250,
      secondaryTargetType: { workoutTargetTypeId: 3, workoutTargetTypeKey: "cadence", displayOrder: 2 },
      secondaryTargetValueOne: 85,
      secondaryTargetValueTwo: 95,
    });
    expect(speed).toMatchObject({
      targetType: { workoutTargetTypeId: 5, workoutTargetTypeKey: "speed.zone", displayOrder: 1 },
      targetValueOne: 8,
      targetValueTwo: 10,
    });
    expect(zone).toMatchObject({
      targetType: { workoutTargetTypeId: 2, workoutTargetTypeKey: "power.zone", displayOrder: 1 },
      zoneNumber: 2,
    });
    expect(zone).not.toHaveProperty("secondaryTargetType");
    expect(buildWorkout(run([{ kind: "other", end: { type: "lap_button" } }], "cycling")).sportType).toEqual({
      sportTypeId: 2,
      sportTypeKey: "cycling",
      displayOrder: 2,
    });
  });

  it("builds strength sets with exercises, reps and load in grams", () => {
    const workout = buildWorkout(
      run(
        [
          {
            kind: "repeat",
            iterations: 4,
            steps: [
              {
                kind: "interval",
                end: { type: "reps", value: 10 },
                exercise: { category: "BENCH_PRESS", name: "BARBELL_BENCH_PRESS", weight_kg: 40 },
              },
              { kind: "rest", end: { type: "time", value: 90 } },
            ],
          },
          { kind: "interval", end: { type: "time", value: 45 }, exercise: { category: "PLANK" } },
        ],
        "strength_training",
      ),
    );
    const [group, plank] = workout.workoutSegments[0].workoutSteps;

    expect(workout.sportType).toEqual({ sportTypeId: 5, sportTypeKey: "strength_training", displayOrder: 5 });
    expect((group!.workoutSteps as unknown[])[0]).toEqual({
      type: "ExecutableStepDTO",
      stepOrder: 2,
      stepType: { stepTypeId: 3, stepTypeKey: "interval", displayOrder: 3 },
      childStepId: 1,
      endCondition: { conditionTypeId: 10, conditionTypeKey: "reps", displayOrder: 10, displayable: true },
      endConditionValue: 10,
      targetType: NO_TARGET,
      category: "BENCH_PRESS",
      exerciseName: "BARBELL_BENCH_PRESS",
      weightValue: 40000,
      weightUnit: { unitId: 8, unitKey: "kilogram", factor: 1000 },
    });
    expect(plank).toMatchObject({ stepOrder: 4, endCondition: TIME, endConditionValue: 45, category: "PLANK", exerciseName: "" });
    expect(plank).not.toHaveProperty("weightValue");
  });

  it("maps every end condition to its Garmin id and key", () => {
    const steps = stepsOf(
      run([
        { kind: "interval", end: { type: "calories", value: 200 } },
        { kind: "recovery", end: { type: "heart_rate", value: 120, compare: "below" } },
        { kind: "interval", end: { type: "power", value: 300, compare: "above" } },
        { kind: "rest", end: { type: "fixed_rest", value: 20 } },
        { kind: "rest", end: { type: "fixed_repetition", value: 105 } },
        { kind: "other", end: { type: "lap_button", value: 5 } },
      ]),
    );

    expect(steps.map((step) => [(step.endCondition as { conditionTypeId: number }).conditionTypeId, (step.endCondition as { conditionTypeKey: string }).conditionTypeKey])).toEqual([
      [4, "calories"],
      [6, "heart.rate"],
      [5, "power"],
      [8, "fixed.rest"],
      [9, "fixed.repetition"],
      [1, "lap.button"],
    ]);
    expect(steps[1]).toMatchObject({ endConditionValue: 120, endConditionCompare: "lt" });
    expect(steps[2]).toMatchObject({ endConditionValue: 300, endConditionCompare: "gt" });
    expect(steps[0]).not.toHaveProperty("endConditionCompare");
    expect(steps[5]).not.toHaveProperty("endConditionValue");
    expect(steps[5]!.stepType).toEqual({ stepTypeId: 7, stepTypeKey: "other", displayOrder: 7 });
  });

  it("uses Garmin's sport ids", () => {
    const ids = (["running", "cycling", "other", "swimming", "strength_training", "cardio_training", "yoga", "pilates", "hiit", "mobility"] as const).map(
      (sport) => {
        const workout = buildWorkout(run([{ kind: "other", end: { type: "lap_button" } }], sport));
        expect(workout.sportType.sportTypeKey).toBe(sport);
        expect(workout.workoutSegments[0].sportType).toEqual(workout.sportType);
        return workout.sportType.sportTypeId;
      },
    );
    expect(ids).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 11]);
  });

  describe("rejects what Garmin would not store correctly", () => {
    const timed = { type: "time", value: 60 } as const;
    const cases: Array<[string, WorkoutInput, RegExp]> = [
      ["a zone target without a zone", run([{ kind: "interval", end: timed, target: { type: "heart_rate_zone" } }]), /steps\[0\]\.target: heart_rate_zone needs `zone` \(1-5\)/],
      ["a heart-rate zone above 5", run([{ kind: "interval", end: timed, target: { type: "heart_rate_zone", zone: 6 } }]), /zone must be 1-5, got 6/],
      ["a zone target with a range", run([{ kind: "interval", end: timed, target: { type: "power_zone", zone: 3, min: 200, max: 250 } }]), /takes `zone`, not min\/max\. Use type "power"/],
      ["a range target with a zone", run([{ kind: "interval", end: timed, target: { type: "heart_rate", zone: 3 } }]), /not a zone\. Use type "heart_rate_zone"/],
      ["a range target missing a bound", run([{ kind: "interval", end: timed, target: { type: "pace", min: 270 } }]), /pace needs both `min` and `max` \(seconds per km\)/],
      ["a reversed range", run([{ kind: "interval", end: timed, target: { type: "pace", min: 290, max: 270 } }]), /min \(290\) must not be greater than max \(270\)/],
      ["a none target with values", run([{ kind: "interval", end: timed, target: { type: "none", zone: 2 } }]), /"none" target takes no zone/],
      ["a pace target on a ride", run([{ kind: "interval", end: timed, target: { type: "pace", min: 100, max: 120 } }], "cycling"), /cycling workouts have no pace target/],
      [
        "two targets of the same kind",
        run([{ kind: "interval", end: timed, target: { type: "heart_rate_zone", zone: 3 }, secondary_target: { type: "heart_rate", min: 140, max: 150 } }]),
        /secondary_target must be a different kind/,
      ],
      ["an end without a value", run([{ kind: "interval", end: { type: "distance" } }]), /steps\[0\]\.end: distance needs `value` \(metres\)/],
      ["fractional reps", run([{ kind: "interval", end: { type: "reps", value: 7.5 } }], "strength_training"), /reps must be a whole number/],
      ["a heart-rate end without a direction", run([{ kind: "recovery", end: { type: "heart_rate", value: 120 } }]), /heart_rate needs `compare`/],
      ["an exercise in a run", run([{ kind: "interval", end: timed, exercise: { category: "SQUAT" } }]), /`exercise` is only for strength_training, cardio_training, hiit workouts, not running/],
      [
        "a bad step inside a repeat group, with its path",
        run([{ kind: "warmup", end: timed }, { kind: "repeat", iterations: 2, steps: [{ kind: "interval", end: timed }, { kind: "recovery", end: timed, target: { type: "power_zone" } }] }]),
        /steps\[1\]\.steps\[1\]\.target: power_zone needs `zone` \(1-7\)/,
      ],
      ["walking", run([{ kind: "interval", end: timed }], "walking"), /Garmin has no walking workout sport type/],
      ["hiking", run([{ kind: "interval", end: timed }], "hiking"), /Garmin has no hiking workout sport type/],
      ["multi_sport", run([{ kind: "interval", end: timed }], "multi_sport"), /upload_workout/],
    ];

    it.each(cases)("%s", (_name, input, message) => {
      expect(() => buildWorkout(input)).toThrow(ToolInputError);
      expect(() => buildWorkout(input)).toThrow(message);
    });
  });
});

describe("workoutInputShape", () => {
  const schema = z.strictObject(workoutInputShape);
  const step = { kind: "interval", end: { type: "time", value: 60 } };

  it("accepts what buildWorkout takes and feeds it through unchanged", () => {
    const parsed = schema.parse({
      name: "  6 x 400  ",
      sport: "running",
      steps: [step, { kind: "repeat", iterations: 6, steps: [{ ...step, target: { type: "pace", min: 200, max: 215 } }] }],
    });
    expect(parsed.name).toBe("6 x 400");
    expect(buildWorkout(parsed).workoutSegments[0].workoutSteps).toHaveLength(2);
  });

  it.each([
    ["a nested repeat group", { steps: [{ kind: "repeat", iterations: 2, steps: [{ kind: "repeat", iterations: 2, steps: [step] }] }] }],
    ["an unknown step field", { steps: [{ ...step, duration: 60 }] }],
    ["an unknown sport", { sport: "rowing" }],
    ["no steps", { steps: [] }],
    ["a zero-length step", { steps: [{ kind: "interval", end: { type: "time", value: 0 } }] }],
    ["an unknown exercise category", { sport: "strength_training", steps: [{ ...step, exercise: { category: "BICEPS" } }] }],
  ])("refuses %s", (_name, override) => {
    expect(schema.safeParse({ name: "Test", sport: "running", steps: [step], ...override }).success).toBe(false);
  });

  it("describes every field, with units", () => {
    const json = JSON.stringify(z.toJSONSchema(schema, { io: "input" }));
    const undescribed: string[] = [];
    const walk = (node: unknown, path: string) => {
      if (!node || typeof node !== "object") return;
      const record = node as Record<string, unknown>;
      for (const [name, property] of Object.entries((record.properties as Record<string, unknown>) ?? {})) {
        if (!(property as { description?: string }).description) undescribed.push(`${path}.${name}`);
        walk(property, `${path}.${name}`);
      }
      for (const key of ["items", "oneOf", "anyOf"]) {
        const child = record[key];
        for (const entry of Array.isArray(child) ? child : child ? [child] : []) walk(entry, path);
      }
    };
    walk(JSON.parse(json), "");
    expect(undescribed).toEqual([]);
    expect(json).toContain("seconds per kilometre");
  });
});
