import { z } from "zod";
import { assertRange, date, tool, type AnyTool } from "../define";

/** PDF report export: request a report, poll its status, download it. */

const REPORT = "/reportexport-service/export";

const reportId = z
  .string()
  .regex(/^[A-Za-z0-9_-]+$/, "Letters, digits, underscores and hyphens only")
  .describe("reportId returned by request_report");

export const reportTools: AnyTool[] = [
  tool({
    name: "request_report",
    title: "Start a PDF report export",
    description:
      "Ask Garmin to build a PDF report for a date range. Returns a reportId and estimatedTimeForStatusCheck; poll get_report_status until progress.status is READY, then call download_report. No Garmin data is changed.",
    toolset: "advanced",
    access: "read",
    input: {
      category: z
        .string()
        .regex(/^[A-Za-z]+$/, "Letters only")
        .describe("Report category key. Seen in Garmin's web app: bloodPressure and wellnessactivity."),
      start_date: date("First day covered by the report"),
      end_date: date("Last day covered by the report"),
      options: z
        .record(z.string(), z.unknown())
        .optional()
        .describe(
          'Category options. bloodPressure: {"contentToSkip": [], "reportSubCategory": "DAILY" | "SEVEN_DAYS" | "FOUR_WEEKS" | "YEARLY", "reportFormat": "PDF", "requestedDateFormatKey": ...}. wellnessactivity: {"supplementalId": "<snapshot uuid>"}.',
        ),
      locale: z.string().min(2).max(20).default("en-US").describe("Language of the report, e.g. en-US or de-DE"),
    },
    async run(a, { garmin }) {
      assertRange(a.start_date, a.end_date);
      return garmin.post(`${REPORT}/init/${a.category}/${a.start_date}/${a.end_date}`, a.options ?? {}, {
        query: { locale: a.locale },
        safeRead: true, // starts an export job; changes no Garmin data
      });
    },
  }),

  tool({
    name: "get_report_status",
    title: "Progress of a report export",
    description: "Progress of a PDF report export. The report can be downloaded once progress.status is READY.",
    toolset: "advanced",
    access: "read",
    input: { report_id: reportId },
    async run(a, { garmin }) {
      return garmin.get(`${REPORT}/reportStatus/${a.report_id}`);
    },
  }),

  tool({
    name: "download_report",
    title: "Download a finished report",
    description:
      "A short-lived link to download a finished report as a PDF. Call it once get_report_status shows progress.status READY.",
    toolset: "advanced",
    access: "read",
    input: { report_id: reportId },
    async run(a, ctx) {
      return ctx.downloadLink({ path: `${REPORT}/reportContent/${a.report_id}`, filename: `report_${a.report_id}.pdf` });
    },
  }),
];
