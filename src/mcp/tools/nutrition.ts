import { z } from "zod";
import { GarminError, type GarminClient } from "../../garmin/client";
import {
  assertRange,
  date,
  dateOrToday,
  done,
  id,
  limit,
  offset,
  timestamp,
  tool,
  ToolInputError,
  type AnyTool,
  type Moment,
} from "../define";

/**
 * Food log, nutrition goals and the custom-food library.
 * The write side is ported from Taxuspt/garmin_mcp (MIT); python-garminconnect only reads.
 */

const NUTRITION = "/nutrition-service";
const CUSTOM_FOOD = `${NUTRITION}/customFood`;
const PAGE = 20;

type Json = Record<string, any>;

const isRecord = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

/** Food, serving and log-entry ids: 32-character hex for Garmin's own records, digits for FatSecret catalogue entries. */
const key = (what: string) =>
  z.union([z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, "Letters, digits, - and _ only"), z.number().int().positive()]).describe(what);

const amount = (what: string) => z.number().min(0).optional().describe(`${what} per serving`);

const nutrientArgs = {
  carbs: amount("Carbohydrates, grams"),
  protein: amount("Protein, grams"),
  fat: amount("Total fat, grams"),
  fiber: amount("Fiber, grams"),
  sugar: amount("Sugar, grams"),
  saturated_fat: amount("Saturated fat, grams"),
  sodium: amount("Sodium, milligrams"),
  cholesterol: amount("Cholesterol, milligrams"),
  potassium: amount("Potassium, milligrams"),
  trans_fat: amount("Trans fat, grams"),
  calcium: amount("Calcium, milligrams (an absolute amount, not % daily value)"),
  iron: amount("Iron, milligrams (an absolute amount, not % daily value)"),
  vitamin_d: amount("Vitamin D, micrograms (an absolute amount, not % daily value)"),
};

const camel = (name: string) => name.replace(/_(\w)/g, (_match, letter: string) => letter.toUpperCase());

/** Garmin takes amounts as strings and wants whole numbers without a decimal part ("160", not "160.0"). */
const numToStr = (value: unknown): string =>
  typeof value === "string" && value.trim() && Number.isFinite(Number(value)) ? String(Number(value)) : String(value);

/** The optional nutrients of a serving: values passed in win, otherwise whatever the stored serving has. */
function nutrients(args: Json, stored: Json = {}): Record<string, string> {
  const out: Record<string, string> = {};
  for (const arg of Object.keys(nutrientArgs)) {
    const value = args[arg] ?? stored[camel(arg)];
    if (value !== undefined && value !== null) out[camel(arg)] = numToStr(value);
  }
  return out;
}

const newServing = (a: Json): Json => ({
  servingUnit: a.serving_unit,
  numberOfUnits: numToStr(a.number_of_units),
  calories: numToStr(a.calories),
  ...nutrients(a),
});

function customFoodBody(name: string, brand: unknown, serving: Json, foodId?: string): Json {
  return {
    foodMetaData: {
      ...(foodId === undefined ? {} : { foodId }),
      foodName: name,
      foodType: "GENERIC",
      source: "GARMIN",
      regionCode: "US",
      languageCode: "en",
      ...(brand === undefined || brand === null ? {} : { brandName: brand }),
    },
    nutritionContents: [serving],
  };
}

const hasId = (foodId: string) => (food: Json) => String(food.foodMetaData?.foodId ?? "") === foodId;
const hasName = (name: string) => (food: Json) =>
  String((food.foodMetaData || food).foodName ?? "").toLowerCase() === name.toLowerCase();

/**
 * Page through the custom-food library until `match` hits or the results run out.
 * `complete` is false when `maxPages` ran out first, so a miss then proves nothing.
 */
async function findCustomFood(garmin: GarminClient, search: string, maxPages: number, match: (food: Json) => boolean) {
  let pages = 0;
  while (pages < maxPages) {
    const data = await garmin.get(CUSTOM_FOOD, { searchExpression: search, start: pages++ * PAGE, limit: PAGE, includeContent: true });
    const foods: unknown[] = isRecord(data) && Array.isArray(data.customFoods) ? data.customFoods : [];
    const food = foods.find((item): item is Json => isRecord(item) && match(item));
    if (food) return { food, pages, complete: true };
    if (foods.length < PAGE) return { food: undefined, pages, complete: true };
  }
  return { food: undefined, pages, complete: false };
}

function customFoodIds(food: unknown): { foodId?: string; servingId?: string } {
  if (!isRecord(food)) return {};
  const foodId = (food.foodMetaData || food).foodId || food.foodId;
  const servingId = food.nutritionContents?.[0]?.servingId;
  return {
    foodId: foodId === undefined || foodId === null ? undefined : String(foodId),
    servingId: servingId === undefined || servingId === null ? undefined : String(servingId),
  };
}

/** Garmin answers 403 on the food catalogue of accounts that have never set up nutrition tracking. */
function nutritionUnavailable(error: unknown): never {
  if (error instanceof GarminError && error.status === 403) {
    throw new ToolInputError(
      `Garmin refused the food search with HTTP 403, which is what it answers when nutrition tracking is not set up on the account (see get_nutrition_status). (${error.message})`,
    );
  }
  throw error;
}

/** Garmin answers 403 on the custom-food endpoints of accounts that do not have the feature. */
function customFoodsUnavailable(error: unknown): never {
  if (error instanceof GarminError && error.status === 403) {
    throw new ToolInputError(
      `Garmin refused the custom-food request with HTTP 403, which is what it answers when custom foods are not available on the account. (${error.message})`,
    );
  }
  throw error;
}

const mealTime = (when: Moment) => when.local.slice(11, 19);
const logTimestamp = () => `${new Date().toISOString().slice(0, 19)}.000Z`;

/** Every log entry belongs to a meal: the one whose time window holds the entry's time, otherwise Snacks. */
async function mealIdAt(garmin: GarminClient, when: Moment): Promise<unknown> {
  const time = mealTime(when);
  const data = await garmin.get(`${NUTRITION}/meals/${when.date}`);
  const meals: Json[] = isRecord(data) && Array.isArray(data.meals) ? data.meals.filter(isRecord) : [];
  const meal =
    meals.find((m) => typeof m.startTime === "string" && typeof m.endTime === "string" && m.startTime <= time && time <= m.endTime) ??
    meals.find((m) => m.mealName === "SNACKS");
  if (!meal) {
    throw new ToolInputError(
      `Garmin has no meal windows for ${when.date}, so nothing can be logged at ${time}. Nutrition tracking may not be set up on this account.`,
    );
  }
  return meal.mealId;
}

const foodLogBody = (when: Moment, mealId: unknown, foodId: string, servingId: string, source: string, servingQty: number) => ({
  mealDate: when.date,
  foodLogItems: [
    {
      logTimestamp: logTimestamp(),
      logSource: "GCW",
      logCategory: "REGULAR_LOG",
      mealTime: mealTime(when),
      action: "ADD",
      mealId,
      foodId,
      servingId,
      source,
      regionCode: "US",
      languageCode: "en",
      servingQty,
    },
  ],
});

const eatenAt = () => timestamp("When the food was eaten; the time of day decides which meal it is filed under");

export const nutritionTools: AnyTool[] = [
  tool({
    name: "get_nutrition_status",
    title: "Nutrition tracking status",
    description: "Whether the account uses Garmin's nutrition tracking or a linked MyFitnessPal account. Check this when the food log comes back empty.",
    toolset: "nutrition",
    access: "read",
    input: {},
    async run(_a, { garmin }) {
      return garmin.get(`${NUTRITION}/user/nutritionCurrentStatus`);
    },
  }),

  tool({
    name: "get_calorie_summary",
    title: "Calories per meal for a date range",
    description: "Daily nutrition totals broken down by meal, with the calorie and macro goals, for each day between two dates.",
    toolset: "nutrition",
    access: "read",
    input: {
      start_date: date("First day"),
      end_date: date("Last day"),
      current_date: dateOrToday("The day Garmin should treat as today"),
    },
    async run(a, ctx) {
      assertRange(a.start_date, a.end_date);
      return ctx.garmin.get(`${NUTRITION}/calorie/summary/daily`, {
        startDate: a.start_date,
        endDate: a.end_date,
        currentDate: a.current_date ?? (await ctx.today()),
        isDataForReport: "true",
      });
    },
  }),

  tool({
    name: "get_nutrition_daily_food_log",
    title: "Food log for one day",
    description:
      "Everything logged as eaten on one day, grouped by meal, with calories and macros per item and each entry's logId (needed to delete it). Includes the day's goals and totals unless switched off.",
    toolset: "nutrition",
    access: "read",
    core: true,
    input: {
      date: dateOrToday(),
      include_goals: z.boolean().default(true).describe("Include the day's calorie and macro goals"),
      include_nutrition: z.boolean().default(true).describe("Include the day's nutrition totals"),
      meal_id: id("mealId from get_nutrition_daily_meals, to return a single meal").optional(),
    },
    async run(a, ctx) {
      return ctx.garmin.get(`${NUTRITION}/food/logs/${a.date ?? (await ctx.today())}`, {
        includeGoals: a.include_goals,
        includeNutrition: a.include_nutrition,
        mealId: a.meal_id,
      });
    },
  }),

  tool({
    name: "get_nutrition_summary_between_dates",
    title: "Daily nutrition totals for a date range",
    description:
      "One compact entry per day between two dates (at most 61 days): calories, carbs, protein and fat in grams, and item_count, the number of foods logged. Use it for multi-day intake analysis instead of reading each day's food log. A day with a low item_count was probably only partly logged, so leave it out of averages.",
    toolset: "nutrition",
    access: "read",
    input: { start_date: date("First day"), end_date: date("Last day") },
    async run(a, { garmin }) {
      assertRange(a.start_date, a.end_date, 61);
      const data = await garmin.get(`${NUTRITION}/food/logs/range`, { startDate: a.start_date, endDate: a.end_date });
      const summaries: Json[] = isRecord(data) && Array.isArray(data.dailyNutritionSummaries) ? data.dailyNutritionSummaries : [];
      return {
        start_date: a.start_date,
        end_date: a.end_date,
        days: summaries.map((day) => {
          const content: Json = day.dailyNutritionContent ?? {};
          const meals: Json[] = day.mealDetails ?? [];
          return {
            date: day.mealDate,
            calories: content.calories,
            carbs: content.carbs,
            protein: content.protein,
            fat: content.fat,
            item_count: meals.reduce((count, meal) => count + (meal.loggedFoods?.length ?? 0), 0),
          };
        }),
      };
    },
  }),

  tool({
    name: "get_nutrition_daily_meals",
    title: "Meals for one day",
    description: "The day's meals (breakfast, lunch, dinner, snacks) with each meal's mealId, time window and nutrition totals.",
    toolset: "nutrition",
    access: "read",
    input: { date: dateOrToday() },
    async run(a, ctx) {
      return ctx.garmin.get(`${NUTRITION}/meals/${a.date ?? (await ctx.today())}`);
    },
  }),

  tool({
    name: "get_nutrition_daily_settings",
    title: "Nutrition goals for one day",
    description: "The nutrition plan in force on a day: calorie goal, macro goals and the weight goal they are derived from.",
    toolset: "nutrition",
    access: "read",
    input: { date: dateOrToday() },
    async run(a, ctx) {
      return ctx.garmin.get(`${NUTRITION}/settings/${a.date ?? (await ctx.today())}`);
    },
  }),

  tool({
    name: "set_nutrition_daily_settings",
    title: "Change nutrition goals",
    description:
      "Change the daily calorie goal and/or macro goals from a given day on. Only the goals you pass change; the rest of the stored settings are written back untouched. Returns the settings as stored afterwards.",
    toolset: "nutrition",
    access: "write",
    input: {
      date: dateOrToday("Day the goals apply to"),
      calorie_goal: z.number().int().min(0).optional().describe("Daily calorie target, kcal"),
      carbs_grams: z.number().int().min(0).optional().describe("Daily carbohydrate target, grams"),
      fat_grams: z.number().int().min(0).optional().describe("Daily fat target, grams"),
      protein_grams: z.number().int().min(0).optional().describe("Daily protein target, grams"),
      target_date: date("New target date for the weight goal")
        .optional()
        .describe(
          "New target date (YYYY-MM-DD, after `date`) for the weight goal stored with these settings. Only needed when the stored target date has already passed, which makes Garmin reject the update.",
        ),
    },
    async run(a, ctx) {
      const macros: Json = {};
      if (a.carbs_grams !== undefined) macros.carbs = a.carbs_grams;
      if (a.fat_grams !== undefined) macros.fat = a.fat_grams;
      if (a.protein_grams !== undefined) macros.protein = a.protein_grams;
      const hasMacros = Object.keys(macros).length > 0;
      if (a.calorie_goal === undefined && !hasMacros) {
        throw new ToolInputError("Nothing to update: pass at least one of calorie_goal, carbs_grams, fat_grams, protein_grams.");
      }
      const day = a.date ?? (await ctx.today());
      if (a.target_date !== undefined && a.target_date <= day) {
        throw new ToolInputError(
          `target_date (${a.target_date}) must be after date (${day}); Garmin requires the weight goal's target to be later than the day being written.`,
        );
      }
      const url = `${NUTRITION}/settings/${day}`;
      const current = await ctx.garmin.get(url);
      if (!isRecord(current) || Object.keys(current).length === 0) {
        throw new ToolInputError(`Could not read the current nutrition settings for ${day}, so nothing was changed.`);
      }
      const settings: Json = { ...current };
      if (a.target_date !== undefined) {
        settings.targetDate = a.target_date;
      } else if (settings.targetDate && String(settings.targetDate) <= day) {
        throw new ToolInputError(
          `Cannot update nutrition settings for ${day}: the weight goal's target date (${settings.targetDate}) is not after ${day}, and Garmin rejects the whole update in that case. Either pass target_date (after ${day}) to move the weight goal's target as part of this update, or have the user change or end the weight goal in Garmin Connect first.`,
        );
      }
      if (a.calorie_goal !== undefined) settings.calorieGoal = a.calorie_goal;
      if (hasMacros) {
        const stored = settings.macroGoals ?? {};
        if (!isRecord(stored)) throw new ToolInputError("Could not read the current macro goals, so nothing was changed.");
        settings.macroGoals = { ...stored, ...macros };
      }
      const saved = await ctx.garmin.put(url, settings);
      if (isRecord(saved) && Object.keys(saved).length > 0) return saved;
      const stored = await ctx.garmin.get(url).catch(() => null);
      return isRecord(stored) && Object.keys(stored).length > 0
        ? stored
        : done(`Nutrition goals for ${day} were submitted, but the stored settings could not be read back to verify them.`);
    },
  }),

  tool({
    name: "search_foods",
    title: "Search the food catalogue",
    description:
      "Search Garmin's food catalogue (FatSecret branded and generic foods plus the user's custom foods) by name or brand. Returns each food's food_id and source and its servings with serving_id, calories and macros; pass food_id, serving_id and source to log_custom_food to log it.",
    toolset: "nutrition",
    access: "read",
    core: true,
    input: {
      query: z.string().min(1).max(200).describe('Food name or brand, e.g. "Greek yogurt"'),
      start: offset(),
      limit: limit(20, 50),
    },
    async run(a, { garmin }) {
      const data = await garmin
        .get(`${NUTRITION}/food/search`, { searchExpression: a.query, start: a.start, limit: a.limit })
        .catch(nutritionUnavailable);
      const found: unknown[] = isRecord(data) && Array.isArray(data.results) ? data.results : [];
      const results = found.flatMap((item) => {
        const meta = isRecord(item) ? item.foodMetaData : undefined;
        if (!isRecord(item) || !isRecord(meta)) return [];
        const servings: unknown[] = Array.isArray(item.nutritionContents) ? item.nutritionContents : [];
        return [
          {
            food_id: meta.foodId,
            name: meta.foodName,
            food_type: meta.foodType,
            source: meta.source,
            region: meta.regionCode,
            language: meta.languageCode,
            servings: servings.filter(isRecord).map((s) => ({
              serving_id: s.servingId,
              serving_unit: s.servingUnit,
              number_of_units: s.numberOfUnits,
              calories: s.calories,
              carbs_g: s.carbs,
              protein_g: s.protein,
              fat_g: s.fat,
              fiber_g: s.fiber,
              sodium_mg: s.sodium,
            })),
            brand: meta.brandName || undefined,
          },
        ];
      });
      return { count: results.length, has_more: isRecord(data) && Boolean(data.moreDataAvailable), results };
    },
  }),

  tool({
    name: "get_custom_foods",
    title: "Custom foods",
    description:
      "List or search the foods the user has created themselves, with each food's foodId and its serving's servingId (both needed to log, update or delete it). Search here before creating a food, to avoid duplicates.",
    toolset: "nutrition",
    access: "read",
    input: {
      search: z.string().max(200).default("").describe("Text to look for in food names. Empty lists every custom food."),
      start: offset(),
      limit: limit(20, 50),
    },
    async run(a, { garmin }) {
      return garmin
        .get(CUSTOM_FOOD, { searchExpression: a.search, start: a.start, limit: a.limit, includeContent: true })
        .catch(customFoodsUnavailable);
    },
  }),

  tool({
    name: "get_custom_food_serving_units",
    title: "Serving units for custom foods",
    description: "The serving units Garmin accepts when creating or updating a custom food (for example G, ML, OZ).",
    toolset: "nutrition",
    access: "read",
    input: {},
    async run(_a, { garmin }) {
      return garmin.get(`${NUTRITION}/metadata/customFoodServingUnits`).catch(customFoodsUnavailable);
    },
  }),

  tool({
    name: "create_custom_food",
    title: "Create a custom food",
    description:
      "Add a food to the user's own food library, with nutrition per serving. Returns the new food with its foodId and servingId; if Garmin returns nothing, look them up with get_custom_foods. It does not log anything: use log_custom_food, or upsert_and_log to do both.",
    toolset: "nutrition",
    access: "write",
    input: {
      food_name: z.string().min(1).max(200).describe("Name of the food"),
      calories: z.number().min(0).describe("Calories (kcal) per serving"),
      serving_unit: z.string().min(1).max(40).default("G").describe("Serving unit key from get_custom_food_serving_units, e.g. G, ML, OZ"),
      number_of_units: z.number().positive().default(100).describe("Serving size, in serving_unit (default 100)"),
      brand_name: z.string().max(200).optional().describe("Brand or vendor name"),
      ...nutrientArgs,
    },
    async run(a, { garmin }) {
      const result = await garmin.put(CUSTOM_FOOD, customFoodBody(a.food_name, a.brand_name, newServing(a)));
      return result ?? done(`Created custom food "${a.food_name}". Garmin returned no ids; look them up with get_custom_foods.`);
    },
  }),

  tool({
    name: "update_custom_food",
    title: "Update a custom food",
    description:
      "Change a custom food's name, calories, serving, brand or nutrients. Garmin replaces the whole record, so the stored food is read first and anything you leave out is carried over. Only future logs change: entries already logged keep the nutrition they were logged with.",
    toolset: "nutrition",
    access: "write",
    input: {
      food_id: key("foodId of the custom food (from get_custom_foods)"),
      serving_id: key("servingId of the food's serving (from get_custom_foods)"),
      food_name: z.string().min(1).max(200).describe("Name of the food; pass the current name to keep it"),
      calories: z.number().min(0).describe("Calories (kcal) per serving"),
      serving_unit: z.string().min(1).max(40).optional().describe("Serving unit key, e.g. G, ML, OZ. Omit to keep the stored unit."),
      number_of_units: z.number().positive().optional().describe("Serving size, in serving_unit. Omit to keep the stored size."),
      brand_name: z.string().max(200).optional().describe("Brand or vendor name. Omit to keep the stored brand."),
      ...nutrientArgs,
    },
    async run(a, { garmin }) {
      const foodId = String(a.food_id);
      const byName = await findCustomFood(garmin, a.food_name, 3, hasId(foodId));
      const stored = byName.food ?? (await findCustomFood(garmin, "", 7 - byName.pages, hasId(foodId))).food;
      if (!stored && (a.serving_unit === undefined || a.number_of_units === undefined)) {
        throw new ToolInputError(
          `Could not find custom food ${foodId} to carry over the fields you left out, so nothing was changed. Check the id with get_custom_foods, or pass serving_unit and number_of_units (plus every nutrient and the brand to keep) to replace the record in full.`,
        );
      }
      const serving: Json = stored?.nutritionContents?.[0] ?? {};
      const result = await garmin.put(
        CUSTOM_FOOD,
        customFoodBody(
          a.food_name,
          a.brand_name ?? stored?.foodMetaData?.brandName,
          {
            servingId: String(a.serving_id),
            servingUnit: a.serving_unit ?? serving.servingUnit ?? "G",
            numberOfUnits: numToStr(a.number_of_units ?? serving.numberOfUnits ?? 100),
            calories: numToStr(a.calories),
            ...nutrients(a, serving),
          },
          foodId,
        ),
      );
      return result ?? done(`Updated custom food ${foodId}.`);
    },
  }),

  tool({
    name: "delete_custom_food",
    title: "Delete a custom food",
    description:
      "Remove a food from the user's own food library, by its foodId from get_custom_foods (match the exact id, not just the name). Entries already logged with it stay in the food log and still count, but are marked inactive.",
    toolset: "nutrition",
    access: "delete",
    input: { food_id: key("foodId of the custom food (from get_custom_foods)") },
    async run(a, { garmin }) {
      await garmin.delete(`${CUSTOM_FOOD}/${a.food_id}`);
      return done(`Deleted custom food ${a.food_id}.`);
    },
  }),

  tool({
    name: "log_custom_food",
    title: "Log a catalogue or custom food",
    description:
      "Add a food from search_foods or get_custom_foods to the food log, by its food id and serving id. The meal is chosen from the time: the meal whose window contains it, otherwise Snacks.",
    toolset: "nutrition",
    access: "write",
    input: {
      food_id: key("Food id: foodId from get_custom_foods, or food_id from search_foods"),
      serving_id: key("Serving id of the serving to log, from the same result"),
      serving_qty: z.number().positive().default(1).describe("Number of servings eaten (default 1)"),
      source: z
        .string()
        .regex(/^[A-Z_]+$/, "Upper-case source key, e.g. GARMIN")
        .default("GARMIN")
        .describe("Where the food comes from: GARMIN for the user's custom foods (default), or the `source` of the search_foods result, e.g. FATSECRET. Garmin rejects a mismatch."),
      timestamp: eatenAt(),
    },
    async run(a, ctx) {
      const when = await ctx.moment(a.timestamp);
      const mealId = await mealIdAt(ctx.garmin, when);
      const result = await ctx.garmin.put(
        `${NUTRITION}/food/logs`,
        foodLogBody(when, mealId, String(a.food_id), String(a.serving_id), a.source, a.serving_qty),
      );
      return result ?? done(`Logged food ${a.food_id} on ${when.date} at ${mealTime(when)}.`);
    },
  }),

  tool({
    name: "log_food",
    title: "Quick-add a food entry",
    description:
      "Log something eaten by name with its calories and macros, without needing a food from the catalogue (Garmin's Quick Add). The meal is chosen from the time: the meal whose window contains it, otherwise Snacks.",
    toolset: "nutrition",
    access: "write",
    core: true,
    input: {
      name: z.string().min(1).max(200).describe("What was eaten, as it should appear in the log"),
      calories: z.number().min(0).describe("Calories, kcal"),
      carbs: z.number().min(0).describe("Carbohydrates, grams"),
      protein: z.number().min(0).describe("Protein, grams"),
      fat: z.number().min(0).describe("Fat, grams"),
      timestamp: eatenAt(),
    },
    async run(a, ctx) {
      const when = await ctx.moment(a.timestamp);
      const mealId = await mealIdAt(ctx.garmin, when);
      const result = await ctx.garmin.put(`${NUTRITION}/food/logs/quickAdd`, {
        mealDate: when.date,
        quickAddItems: [
          {
            name: a.name,
            logId: null,
            logTimestamp: logTimestamp(),
            logSource: "GCW",
            logCategory: "QUICK_ADD",
            mealTime: mealTime(when),
            mealId,
            action: "ADD",
            calories: numToStr(a.calories),
            carbs: numToStr(a.carbs),
            protein: numToStr(a.protein),
            fat: numToStr(a.fat),
          },
        ],
      });
      return result ?? done(`Logged "${a.name}" (${a.calories} kcal) on ${when.date} at ${mealTime(when)}.`);
    },
  }),

  tool({
    name: "delete_food_log",
    title: "Delete a food log entry",
    description: "Remove one entry from the food log, by its logId from get_nutrition_daily_food_log. Works for quick-add and catalogue entries.",
    toolset: "nutrition",
    access: "delete",
    input: {
      log_id: key("logId of the entry (from get_nutrition_daily_food_log)"),
      meal_date: date("Day the entry is logged on"),
    },
    async run(a, { garmin }) {
      try {
        await garmin.delete(`${NUTRITION}/food/logs/${a.meal_date}`, { json: { logIds: [String(a.log_id)] } });
      } catch (error) {
        if (error instanceof GarminError && error.status === 404) {
          throw new ToolInputError(`Food log entry ${a.log_id} was not found on ${a.meal_date}; nothing was deleted.`);
        }
        throw error;
      }
      return done(`Deleted food log entry ${a.log_id} from ${a.meal_date}.`);
    },
  }),

  tool({
    name: "upsert_and_log",
    title: "Find or create a custom food and log it",
    description:
      "Log a custom food by name in one step: an existing custom food with exactly that name (case-insensitive) is logged as stored, otherwise it is created from the values given and then logged. For an existing food only serving_qty and timestamp apply; the nutrition, serving and brand arguments are ignored and the stored food is not changed (use update_custom_food for that). Safe to retry after a failure: the food is found by name, not created twice.",
    toolset: "nutrition",
    access: "write",
    input: {
      food_name: z.string().min(1).max(200).describe("Name of the custom food to find or create"),
      calories: z.number().min(0).describe("Calories (kcal) per serving; used only when the food is created"),
      carbs: amount("Used only when the food is created: carbohydrates, grams"),
      protein: amount("Used only when the food is created: protein, grams"),
      fat: amount("Used only when the food is created: total fat, grams"),
      brand_name: z.string().max(200).optional().describe("Brand or vendor name; used only when the food is created"),
      serving_unit: z
        .string()
        .min(1)
        .max(40)
        .default("G")
        .describe("Serving unit key, e.g. G, ML, OZ; used only when the food is created"),
      number_of_units: z.number().positive().default(100).describe("Serving size, in serving_unit (default 100); used only when the food is created"),
      serving_qty: z.number().positive().default(1).describe("Number of servings eaten (default 1)"),
      timestamp: eatenAt(),
    },
    async run(a, ctx) {
      const { garmin } = ctx;
      const when = await ctx.moment(a.timestamp);
      const named = hasName(a.food_name);
      const search = await findCustomFood(garmin, a.food_name, 3, named);
      if (!search.complete) {
        throw new ToolInputError(
          `More than ${3 * PAGE} custom foods match "${a.food_name}", too many to tell whether it already exists, so nothing was created or logged. Find it with get_custom_foods and log it with log_custom_food.`,
        );
      }
      let { foodId, servingId } = customFoodIds(search.food);
      const mealId = await mealIdAt(garmin, when);
      const created = !search.food;
      if (created) {
        ({ foodId, servingId } = customFoodIds(await garmin.put(CUSTOM_FOOD, customFoodBody(a.food_name, a.brand_name, newServing(a)))));
        if (!foodId || !servingId) {
          const stored = customFoodIds((await findCustomFood(garmin, a.food_name, Math.min(3, 5 - search.pages), named)).food);
          foodId = stored.foodId ?? foodId;
          servingId = stored.servingId ?? servingId;
        }
      }
      if (!foodId || !servingId) {
        throw new ToolInputError(
          created
            ? `Custom food "${a.food_name}" was created, but its foodId/servingId could not be read back, so nothing was logged. Do not create it again: find it with get_custom_foods and log it with log_custom_food.`
            : `The stored custom food "${a.food_name}" has no usable foodId/servingId, so it was not logged, and no duplicate was created.`,
        );
      }
      const result = await garmin.put(`${NUTRITION}/food/logs`, foodLogBody(when, mealId, foodId, servingId, "GARMIN", a.serving_qty));
      return (
        result ??
        done(`Logged ${a.serving_qty} serving(s) of "${a.food_name}" on ${when.date} at ${mealTime(when)}.`, {
          food_id: foodId,
          serving_id: servingId,
          custom_food_created: created,
        })
      );
    },
  }),
];
