import path from "node:path";

const COMMENT_LINE_RE = /^\s*#.*$/gmu;
const OWN_FILE_RE = /\$\{BASH_SOURCE\[0\]\}/gu;
const OWN_DIRECTORY_RE = /\$\{BASH_SOURCE\[0\]%\/\*\}/gu;
const ACTION_PATH_EXPRESSION_RE = /\$\{\{\s*github\.action_path\s*\}\}/gu;
const VARIABLE_RE = /\$(?:\{(\w+)\}|(\w+))/gu;
const PLACE = String.raw`"?@\{(\d+)\}((?:/[\w.-]+)*)/?"?`;
const DIRNAME_RE = new RegExp(String.raw`\$\(dirname (?:-- )?${PLACE}\)`, "gu");
const CHANGE_DIRECTORY_RE = new RegExp(String.raw`\$\(cd (?:-- )?${PLACE} && pwd(?: -P)?\)`, "gu");
const DEFAULT_VALUE_RE = new RegExp(String.raw`\$\{\w+:-${PLACE}\}`, "gu");
const ASSIGNMENT_RE = new RegExp(String.raw`(?<![\w$-])(\w+)=${PLACE}(?=[\s;)]|$)`, "gmu");
const MOVED_FILE_RE = /\$\((?:readlink|realpath)\b[^)\n]*@\{\d+\}/u;
const REFERENCE_RE = /@\{(\d+)\}((?:"?(?:\$\{\w+\}|[^\s"'`;|&()<>{}\]])+)*)/gu;

/**
 * Follows the variables that a shell script sets from its own location. Each `@{n}` in the
 * rewritten text stands for the repository paths that the expression there can have.
 */
export function findRepositoryPaths(fromRel, text, variables = {}) {
  const places = [];
  const mark = (values) => {
    const key = values.join("\0");
    const known = places.findIndex((place) => place.join("\0") === key);
    return `@{${known === -1 ? places.push(values) - 1 : known}}`;
  };
  const follow = (index, suffix, change = (value) => value) => [
    ...new Set(places[Number(index)].map((value) => change(path.posix.join(value, suffix)))),
  ];
  const known = new Map(Object.entries(variables).map(([name, value]) => [name, [value]]));
  const source = text
    .replaceAll(COMMENT_LINE_RE, "")
    .replaceAll(ACTION_PATH_EXPRESSION_RE, "$GITHUB_ACTION_PATH")
    .replaceAll(OWN_DIRECTORY_RE, () => mark([path.posix.dirname(fromRel)]))
    .replaceAll(OWN_FILE_RE, () => mark([fromRel]));

  const rewrite = () => {
    let before;
    let after = source.replaceAll(VARIABLE_RE, (whole, braced, bare) => {
      const values = known.get(braced ?? bare);
      return values === undefined ? whole : mark(values);
    });
    do {
      before = after;
      after = before
        .replaceAll(DIRNAME_RE, (_, index, suffix) =>
          mark(follow(index, suffix, path.posix.dirname)),
        )
        .replaceAll(CHANGE_DIRECTORY_RE, (_, index, suffix) => mark(follow(index, suffix)))
        .replaceAll(DEFAULT_VALUE_RE, (_, index, suffix) => mark(follow(index, suffix)));
    } while (after !== before);
    return after;
  };

  let rewritten = rewrite();
  for (let grew = true; grew; ) {
    grew = false;
    for (const [, name, index, suffix] of rewritten.matchAll(ASSIGNMENT_RE)) {
      const values = known.get(name) ?? [];
      const added = follow(index, suffix).filter((value) => !values.includes(value));
      if (added.length === 0) continue;
      known.set(name, [...values, ...added]);
      grew = true;
    }
    if (grew) rewritten = rewrite();
  }

  const references = [...rewritten.matchAll(REFERENCE_RE)]
    .map(([, index, suffix]) => ({
      suffix: suffix.replaceAll('"', ""),
      directories: places[Number(index)],
    }))
    .filter(({ suffix }) => suffix.startsWith("/"));
  return {
    references,
    movedFile: MOVED_FILE_RE.exec(rewritten)?.[0],
    otherText: rewritten.replaceAll(REFERENCE_RE, " "),
  };
}
