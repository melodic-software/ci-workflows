export const MAX_NAMED_ISSUES = 5;
export const NAMED_ISSUES_DIRECTORY = "named-issues";

const REPOSITORY = String.raw`[\w.-]{1,100}\/[\w.-]{1,100}`;
const NUMBER = String.raw`[1-9]\d{0,9}(?!\w)`;
const REFERENCE = new RegExp(
  [
    String.raw`https?:\/\/(?:www\.)?github\.com\/(?<linkedRepository>${REPOSITORY})\/(?:issues|pull)\/(?<linkedNumber>${NUMBER})`,
    String.raw`https?:\/\/\S+`,
    String.raw`(?<![\w/.-])(?<repository>${REPOSITORY})#(?<repositoryNumber>${NUMBER})`,
    String.raw`(?<![\w&#])#(?<number>${NUMBER})`,
  ].join("|"),
  "giu",
);

/** An issue or a pull request that the task names, as `context.json` lists it. */
export type AdHocNamedIssue =
  | { readonly reference: string; readonly file: string; readonly missing?: string }
  | { readonly reference: string; readonly not_fetched: string };

export type NamedIssueReference =
  | { readonly reference: string; readonly number: number }
  | { readonly reference: string; readonly not_fetched: string };

/** Lists what the texts name, each once and in order. Only the first five of this repository get a number to read. */
export function findNamedIssues(
  texts: readonly string[],
  repository: string,
): readonly NamedIssueReference[] {
  const own = repository.toLowerCase();
  const found = new Map<string, NamedIssueReference>();
  let readable = 0;
  for (const { groups } of texts.join("\n").matchAll(REFERENCE)) {
    const digits = groups?.linkedNumber ?? groups?.repositoryNumber ?? groups?.number;
    if (digits === undefined) continue;
    const named = groups?.linkedRepository ?? groups?.repository ?? repository;
    const key = `${named.toLowerCase()}#${digits}`;
    if (found.has(key)) continue;
    if (named.toLowerCase() !== own) {
      found.set(key, {
        reference: `${named}#${digits}`,
        not_fetched: `It belongs to another repository. This run reads only ${repository}.`,
      });
    } else if (readable >= MAX_NAMED_ISSUES) {
      found.set(key, {
        reference: `#${digits}`,
        not_fetched: `A run reads at most ${MAX_NAMED_ISSUES} issues and pull requests.`,
      });
    } else {
      readable += 1;
      found.set(key, { reference: `#${digits}`, number: Number(digits) });
    }
  }
  return [...found.values()];
}
