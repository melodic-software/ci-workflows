export const DEFAULT_STANDARDS_REPOSITORY = "melodic-software/standards";
export const DEFAULT_SOURCE_CONTROL_FILE =
  "docs/conventions/source-control.yaml";
export const OPT_OUT_VALUES = Object.freeze(["none", "false"]);

const KEY_PREFIX = "standards_repository:";

export function parseStandardsRepository(yamlText) {
  if (typeof yamlText !== "string" || yamlText.length === 0) {
    return { present: false, value: "" };
  }
  const normalized = yamlText.replace(/^\uFEFF/u, "");
  for (const line of normalized.split(/\r?\n/u)) {
    if (!line.startsWith(KEY_PREFIX)) {
      continue;
    }
    const value = line
      .slice(KEY_PREFIX.length)
      .replace(/^\s*/u, "")
      .replace(/\s#.*$/u, "")
      .replace(/\s*$/u, "")
      .replace(/^"(.*)"$/u, "$1")
      .replace(/^'(.*)'$/u, "$1");
    return { present: true, value };
  }
  return { present: false, value: "" };
}

export function evaluateStandardsOptIn({
  repository = "",
  yamlText = null,
  standardsRepository = DEFAULT_STANDARDS_REPOSITORY,
  optOutValues = OPT_OUT_VALUES,
} = {}) {
  const normalizedStandards = String(standardsRepository || "")
    .trim()
    .toLowerCase();
  const defaultOwner = normalizedStandards.split("/")[0] ?? "";
  const normalizedOptOut = new Set(
    Array.from(optOutValues, (entry) => String(entry).trim().toLowerCase()),
  );
  const { present, value } = parseStandardsRepository(yamlText);
  const normalizedValue = value.toLowerCase();

  if (present && normalizedValue.length > 0) {
    if (normalizedValue === normalizedStandards) {
      return {
        optedIn: true,
        reason: "explicit-opt-in",
        configuredValue: value,
      };
    }
    if (normalizedOptOut.has(normalizedValue)) {
      return {
        optedIn: false,
        reason: "explicit-opt-out",
        configuredValue: value,
      };
    }
    return {
      optedIn: false,
      reason: "other-repository",
      configuredValue: value,
    };
  }

  const normalizedRepo = String(repository || "")
    .trim()
    .toLowerCase();
  const orgPrefix = defaultOwner ? `${defaultOwner}/` : "";
  const isOrgDefault =
    orgPrefix.length > 0 &&
    normalizedRepo.startsWith(orgPrefix) &&
    normalizedRepo.length > orgPrefix.length;

  return {
    optedIn: isOrgDefault,
    reason: isOrgDefault ? "org-default" : "external-default",
    configuredValue: "",
  };
}
