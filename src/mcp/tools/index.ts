import type { AnyTool } from "../define";
import { achievementsTools } from "./achievements";
import { activitiesTools } from "./activities";
import { advancedTools } from "./advanced";
import { bodyTools } from "./body";
import { calendarTools } from "./calendar";
import { coursesTools } from "./courses";
import { devicesTools } from "./devices";
import { dogsTools } from "./dogs";
import { gearTools } from "./gear";
import { golfTools } from "./golf";
import { healthTools } from "./health";
import { metricsTools } from "./metrics";
import { nutritionTools } from "./nutrition";
import { profileTools } from "./profile";
import { reportTools } from "./reports";
import { womensHealthTools } from "./womens_health";
import { workoutsTools } from "./workouts";

/** Every tool the server can run, in listing order: the everyday areas first. */
export const ALL_TOOLS: AnyTool[] = [
  ...profileTools,
  ...activitiesTools,
  ...healthTools,
  ...metricsTools,
  ...bodyTools,
  ...nutritionTools,
  ...workoutsTools,
  ...calendarTools,
  ...coursesTools,
  ...gearTools,
  ...devicesTools,
  ...womensHealthTools,
  ...achievementsTools,
  ...golfTools,
  ...dogsTools,
  ...reportTools,
  ...advancedTools,
];

export const TOOLS_BY_NAME: ReadonlyMap<string, AnyTool> = new Map(ALL_TOOLS.map((tool) => [tool.name, tool]));
