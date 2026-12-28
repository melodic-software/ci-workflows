import { CRON_LINE_RE } from "./direction-rules.ts";
import type { DiffHunkSample, WorkflowDocuments } from "./types.ts";
import { findMatch, type HunkLineMatch } from "./workflow-hunk-checks.ts";
import { asList, asMapping, listLeaves } from "./workflow-structure.ts";
import { normalizeYamlQuotes, stripYamlInlineComment } from "./yaml-lines.ts";

interface ScheduleChange {
  readonly effect: "reduced" | "increased";
  readonly match: HunkLineMatch;
}

interface CronFieldSpec {
  readonly min: number;
  readonly max: number;
  readonly names?: readonly string[] | undefined;
}

const MINUTE: CronFieldSpec = { min: 0, max: 59 };
const HOUR: CronFieldSpec = { min: 0, max: 23 };
const DAY_OF_MONTH: CronFieldSpec = { min: 1, max: 31 };
const MONTH: CronFieldSpec = {
  min: 1,
  max: 12,
  names: ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"],
};
const DAY_OF_WEEK: CronFieldSpec = {
  min: 0,
  max: 6,
  names: ["sun", "mon", "tue", "wed", "thu", "fri", "sat"],
};
const CRON_PART_RE = /^(?:(\*)|([a-z0-9]+)(?:-([a-z0-9]+))?)(?:\/(\d+))?$/u;
const SCHEDULE_CONDITION_RE = /\bevent\s*(?:'\s*\]\s*)?(?:\.|\[\s*')\s*schedule\b/iu;
const UNKNOWN_LINE_INDEX = -1;
const ANY = "*";
const CRON_FIELD_COUNT = 5;
const MINUTES_PER_HOUR = 60;
const SHORTEST_GITHUB_INTERVAL_MINUTES = 5;
const DAY_MS = 86_400_000;
const CALENDAR_CYCLE_START_MS = Date.UTC(2001, 0, 1);
const CALENDAR_CYCLE_DAYS = (Date.UTC(2029, 0, 1) - CALENDAR_CYCLE_START_MS) / DAY_MS;

function parseCronValue(raw: string, spec: CronFieldSpec): number | null {
  const named = spec.names?.indexOf(raw) ?? -1;
  const value = named >= 0 ? named + spec.min : Number(raw);
  return Number.isInteger(value) && value >= spec.min && value <= spec.max ? value : null;
}

function parseCronPart(part: string, spec: CronFieldSpec): readonly number[] | null {
  const match = CRON_PART_RE.exec(part);
  if (!match) return null;
  const [, any, from = "", to, rawStep] = match;
  if (!any && to === undefined && rawStep !== undefined) return null;
  const start = any ? spec.min : parseCronValue(from, spec);
  const end = any ? spec.max : parseCronValue(to ?? from, spec);
  const step = Number(rawStep ?? 1);
  if (start === null || end === null || end < start || step < 1) return null;
  const values: number[] = [];
  for (let value = start; value <= end; value += step) values.push(value);
  return values;
}

function parseCronField(field: string, spec: CronFieldSpec): ReadonlySet<number> | null {
  const values = new Set<number>();
  for (const part of field.split(",")) {
    const parsed = parseCronPart(part, spec);
    if (parsed === null) return null;
    for (const value of parsed) values.add(value);
  }
  return values;
}

function isWithinGithubInterval(minutes: ReadonlySet<number>): boolean {
  const sorted = [...minutes].sort((a, b) => a - b);
  return sorted.every((minute, index) => {
    const next = sorted[index + 1] ?? (sorted[0] ?? 0) + MINUTES_PER_HOUR;
    return next - minute >= SHORTEST_GITHUB_INTERVAL_MINUTES;
  });
}

function countMatchingDays(dayField: string, monthField: string, weekdayField: string) {
  const days = parseCronField(dayField, DAY_OF_MONTH);
  const months = parseCronField(monthField, MONTH);
  const weekdays = parseCronField(weekdayField, DAY_OF_WEEK);
  if (!days || !months || !weekdays) return null;
  const eitherDayMatches = dayField !== ANY && weekdayField !== ANY;
  if (eitherDayMatches && `${dayField}${weekdayField}`.includes(ANY)) return null;
  let count = 0;
  for (let offset = 0; offset < CALENDAR_CYCLE_DAYS; offset += 1) {
    const date = new Date(CALENDAR_CYCLE_START_MS + offset * DAY_MS);
    if (!months.has(date.getUTCMonth() + 1)) continue;
    const onDay = days.has(date.getUTCDate());
    const onWeekday = weekdays.has(date.getUTCDay());
    if (eitherDayMatches ? onDay || onWeekday : onDay && onWeekday) count += 1;
  }
  return count;
}

export function countScheduledRuns(expression: string): number | null {
  const fields = expression.trim().toLowerCase().split(/\s+/u);
  const [minuteField, hourField, dayField, monthField, weekdayField] = fields;
  if (fields.length !== CRON_FIELD_COUNT || !minuteField || !hourField) return null;
  if (!dayField || !monthField || !weekdayField) return null;
  const minutes = parseCronField(minuteField, MINUTE);
  const hours = parseCronField(hourField, HOUR);
  const days = countMatchingDays(dayField, monthField, weekdayField);
  if (!minutes || !hours || days === null || !isWithinGithubInterval(minutes)) return null;
  return minutes.size * hours.size * days;
}

const isCronLine = (line: string): boolean =>
  CRON_LINE_RE.test(normalizeYamlQuotes(stripYamlInlineComment(line)));

function sumScheduledRuns(expressions: readonly string[]): number | null {
  let total = 0;
  for (const expression of expressions) {
    const runs = countScheduledRuns(expression);
    if (runs === null) return null;
    total += runs;
  }
  return total;
}

function readSchedule(document: unknown): readonly string[] {
  const { schedule } = asMapping(asMapping(document).on);
  return asList(schedule).map((entry) => String(asMapping(entry).cron));
}

function locateSchedule({ addedLines, removedLines }: DiffHunkSample): HunkLineMatch {
  return (
    findMatch("added", addedLines, isCronLine) ??
    findMatch("removed", removedLines, isCronLine) ?? { side: "added", index: UNKNOWN_LINE_INDEX }
  );
}

function compareSchedules({ base, head }: WorkflowDocuments): ScheduleChange["effect"] | null {
  const before = readSchedule(base);
  const after = readSchedule(head);
  if (after.length === 0 || JSON.stringify(after) === JSON.stringify(before)) return null;
  const runsBefore = sumScheduledRuns(before);
  const runsAfter = sumScheduledRuns(after);
  const canStopJob =
    after.some((expression) => countScheduledRuns(expression) === 0) ||
    listLeaves(head).some(({ text }) => SCHEDULE_CONDITION_RE.test(text));
  if (canStopJob || runsBefore === null || runsAfter === null || runsAfter > runsBefore) {
    return "increased";
  }
  return runsAfter < runsBefore ? "reduced" : null;
}

/**
 * Finds a schedule that runs more often or that can stop a job. Not seen: `github.event.schedule` read
 * by a called workflow, an action, a script or `toJSON(github.event)`, and whether a rarer or removed
 * schedule was needed. Without the parsed workflows every added cron line counts as more often.
 */
export function assessScheduleChange(hunk: DiffHunkSample): ScheduleChange | null {
  if (!hunk.documents) {
    const match = findMatch("added", hunk.addedLines, isCronLine);
    return match && { effect: "increased", match };
  }
  const effect = compareSchedules(hunk.documents);
  return effect && { effect, match: locateSchedule(hunk) };
}
