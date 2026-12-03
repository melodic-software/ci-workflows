/**
 * Pure Policy Pass: 3-way `bugbot-triage` classifier (`auto-resolve` | `fix-required` |
 * `escalate-human`) with a hard soundness invariant that NEVER auto-dismisses threads
 * touching `security`, `privacy`, `auth`, `migration`, or `concurrency`.
 * Zero I/O, zero external imports.
 */

import { SoundnessViolationError } from "./soundness-guards.mjs";

/** @typedef {import("../../shared/policy-types.js").BotReviewThreadInput} BotReviewThreadInput */
/** @typedef {import("../../shared/policy-types.js").BotThreadTriageDecision} BotThreadTriageDecision */
/** @typedef {import("../../shared/policy-types.js").BotTriageSummary} BotTriageSummary */
/** @typedef {import("../../shared/policy-types.js").ProtectedTriageDomain} ProtectedTriageDomain */

/** @type {readonly ProtectedTriageDomain[]} */
export const PROTECTED_TRIAGE_DOMAINS = Object.freeze([
  "security",
  "privacy",
  "auth",
  "migration",
  "concurrency",
]);

/** @type {Readonly<Record<ProtectedTriageDomain, RegExp>>} */
const DOMAIN_PATTERNS = Object.freeze({
  security:
    /\b(?:secure|security|securities|securing|vuln|xss\b|sqli\b|ssrf\b|csrf\b|inject|rce\b|traverse|traversal|traversing|sandbox|secret|credential|cwe[\s-]*\d+|untrusted|sanitize|sanitizer|sanitizing|sanitization|unsanitized|escape|escaping|privilege|privileging)/iu,
  privacy:
    /\b(?:privacy|private|pii\b|gdpr\b|ccpa\b|personal data|redact|telemetry leak|data retention|anonymize|anonymizer|anonymizing|anonymization)/iu,
  auth: /\b(?:auth(?!or(?:s|ed|ing)?\b)|authn\b|authz\b|authenticate|authenticating|authentication|authenticator|authorize|authorizing|authorization|authorizer|oauth|oidc\b|jwt\b|rbac\b|acl\b|permission|token|session|impersonate|impersonating|impersonation)/iu,
  migration:
    /\b(?:migrate|migrating|migration|migrator|schema change|backfill|rollback|data loss|destructive alter|downtime|ddl\b)/iu,
  concurrency:
    /\b(?:concurrent|concurrency|race condition|deadlock|toctou\b|atomic|mutex|lock|reentrant|reentrancy|reentrance|idempotent|idempotency|idempotence)/iu,
});

const LOW_SIGNAL_SEVERITIES = new Set(["info", "nit", "style"]);
const LOW_SIGNAL_PREFIX_PATTERN =
  /^\s*(?:nit(?:pick)?|style(?:\s+only)?|formatting|typo)\s*:/iu;

/**
 * Split camelCase, PascalCase, snake_case, and path separators so identifier
 * names such as `SessionStore.ts`, `session_id`, and `MutexGuard` tokenize cleanly.
 * @param {string} text
 * @returns {string}
 */
function normalizeHaystack(text) {
  return text.replace(/([a-z0-9])([A-Z])/gu, "$1 $2").replace(/[/_.-]+/gu, " ");
}

/**
 * Detect protected domains referenced by a thread's category, file path, or body.
 * @param {Pick<BotReviewThreadInput, "body" | "path" | "category">} thread
 * @returns {readonly ProtectedTriageDomain[]}
 */
export function detectProtectedDomains(thread) {
  const haystack = normalizeHaystack(
    [thread.category ?? "", thread.path ?? "", thread.body ?? ""].join(" "),
  );
  /** @type {ProtectedTriageDomain[]} */
  const matched = [];
  for (const domain of PROTECTED_TRIAGE_DOMAINS) {
    if (DOMAIN_PATTERNS[domain].test(haystack)) {
      matched.push(domain);
    }
  }
  return Object.freeze(matched);
}

/**
 * Self-checking soundness guard: guarantees no decision ever auto-resolves a
 * protected-domain thread (`security`, `privacy`, `auth`, `migration`, `concurrency`).
 * @param {BotThreadTriageDecision} decision
 * @returns {BotThreadTriageDecision}
 */
export function assertSoundBotTriage(decision) {
  if (
    decision.disposition === "auto-resolve" &&
    decision.protectedDomains.length > 0
  ) {
    throw new SoundnessViolationError(
      "bugbot-protected-domain",
      `thread "${decision.threadId}" cannot auto-resolve while touching protected domain(s): ${decision.protectedDomains.join(", ")}`,
    );
  }
  return decision;
}

/**
 * Classify a single review thread into the 3-way rubric:
 * - `auto-resolve`: bot-authored, non-protected domain, outdated or low-signal nit/style
 * - `fix-required`: actionable defect or active protected-domain finding
 * - `escalate-human`: human thread, ambiguous/outdated protected-domain thread, or critical policy issue
 * @param {BotReviewThreadInput} thread
 * @returns {BotThreadTriageDecision}
 */
export function classifyBotThread(thread) {
  const isBotAuthor =
    thread.isBot === true ||
    thread.authorType === "Bot" ||
    thread.authorLogin.endsWith("[bot]");
  const protectedDomains = detectProtectedDomains(thread);

  if (!isBotAuthor) {
    return assertSoundBotTriage(
      Object.freeze({
        threadId: thread.id,
        disposition: "escalate-human",
        reason: "human-authored review thread is never auto-resolved",
        protectedDomains,
        autoResolveBlockedByInvariant: false,
      }),
    );
  }

  const isExplicitLowSignal =
    thread.severity !== undefined
      ? LOW_SIGNAL_SEVERITIES.has(thread.severity)
      : LOW_SIGNAL_PREFIX_PATTERN.test(thread.body);
  const wouldOtherwiseAutoResolve =
    isExplicitLowSignal &&
    (thread.isOutdated ||
      (thread.severity !== undefined &&
        LOW_SIGNAL_SEVERITIES.has(thread.severity)));

  if (protectedDomains.length > 0) {
    const disposition = thread.isOutdated ? "escalate-human" : "fix-required";
    return assertSoundBotTriage(
      Object.freeze({
        threadId: thread.id,
        disposition,
        reason: `protected domain(s) [${protectedDomains.join(", ")}] cannot be auto-dismissed`,
        protectedDomains,
        autoResolveBlockedByInvariant: wouldOtherwiseAutoResolve,
      }),
    );
  }

  if (thread.severity === "critical" || thread.severity === "high") {
    return assertSoundBotTriage(
      Object.freeze({
        threadId: thread.id,
        disposition: "escalate-human",
        reason: `severity '${thread.severity}' requires explicit human or verified review`,
        protectedDomains,
        autoResolveBlockedByInvariant: false,
      }),
    );
  }

  if (wouldOtherwiseAutoResolve) {
    return assertSoundBotTriage(
      Object.freeze({
        threadId: thread.id,
        disposition: "auto-resolve",
        reason: thread.isOutdated
          ? "outdated low-signal non-protected bot thread"
          : "low-signal style/nit non-protected bot thread",
        protectedDomains,
        autoResolveBlockedByInvariant: false,
      }),
    );
  }

  if (thread.isOutdated) {
    return assertSoundBotTriage(
      Object.freeze({
        threadId: thread.id,
        disposition: "escalate-human",
        reason:
          "outdated non-nit bot finding requires confirmation before resolving",
        protectedDomains,
        autoResolveBlockedByInvariant: false,
      }),
    );
  }

  return assertSoundBotTriage(
    Object.freeze({
      threadId: thread.id,
      disposition: "fix-required",
      reason: "actionable bot review finding requires code fix or reply",
      protectedDomains,
      autoResolveBlockedByInvariant: false,
    }),
  );
}

/**
 * Triage a batch of unresolved review threads and return frozen grouped IDs.
 * Already-resolved threads are ignored.
 * @param {readonly BotReviewThreadInput[]} threads
 * @returns {BotTriageSummary}
 */
export function triageBotThreads(threads) {
  const unresolved = threads.filter((thread) => !thread.resolved);
  const decisions = unresolved.map(classifyBotThread);
  /** @type {string[]} */
  const autoResolveIds = [];
  /** @type {string[]} */
  const fixRequiredIds = [];
  /** @type {string[]} */
  const escalateHumanIds = [];
  let invariantProtectedCount = 0;

  for (const decision of decisions) {
    if (decision.autoResolveBlockedByInvariant) {
      invariantProtectedCount += 1;
    }
    if (decision.disposition === "auto-resolve") {
      autoResolveIds.push(decision.threadId);
    } else if (decision.disposition === "fix-required") {
      fixRequiredIds.push(decision.threadId);
    } else {
      escalateHumanIds.push(decision.threadId);
    }
  }

  return Object.freeze({
    decisions: Object.freeze(decisions),
    autoResolveIds: Object.freeze(autoResolveIds),
    fixRequiredIds: Object.freeze(fixRequiredIds),
    escalateHumanIds: Object.freeze(escalateHumanIds),
    invariantProtectedCount,
  });
}
