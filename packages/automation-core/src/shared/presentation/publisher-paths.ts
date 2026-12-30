import {
  RESTRICTED_EXACT_PATHS,
  RESTRICTED_ROOT_DIRECTORIES,
} from "#shared/code-hosting/verified-commit.ts";

export const PUBLISHER_PATHS = [
  ...RESTRICTED_ROOT_DIRECTORIES.map((dir) => `${dir}/`),
  ...RESTRICTED_EXACT_PATHS,
]
  .map((path) => `\`${path}\``)
  .join(", ");

export function renderPublisherPaths(prompt: string): string {
  return prompt.replaceAll(
    "{{publisher_path_rule}}",
    `Never edit ${PUBLISHER_PATHS} (repo root, case-insensitive). If you do, the publisher rejects the whole patch.`,
  );
}
