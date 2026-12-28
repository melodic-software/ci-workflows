import { fetchPullRequestList, type PullRequestReadParams } from "./codex-fallback-http.ts";
import { addCodexFallbackFields } from "./payload.ts";

const BASE_CHANGE_EVENTS = new Set(["base_ref_changed", "automatic_base_change_succeeded"]);

async function fetchBaseChangedAt(
  params: PullRequestReadParams,
): Promise<{ readonly at: string | null; readonly error: string }> {
  const read = () => fetchPullRequestList(params, `issues/${params.prNumber}/events`);
  const first = await read();
  const list = first.ok ? first : await read();
  if (!list.ok) return { at: null, error: list.error };
  if (!list.complete) return { at: null, error: "not every event could be read" };
  return latestBaseChange(list.items);
}

export function latestBaseChange(events: readonly Record<string, unknown>[]) {
  let latest = "";
  for (const { event, created_at: at } of events) {
    if (!BASE_CHANGE_EVENTS.has(String(event))) continue;
    if (typeof at !== "string" || Number.isNaN(Date.parse(at))) {
      return { at: null, error: "a base change has no time" };
    }
    if (latest === "" || Date.parse(at) > Date.parse(latest)) latest = at;
  }
  return { at: latest, error: "" };
}

export async function readBaseChangedAt(
  params: PullRequestReadParams,
  payloadFile: string | undefined,
  warn: (message: string) => void,
): Promise<string | null> {
  const { at, error } = await fetchBaseChangedAt(params);
  if (at === null) warn(`Could not read base changes: ${error}`);
  addCodexFallbackFields(payloadFile, { baseChangedAt: at });
  return at;
}
