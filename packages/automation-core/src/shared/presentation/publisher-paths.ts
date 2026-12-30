import {
  AGENT_INSTRUCTION_BASENAMES,
  RESTRICTED_EXACT_PATHS,
  RESTRICTED_ROOT_DIRECTORIES,
} from "#shared/code-hosting/verified-commit.ts";

const list = (paths: readonly string[]) => paths.map((path) => `\`${path}\``).join(", ");
const ROOT_PATHS = [
  ...RESTRICTED_ROOT_DIRECTORIES.map((dir) => `${dir}/`),
  ...RESTRICTED_EXACT_PATHS,
];
const PATHS_IN_ANY_FOLDER = [...AGENT_INSTRUCTION_BASENAMES, ".claude/"];

export const PUBLISHER_PATHS = `${list(ROOT_PATHS)} (repo root) and ${list(PATHS_IN_ANY_FOLDER)} (any folder), case-insensitive`;

export function renderPublisherPaths(prompt: string): string {
  return prompt.replaceAll(
    "{{publisher_path_rule}}",
    `Never edit ${PUBLISHER_PATHS}. If you do, the publisher rejects the whole patch.`,
  );
}
