import { parseAutomationConfig } from "#shared/configuration/index.ts";
import { compileAutomationSchema } from "#shared/runtime/automation-schema.fixture.ts";

const validate = compileAutomationSchema();

const VERSION_1 = { schemaVersion: 1 };
const stage = (id: string, entry: object) => ({
  ...VERSION_1,
  stages: { [id]: entry },
});
const executionStage = (entry: object) => ({
  ...VERSION_1,
  execution: { stages: { "code-review": entry } },
});
const capability = (entry: object) => ({
  ...VERSION_1,
  capabilities: { explore: entry },
});
const activity = (entry: unknown) => capability({ activities: { comment: entry } });

const rejectionsOf = (outcome: ReturnType<typeof parseAutomationConfig>) =>
  outcome.ok ? [] : outcome.rejections;
const rejectedPaths = (config: object) =>
  rejectionsOf(parseAutomationConfig({ raw: config })).map(({ path }) => path);
const messagesFor = (config: object) =>
  rejectionsOf(parseAutomationConfig({ raw: config })).map(({ message }) => message);

export {
  activity,
  capability,
  executionStage,
  messagesFor,
  rejectedPaths,
  rejectionsOf,
  stage,
  VERSION_1,
  validate,
};
