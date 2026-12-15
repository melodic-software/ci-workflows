import {
  fetchPullRequestList,
  type PullRequestReadParams,
} from "./codex-fallback-http.ts";
import { addCodexFallbackFields } from "./payload.ts";

const BASE_CHANGE_EVENTS = new Set([
  "base_ref_changed",
  "automatic_base_change_succeeded",
]);

/**
 * Time of a pull request's latest base change; empty when there was none.
 * Null, with the reason in `error`, when it could not be read.
 */
export async function fetchBaseChangedAt(
  params: PullRequestReadParams,
): Promise<{ readonly at: string | null; readonly error: string }> {
  const list = await fetchPullRequestList(
    params,
    `issues/${params.prNumber}/events`,
  );
  if (!list.ok) return { at: null, error: list.error };
  if (!list.complete) return { at: null, error: "too many events" };
  let latest = "";
  for (const { event, created_at: at } of list.items) {
    if (!BASE_CHANGE_EVENTS.has(String(event))) continue;
    if (typeof at !== "string" || Number.isNaN(Date.parse(at))) {
      return { at: null, error: "a base change has no time" };
    }
    if (latest === "" || Date.parse(at) > Date.parse(latest)) latest = at;
  }
  return { at: latest, error: "" };
}

/** Pass the base change time on to the step that reduces the verdicts. */
export function recordBaseChangedAt(
  payloadFile: string | undefined,
  baseChangedAt: string | null,
): void {
  addCodexFallbackFields(payloadFile, { baseChangedAt });
}
