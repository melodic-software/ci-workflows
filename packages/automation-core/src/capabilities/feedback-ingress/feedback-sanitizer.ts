import {
  neutralizeHtmlComments,
  neutralizeMentions,
  sanitizeInlineText,
  sanitizeMultilineText,
  stripBiDiControlChars,
} from "#shared/presentation/index.ts";

import { validateFeedbackAttachments } from "./feedback-attachments.ts";
import {
  FEEDBACK_CATEGORIES,
  FEEDBACK_DECISIONS,
  FEEDBACK_LIMITS,
  type FeedbackCategory,
  type FeedbackDecision,
  type FeedbackPin,
  type FeedbackPinInput,
  type FeedbackSubmissionRaw,
  type SanitizedFeedbackDraft,
} from "./feedback-contract.ts";

const CATEGORY_SET: ReadonlySet<string> = new Set(FEEDBACK_CATEGORIES);
const DECISION_SET: ReadonlySet<string> = new Set(FEEDBACK_DECISIONS);

const MARKDOWN_LINK_RE =
  /!?\[([^\]\r\n]{0,120})\]\(\s*(?:https?|javascript|data|file):[^)\s]*\s*\)/giu;
const RAW_URL_RE = /\b(?:https?|ftp|file):\/\/[^\s<>)"']+/giu;
const DANGEROUS_SCHEME_RE =
  /\b(?:javascript|vbscript):[^\s<>)"']+|data:[a-z]+\/[a-z0-9.+-]+[;,][^\s<>)"']*/giu;
const EXTRA_SECRET_PATTERNS: readonly RegExp[] = Object.freeze([
  /\bgh[pousr]_[A-Za-z0-9]{20,255}\b/gu,
  /\bgithub_pat_[A-Za-z0-9_]{20,255}\b/gu,
  /\bAKIA[0-9A-Z]{16}\b/gu,
  /\bsk-[A-Za-z0-9_-]{20,200}\b/gu,
  /\bAIza[0-9A-Za-z_-]{35}\b/gu,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}\b/giu,
]);
const PEM_BEGIN_MARKER = "-----BEGIN ";
const PEM_KEY_MARKER = "PRIVATE KEY-----";
const PEM_END_MARKER = "-----END ";
const MAX_PEM_BLOCK_SCAN = 16_384;
const SAFE_PATH_RE = /^\/(?:[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=-]|%[0-9A-Fa-f]{2}){0,239}$/u;
const VIEWPORT_RE = /^[1-9][0-9]{1,4}x[1-9][0-9]{1,4}$/u;

export interface FeedbackSanitizeOptions {
  readonly maxAttachmentBytes?: number | undefined;
}

export interface FeedbackSanitizeResult {
  readonly ok: boolean;
  readonly draft: SanitizedFeedbackDraft | null;
  readonly errors: readonly string[];
}

function stripAsciiControlChars(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    const isDisallowed =
      code <= 0x08 ||
      code === 0x0b ||
      code === 0x0c ||
      (code >= 0x0e && code <= 0x1f) ||
      code === 0x7f;
    if (!isDisallowed) {
      out += text.charAt(i);
    }
  }
  return out;
}

function skipUnclosedPemBody(text: string, start: number): number {
  const limit = Math.min(text.length, start + MAX_PEM_BLOCK_SCAN);
  let pos = start;
  while (pos < limit) {
    const nl = text.indexOf("\n", pos);
    const lineEnd = nl < 0 || nl > limit ? limit : nl;
    const line = text.slice(pos, lineEnd).trim();
    if (line === "") {
      pos = lineEnd < limit ? lineEnd + 1 : limit;
      continue;
    }
    if (/^[A-Za-z0-9+/=]{16,}$/u.test(line)) {
      pos = lineEnd < limit ? lineEnd + 1 : limit;
      continue;
    }
    break;
  }
  return pos;
}

function redactPemBlocksLinear(text: string): {
  readonly text: string;
  readonly redactions: number;
} {
  let out = "";
  let pos = 0;
  let redactions = 0;
  while (pos < text.length) {
    const start = text.indexOf(PEM_BEGIN_MARKER, pos);
    if (start < 0) {
      out += text.slice(pos);
      break;
    }
    const headerEnd = text.indexOf(PEM_KEY_MARKER, start + PEM_BEGIN_MARKER.length);
    if (headerEnd < 0 || headerEnd - start > 64) {
      out += text.slice(pos, start + PEM_BEGIN_MARKER.length);
      pos = start + PEM_BEGIN_MARKER.length;
      continue;
    }
    out += text.slice(pos, start);
    const afterHeader = headerEnd + PEM_KEY_MARKER.length;
    const endStart = text.indexOf(PEM_END_MARKER, afterHeader);
    const endKey =
      endStart >= 0 && endStart - afterHeader <= MAX_PEM_BLOCK_SCAN
        ? text.indexOf(PEM_KEY_MARKER, endStart + PEM_END_MARKER.length)
        : -1;
    out += "[REDACTED]";
    redactions += 1;
    pos =
      endKey >= 0 && endKey - endStart <= 64
        ? endKey + PEM_KEY_MARKER.length
        : skipUnclosedPemBody(text, afterHeader);
  }
  return { text: out, redactions };
}

function stripControlsAndLinks(
  raw: string,
  maxScanChars: number,
): { readonly text: string; readonly redactions: number } {
  let redactions = 0;
  const bounded = raw.length > maxScanChars ? raw.slice(0, maxScanChars) : raw;
  const pemStripped = redactPemBlocksLinear(stripAsciiControlChars(stripBiDiControlChars(bounded)));
  let cleaned = pemStripped.text;
  redactions += pemStripped.redactions;
  cleaned = cleaned.replaceAll(MARKDOWN_LINK_RE, (_m, label: string) => {
    redactions += 1;
    const safeLabel = label.trim();
    return safeLabel ? `${safeLabel} [link removed]` : "[link removed]";
  });
  cleaned = cleaned.replaceAll(RAW_URL_RE, () => {
    redactions += 1;
    return "[link removed]";
  });
  cleaned = cleaned.replaceAll(DANGEROUS_SCHEME_RE, () => {
    redactions += 1;
    return "[link removed]";
  });
  for (const pattern of EXTRA_SECRET_PATTERNS) {
    cleaned = cleaned.replaceAll(pattern, () => {
      redactions += 1;
      return "[REDACTED]";
    });
  }
  return { text: cleaned, redactions };
}

function countRedactedTokens(text: string): number {
  let count = 0;
  let pos = 0;
  const marker = "[REDACTED]";
  while (pos < text.length) {
    const idx = text.indexOf(marker, pos);
    if (idx < 0) break;
    count += 1;
    pos = idx + marker.length;
  }
  return count;
}

export function sanitizeUntrustedFeedbackText(
  raw: string,
  maxChars: number,
  multiline: boolean,
): { readonly text: string; readonly redactions: number } {
  const maxScanChars = Math.max(maxChars * 4, 16_384);
  const { text: stripped, redactions } = stripControlsAndLinks(String(raw ?? ""), maxScanChars);
  const beforeSharedCount = countRedactedTokens(stripped);
  const fullFormatted = multiline ? sanitizeMultilineText(stripped) : sanitizeInlineText(stripped);
  const sharedRedactions = Math.max(0, countRedactedTokens(fullFormatted) - beforeSharedCount);
  const bounded = multiline
    ? sanitizeMultilineText(stripped, maxChars)
    : fullFormatted.slice(0, maxChars);
  const safe = neutralizeMentions(neutralizeHtmlComments(bounded)).trim();
  return { text: safe, redactions: redactions + sharedRedactions };
}

function isValidUnitCoord(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
}

function readOptionalString(
  value: unknown,
  field: string,
  errors: string[],
  fallback = "",
): string {
  if (value === undefined) return fallback;
  if (typeof value !== "string") {
    errors.push(`${field} must be a string`);
    return "";
  }
  return value;
}

function validatePins(rawPins: readonly FeedbackPinInput[] | undefined): {
  readonly pins: readonly FeedbackPin[];
  readonly redactions: number;
  readonly errors: readonly string[];
} {
  if (rawPins === undefined) return { pins: [], redactions: 0, errors: [] };
  if (!Array.isArray(rawPins)) {
    return { pins: [], redactions: 0, errors: ["pins must be an array"] };
  }
  if (rawPins.length > FEEDBACK_LIMITS.maxPins) {
    return {
      pins: [],
      redactions: 0,
      errors: [`pins exceeds maximum of ${FEEDBACK_LIMITS.maxPins}`],
    };
  }
  const pins: FeedbackPin[] = [];
  const errors: string[] = [];
  let redactions = 0;
  for (let i = 0; i < rawPins.length; i += 1) {
    const pin = rawPins[i];
    if (!pin || !isValidUnitCoord(pin.x) || !isValidUnitCoord(pin.y)) {
      errors.push(`pins[${i}] must have finite normalized coordinates within [0, 1]`);
      continue;
    }
    if (pin.note !== undefined && typeof pin.note !== "string") {
      errors.push(`pins[${i}].note must be a string`);
      continue;
    }
    const sanitizedNote = sanitizeUntrustedFeedbackText(
      pin.note ?? "",
      FEEDBACK_LIMITS.maxPinNoteChars,
      false,
    );
    redactions += sanitizedNote.redactions;
    pins.push({
      x: Math.round(pin.x * 10_000) / 10_000,
      y: Math.round(pin.y * 10_000) / 10_000,
      note: sanitizedNote.text,
    });
  }
  return { pins, redactions, errors };
}

function parseOptionalTargetNumber(raw: unknown): {
  readonly ok: boolean;
  readonly value: number | null;
} {
  if (raw === undefined || raw === "") return { ok: true, value: null };
  if (typeof raw !== "string" && typeof raw !== "number") return { ok: false, value: null };
  const text = String(raw).trim();
  if (text === "") return { ok: true, value: null };
  if (!/^[1-9][0-9]{0,9}$/u.test(text)) return { ok: false, value: null };
  const parsed = Number.parseInt(text, 10);
  return Number.isSafeInteger(parsed) && parsed > 0
    ? { ok: true, value: parsed }
    : { ok: false, value: null };
}

function trimPercentEncodedSafe(raw: string, maxChars: number): string {
  const sliced = raw.slice(0, maxChars);
  return sliced.replace(/%[0-9A-Fa-f]?$/u, "");
}

function validateSenderId(raw: unknown): readonly string[] {
  const isValid = raw === undefined || (typeof raw === "string" && raw !== "");
  return isValid ? [] : ["id must be a non-empty string"];
}

function validateScalarFields(raw: FeedbackSubmissionRaw) {
  const errors: string[] = [];
  const categoryRaw = readOptionalString(raw.category, "category", errors, "other")
    .trim()
    .toLowerCase();
  if (
    (raw.category === undefined || typeof raw.category === "string") &&
    !CATEGORY_SET.has(categoryRaw)
  ) {
    errors.push(`category "${categoryRaw}" must be one of: ${FEEDBACK_CATEGORIES.join(", ")}`);
  }
  const decisionRaw = readOptionalString(raw.decision, "decision", errors).trim().toLowerCase();
  if (decisionRaw !== "" && !DECISION_SET.has(decisionRaw)) {
    errors.push(`decision "${decisionRaw}" must be one of: ${FEEDBACK_DECISIONS.join(", ")}`);
  }
  const rawMessage = readOptionalString(raw.message, "message", errors);
  const messageResult = sanitizeUntrustedFeedbackText(
    rawMessage,
    FEEDBACK_LIMITS.maxMessageChars,
    true,
  );
  if (typeof raw.message === "string" && messageResult.text === "") {
    errors.push("message must be non-empty after sanitization");
  } else if (raw.message === undefined) {
    errors.push("message must be non-empty after sanitization");
  }
  const rawPagePath = readOptionalString(raw.pagePath, "pagePath", errors, "/");
  const pagePath = trimPercentEncodedSafe(
    stripBiDiControlChars(rawPagePath).trim() || "/",
    FEEDBACK_LIMITS.maxPagePathChars,
  );
  if (!SAFE_PATH_RE.test(pagePath) || pagePath.split(/[/?#]/u).includes("..")) {
    errors.push(`pagePath "${pagePath}" must be a relative path starting with /`);
  }
  const rawViewport = readOptionalString(raw.viewport, "viewport", errors);
  const viewport = stripBiDiControlChars(rawViewport).trim();
  if (viewport !== "" && !VIEWPORT_RE.test(viewport)) {
    errors.push(`viewport "${viewport}" must match WxH (e.g. 1280x720)`);
  }
  const targetCheck = parseOptionalTargetNumber(raw.targetNumber);
  if (!targetCheck.ok) {
    errors.push("targetNumber must be a positive integer");
  }
  return { categoryRaw, decisionRaw, messageResult, pagePath, viewport, targetCheck, errors };
}

export function sanitizeFeedbackSubmission(
  raw: FeedbackSubmissionRaw,
  options: FeedbackSanitizeOptions = {},
): FeedbackSanitizeResult {
  const scalars = validateScalarFields(raw);
  const maxAttachmentBytes = Math.min(
    options.maxAttachmentBytes ?? FEEDBACK_LIMITS.defaultMaxAttachmentBytes,
    FEEDBACK_LIMITS.hardMaxAttachmentBytes,
  );
  const pinsCheck = validatePins(raw.pins);
  const attachmentsCheck = validateFeedbackAttachments(raw.attachments, maxAttachmentBytes);
  const errors = [
    ...validateSenderId(raw.id),
    ...scalars.errors,
    ...pinsCheck.errors,
    ...attachmentsCheck.errors,
  ];

  if (errors.length > 0) {
    return { ok: false, draft: null, errors };
  }

  return {
    ok: true,
    draft: {
      senderId: raw.id ?? null,
      category: scalars.categoryRaw as FeedbackCategory,
      decision: scalars.decisionRaw === "" ? null : (scalars.decisionRaw as FeedbackDecision),
      message: scalars.messageResult.text,
      pagePath: scalars.pagePath,
      viewport: scalars.viewport,
      targetNumber: scalars.targetCheck.value,
      pins: pinsCheck.pins,
      attachments: attachmentsCheck.attachments,
      redactionCount: scalars.messageResult.redactions + pinsCheck.redactions,
    },
    errors: [],
  };
}
