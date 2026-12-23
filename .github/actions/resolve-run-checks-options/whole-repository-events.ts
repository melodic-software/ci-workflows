import type { Settings } from "./strictest-settings.ts";

const EVENTS_WITHOUT_A_CHANGE = new Set(["schedule", "workflow_dispatch"]);

export function settingsForEvent(
  settings: Settings,
  eventName: string,
): Settings {
  if (!EVENTS_WITHOUT_A_CHANGE.has(eventName)) return settings;
  return {
    ...settings,
    ...(settings["osv-scanner-mode"] === "auto" && {
      "osv-scanner-mode": "enforcing",
    }),
    ...(settings["comment-lint-scope"] === "diff" && {
      "comment-lint-scope": "repo",
      "comment-lint-max-findings":
        settings["comment-lint-max-findings"] || "unlimited",
    }),
  };
}
