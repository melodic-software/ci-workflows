// @ts-check

/** @type {readonly import("../../scripts/merge-action-options.mts").ActionOptionSpec[]} */
export const TRIGGER_OPTION_SPECS = [
  {
    key: "event-name",
    envVar: "EVENT_NAME",
    defaultEnvVar: "OPT_DEFAULT_EVENT_NAME",
  },
  {
    key: "event-path",
    envVar: "EVENT_PATH",
    defaultEnvVar: "OPT_DEFAULT_EVENT_PATH",
  },
  { key: "standards-path", envVar: "STANDARDS_DIR", defaultValue: "" },
  { key: "pr-number", envVar: "PR_NUMBER", defaultValue: "" },
  { key: "denied-actor-ids", envVar: "DENIED_ACTOR_IDS", defaultValue: "" },
  { key: "lanes-app-id", envVar: "LANES_APP_ID", defaultValue: "" },
  { key: "require-kind", envVar: "REQUIRE_KIND", defaultValue: "" },
  { key: "app-label", envVar: "APP_LABEL", defaultValue: "" },
  { key: "app-field-id", envVar: "APP_FIELD_ID", defaultValue: "" },
  { key: "app-field-option", envVar: "APP_FIELD_OPTION", defaultValue: "" },
  { key: "app-field-name", envVar: "APP_FIELD_NAME", defaultValue: "" },
  {
    key: "app-field-option-name",
    envVar: "APP_FIELD_OPTION_NAME",
    defaultValue: "",
  },
  { key: "app-field-config", envVar: "APP_FIELD_CONFIG", defaultValue: "" },
  { key: "bot-sender-ids", envVar: "BOT_SENDER_IDS", defaultValue: "" },
  {
    key: "trusted-workflow-run-path",
    envVar: "TRUSTED_WORKFLOW_RUN_PATH",
    defaultValue: "",
  },
  {
    key: "trusted-workflow-run-job",
    envVar: "TRUSTED_WORKFLOW_RUN_JOB",
    defaultValue: "",
  },
  {
    key: "trusted-workflow-run-conclusions",
    envVar: "TRUSTED_WORKFLOW_RUN_CONCLUSIONS",
    defaultValue: "success",
  },
  {
    key: "trusted-workflow-run-events",
    envVar: "TRUSTED_WORKFLOW_RUN_EVENTS",
    defaultValue: "",
  },
  { key: "allow-schedule", envVar: "ALLOW_SCHEDULE", defaultValue: "false" },
  {
    key: "ref",
    envVar: "TRIGGER_REF",
    defaultEnvVar: "OPT_DEFAULT_TRIGGER_REF",
  },
  {
    key: "sha",
    envVar: "TRIGGER_SHA",
    defaultEnvVar: "OPT_DEFAULT_TRIGGER_SHA",
  },
  { key: "issue-author", envVar: "ISSUE_AUTHOR", defaultValue: "" },
  { key: "fault-reason", envVar: "FAULT_REASON", defaultValue: "" },
  { key: "require-pr", envVar: "REQUIRE_PR", defaultValue: "true" },
  { key: "switch-name", envVar: "VERIFY_TRIGGER_SWITCH_NAME", defaultValue: "" },
  {
    key: "switch-expected-value",
    envVar: "VERIFY_TRIGGER_SWITCH_EXPECTED_VALUE",
    defaultValue: "",
  },
  {
    key: "config-path",
    envVar: "AUTOMATION_CONFIG_PATH",
    defaultValue: "automation.json",
  },
  {
    key: "traceparent",
    envVar: "VERIFY_TRIGGER_TRACEPARENT",
    defaultValue: "",
  },
];
