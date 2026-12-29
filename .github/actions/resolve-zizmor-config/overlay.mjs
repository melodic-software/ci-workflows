const ALLOWED_OVERLAY_RULES = new Set(["dangerous-triggers", "github-app"]);
const WORKFLOW_LOCATION = /^[\w.-]+\.ya?ml(?::\d+){0,2}$/u;
const LINE_ENTRY = /^[\w.-]+\.ya?ml:\d+$/u;
export const STEP_ENTRY =
  /^(?<workflow>[\w.-]+\.ya?ml)#(?:(?<job>[a-z_][\w-]*)\.)?(?<step>[a-z_][\w-]*)$/iu;

export function stripComment(line) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
    } else if (ch === "#" && !inSingle && !inDouble && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i);
    }
  }
  return line;
}

export function unquote(value) {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function readRule(text, { strictRules, failure }) {
  const rule = unquote(text.slice(0, -1));
  if (strictRules && !ALLOWED_OVERLAY_RULES.has(rule)) {
    throw failure(
      `zizmor overlay may only extend ${[...ALLOWED_OVERLAY_RULES].join(", ")}; found disallowed rule "${rule}". Fix: delete that rule from the overlay; the shared rules live in .github/zizmor.yaml of melodic-software/standards. Copying the shared configuration here is not a fix.`,
    );
  }
  return rule;
}

function checkRuleKey(text, rule, failure) {
  const colon = text.indexOf(":");
  const key = unquote(text.slice(0, colon));
  if (key !== "ignore") {
    throw failure(`zizmor overlay rule "${rule}" may only set "ignore" (found: "${key}").`);
  }
  if (text.slice(colon + 1).trim().length > 0) {
    throw failure(`zizmor overlay "${rule}.ignore" must use a block sequence.`);
  }
}

function readEntry(text, rule, failure) {
  const entry = unquote(text.slice(2));
  if (entry.length === 0) {
    throw failure(`overlay.rules.${rule}.ignore entries must be non-empty.`);
  }
  if (entry.includes("*") || entry.includes("..")) {
    throw failure(
      `overlay.rules.${rule}.ignore entry "${entry}" must name an explicit workflow file without wildcards or parent traversal.`,
    );
  }
  if (rule === "github-app" && !LINE_ENTRY.test(entry) && !STEP_ENTRY.test(entry)) {
    throw failure(
      `overlay.rules.github-app.ignore entry ${JSON.stringify(entry)} must be step-pinned or line-pinned. Fix: write <workflow>.yml#<step-id>, <workflow>.yml#<job-id>.<step-id> or <workflow>.yml:<line>. Ignoring the whole workflow is not a fix.`,
    );
  }
  if (rule !== "github-app" && !WORKFLOW_LOCATION.test(entry)) {
    throw failure(
      `overlay.rules.${rule}.ignore entry ${JSON.stringify(entry)} is not a workflow file. Fix: write one "- <workflow>.yml" or "- <workflow>.yml:<line>" per line, with ordinary line breaks and nothing else in the entry. Moving the setting to another rule is not a fix.`,
    );
  }
  return entry;
}

function startRules(text, failure) {
  if (text !== "rules:") {
    throw failure(`zizmor overlay may only declare top-level "rules:" (found: "${text}").`);
  }
  return { inRules: true, rule: null, inIgnoreList: false };
}

function readRuleLine(state, { text, indent }, failure) {
  const { rule, inIgnoreList } = state;
  if (indent === 4 && text.includes(":")) {
    checkRuleKey(text, rule, failure);
    return { ...state, inIgnoreList: true, entry: undefined };
  }
  if (inIgnoreList && indent >= 4 && text.startsWith("- ")) {
    return { ...state, entry: readEntry(text, rule, failure) };
  }
  throw failure(`unsupported syntax under overlay rule "${rule}": "${text}".`);
}

function readLine(state, line, { strictRules, failure }) {
  const { text, indent } = line;
  if (indent === 0) return startRules(text, failure);
  if (!state.inRules) {
    throw failure(`unexpected indented line before "rules:": "${text}".`);
  }
  if (indent === 2 && text.endsWith(":")) {
    const rule = readRule(text, { strictRules, failure });
    return { inRules: true, rule, inIgnoreList: false };
  }
  if (!ALLOWED_OVERLAY_RULES.has(state.rule)) return { ...state, entry: undefined };
  return readRuleLine(state, line, failure);
}

export function listOverlayEntries(
  overlayText,
  { strictRules = true, overlayName = "zizmor overlay" } = {},
) {
  const listed = [];
  let state = { inRules: false, rule: null, inIgnoreList: false };
  for (const [index, rawLine] of overlayText.split(/\r?\n/).entries()) {
    const line = stripComment(rawLine).trimEnd();
    const text = line.trim();
    if (text === "") continue;
    const failure = (message) => new Error(`${overlayName}:${index + 1}: ${message}`);
    const indent = line.length - line.trimStart().length;
    state = readLine(state, { text, indent }, { strictRules, failure });
    if (state.entry !== undefined) {
      listed.push({ rule: state.rule, entry: state.entry, line: index + 1 });
    }
  }
  return listed;
}
