import { normalizeEmDashes, visibleText } from "./sanitizer.ts";

interface SecurityDisclosureRule {
  readonly id: string;
  readonly pattern: RegExp;
}

const DISCLOSURE_FILTERED_STAGE = "architecture-scanning";

const SECURITY_DISCLOSURE_RULES: readonly SecurityDisclosureRule[] = [
  { id: "cve-or-cwe", pattern: /\b(?:cve-\d{4}-\d{4,}|cwe-\d{1,5})\b/iu },
  {
    id: "vulnerability-terminology",
    pattern:
      /\b(?:vulnerability|vulnerabilities|exploit(?:able|ation)?|attack\s+vector|security\s+(?:hole|flaw|bypass|disclosure))\b/iu,
  },
  {
    id: "credential-exposure",
    pattern:
      /\b(?:(?:secret|token|credential|password|api[_-]?key|private[_-]?key)s?\s+(?:leak|leaked|exfiltrat\w*|exposed|unredacted|hardcoded|plaintext)|hardcoded\s+(?:secret|password|token|key|credential))\b/iu,
  },
  {
    id: "injection-or-rce",
    pattern:
      /\b(?:sql\s+injection|command\s+injection|shell\s+injection|code\s+injection|rce|remote\s+code\s+execution|ssrf|csrf|xss|cross-site\s+(?:scripting|request\s+forgery)|prototype\s+pollution|insecure\s+deserialization)\b/iu,
  },
  {
    id: "auth-or-privilege-bypass",
    pattern:
      /\b(?:(?:auth(?:entication|orization)?|rbac|acl|permission|sandbox|trust[- ]boundary)\s+bypass|privilege\s+escalation|arbitrary\s+(?:file\s+)?(?:read|write|overwrite)|toctou|symlink\s+(?:attack|race|escape)|path\s+traversal\s+exploit)\b/iu,
  },
  {
    id: "cloud-metadata-ssrf",
    pattern: /\b169\.254\.169\.254\b|\bmetadata\.google\.internal\b/iu,
  },
];

const FORMAT_CHARS = /[\p{Cf}\p{Variation_Selector}]/gu;
const SPACING = /[\p{Cc}\s]+/gu;

export function matchSecurityDisclosureRule(text: string): string | undefined {
  return SECURITY_DISCLOSURE_RULES.find((rule) => rule.pattern.test(text))?.id;
}

export function filtersSecurityDisclosures(stage: string): boolean {
  return stage === DISCLOSURE_FILTERED_STAGE;
}

export function disclosesSecurityFinding(text: string): boolean {
  const joined = normalizeEmDashes(text.replace(FORMAT_CHARS, "")).replace(SPACING, " ");
  return [joined, visibleText(joined)].some(
    (view) => matchSecurityDisclosureRule(view) !== undefined,
  );
}
