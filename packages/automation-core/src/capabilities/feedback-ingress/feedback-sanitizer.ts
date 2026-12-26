import {
  neutralizeHtmlComments,
  neutralizeMentions,
  sanitizeInlineText,
  sanitizeMultilineText,
  stripBiDiControlChars,
} from "#shared/presentation/index.ts";

import {
  FEEDBACK_ALLOWED_MIME_TYPES,
  FEEDBACK_CATEGORIES,
  FEEDBACK_DECISIONS,
  FEEDBACK_LIMITS,
  type FeedbackAttachmentInput,
  type FeedbackAttachmentMimeType,
  type FeedbackCategory,
  type FeedbackDecision,
  type FeedbackPin,
  type FeedbackPinInput,
  type FeedbackSubmissionRaw,
  type SanitizedFeedbackDraft,
  type ValidatedFeedbackAttachment,
} from "./feedback-contract.ts";

const CATEGORY_SET: ReadonlySet<string> = new Set(FEEDBACK_CATEGORIES);
const DECISION_SET: ReadonlySet<string> = new Set(FEEDBACK_DECISIONS);
const MIME_SET: ReadonlySet<string> = new Set(FEEDBACK_ALLOWED_MIME_TYPES);

const MARKDOWN_LINK_RE =
  /!?\[([^\]\r\n]{0,120})\]\(\s*(?:https?|javascript|data|file):[^)\s]*\s*\)/giu;
const RAW_URL_RE = /\b(?:https?|ftp|file):\/\/[^\s<>)"']+/giu;
const DANGEROUS_SCHEME_RE = /\b(?:javascript|vbscript|data):[^\s<>)"']*/giu;
const EXTRA_SECRET_PATTERNS: readonly RegExp[] = Object.freeze([
  /\bgh[pousr]_[A-Za-z0-9]{20,255}\b/gu,
  /\bgithub_pat_[A-Za-z0-9_]{20,255}\b/gu,
  /\bAKIA[0-9A-Z]{16}\b/gu,
  /\bsk-[A-Za-z0-9_-]{20,200}\b/gu,
  /\bAIza[0-9A-Za-z_-]{35}\b/gu,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gu,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}\b/giu,
]);
const SAFE_PATH_RE = /^\/[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=-]{0,239}$/u;
const VIEWPORT_RE = /^[1-9][0-9]{1,4}x[1-9][0-9]{1,4}$/u;
const SAFE_FILENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;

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

function stripControlsAndLinks(raw: string): {
  readonly text: string;
  readonly redactions: number;
} {
  let redactions = 0;
  let cleaned = stripAsciiControlChars(stripBiDiControlChars(raw));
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

export function sanitizeUntrustedFeedbackText(
  raw: string,
  maxChars: number,
  multiline: boolean,
): { readonly text: string; readonly redactions: number } {
  const { text: stripped, redactions } = stripControlsAndLinks(String(raw ?? ""));
  const formatted = multiline
    ? sanitizeMultilineText(stripped, maxChars)
    : sanitizeInlineText(stripped).slice(0, maxChars);
  const safe = neutralizeMentions(neutralizeHtmlComments(formatted)).trim();
  const tokenRedacted = safe !== formatted.trim() && safe.includes("[REDACTED]") ? 1 : 0;
  return { text: safe, redactions: redactions + tokenRedacted };
}

function decodeBase64Strict(raw: string): Uint8Array | null {
  const cleaned = raw.replaceAll(/\s+/gu, "");
  if (cleaned === "" || cleaned.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/u.test(cleaned)) {
    return null;
  }
  try {
    const binary = globalThis.atob(cleaned);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

function matchesImageMagicBytes(
  mimeType: FeedbackAttachmentMimeType,
  bytes: Uint8Array,
): "png" | "jpg" | "webp" | null {
  if (mimeType === "image/png") {
    const isPng =
      bytes.length >= 8 &&
      bytes[0] === 0x89 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x4e &&
      bytes[3] === 0x47 &&
      bytes[4] === 0x0d &&
      bytes[5] === 0x0a &&
      bytes[6] === 0x1a &&
      bytes[7] === 0x0a;
    return isPng ? "png" : null;
  }
  if (mimeType === "image/jpeg") {
    const isJpg = bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
    return isJpg ? "jpg" : null;
  }
  const isWebp =
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50;
  return isWebp ? "webp" : null;
}

function isValidUnitCoord(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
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

function validateSingleAttachment(
  item: FeedbackAttachmentInput | undefined,
  index: number,
  maxBytes: number,
): { readonly attachment: ValidatedFeedbackAttachment | null; readonly error: string | null } {
  const mime = String(item?.mimeType ?? "")
    .trim()
    .toLowerCase();
  const filename = String(item?.filename ?? "").trim();
  if (!MIME_SET.has(mime)) {
    return { attachment: null, error: `attachments[${index}] unsupported mimeType "${mime}"` };
  }
  if (!SAFE_FILENAME_RE.test(filename) || filename.includes("..")) {
    return { attachment: null, error: `attachments[${index}] invalid filename "${filename}"` };
  }
  const decoded = decodeBase64Strict(String(item?.bytesBase64 ?? ""));
  if (!decoded || decoded.byteLength === 0) {
    return { attachment: null, error: `attachments[${index}] invalid or empty base64 payload` };
  }
  if (decoded.byteLength > maxBytes) {
    return {
      attachment: null,
      error: `attachments[${index}] exceeds maximum size of ${maxBytes} bytes`,
    };
  }
  const typedMime = mime as FeedbackAttachmentMimeType;
  const ext = matchesImageMagicBytes(typedMime, decoded);
  if (!ext) {
    return {
      attachment: null,
      error: `attachments[${index}] content does not match declared mimeType "${typedMime}"`,
    };
  }
  return {
    attachment: {
      filename,
      mimeType: typedMime,
      bytes: decoded,
      sizeBytes: decoded.byteLength,
      extension: ext,
    },
    error: null,
  };
}

function validateAttachments(
  rawAttachments: readonly FeedbackAttachmentInput[] | undefined,
  maxBytes: number,
): {
  readonly attachments: readonly ValidatedFeedbackAttachment[];
  readonly errors: readonly string[];
} {
  if (rawAttachments === undefined) return { attachments: [], errors: [] };
  if (!Array.isArray(rawAttachments)) {
    return { attachments: [], errors: ["attachments must be an array"] };
  }
  if (rawAttachments.length > FEEDBACK_LIMITS.maxAttachmentsPerSubmission) {
    return {
      attachments: [],
      errors: [`attachments exceeds maximum of ${FEEDBACK_LIMITS.maxAttachmentsPerSubmission}`],
    };
  }
  const out: ValidatedFeedbackAttachment[] = [];
  const errors: string[] = [];
  for (let i = 0; i < rawAttachments.length; i += 1) {
    const check = validateSingleAttachment(rawAttachments[i], i, maxBytes);
    if (check.error !== null) {
      errors.push(check.error);
    } else if (check.attachment) {
      out.push(check.attachment);
    }
  }
  return { attachments: out, errors };
}

function parseOptionalTargetNumber(raw: string | number | undefined): {
  readonly ok: boolean;
  readonly value: number | null;
} {
  if (raw === undefined || raw === "") return { ok: true, value: null };
  const text = String(raw).trim();
  if (text === "") return { ok: true, value: null };
  if (!/^[1-9][0-9]{0,9}$/u.test(text)) return { ok: false, value: null };
  const parsed = Number.parseInt(text, 10);
  return Number.isSafeInteger(parsed) && parsed > 0
    ? { ok: true, value: parsed }
    : { ok: false, value: null };
}

function validateScalarFields(raw: FeedbackSubmissionRaw) {
  const errors: string[] = [];
  const categoryRaw = String(raw.category ?? "other")
    .trim()
    .toLowerCase();
  if (!CATEGORY_SET.has(categoryRaw)) {
    errors.push(`category "${categoryRaw}" must be one of: ${FEEDBACK_CATEGORIES.join(", ")}`);
  }
  const decisionRaw = String(raw.decision ?? "")
    .trim()
    .toLowerCase();
  if (decisionRaw !== "" && !DECISION_SET.has(decisionRaw)) {
    errors.push(`decision "${decisionRaw}" must be one of: ${FEEDBACK_DECISIONS.join(", ")}`);
  }
  const messageResult = sanitizeUntrustedFeedbackText(
    raw.message ?? "",
    FEEDBACK_LIMITS.maxMessageChars,
    true,
  );
  if (messageResult.text === "") {
    errors.push("message must be non-empty after sanitization");
  }
  const pagePath = (stripBiDiControlChars(String(raw.pagePath ?? "/")).trim() || "/").slice(
    0,
    FEEDBACK_LIMITS.maxPagePathChars,
  );
  if (!SAFE_PATH_RE.test(pagePath) || pagePath.includes("..")) {
    errors.push(`pagePath "${pagePath}" must be a relative path starting with /`);
  }
  const viewport = stripBiDiControlChars(String(raw.viewport ?? "")).trim();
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
  const attachmentsCheck = validateAttachments(raw.attachments, maxAttachmentBytes);
  const errors = [...scalars.errors, ...pinsCheck.errors, ...attachmentsCheck.errors];

  if (errors.length > 0) {
    return { ok: false, draft: null, errors };
  }

  return {
    ok: true,
    draft: {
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
