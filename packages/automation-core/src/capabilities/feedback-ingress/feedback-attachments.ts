import {
  FEEDBACK_ALLOWED_MIME_TYPES,
  FEEDBACK_LIMITS,
  type FeedbackAttachmentInput,
  type FeedbackAttachmentMimeType,
  type ValidatedFeedbackAttachment,
} from "./feedback-contract.ts";

const MIME_SET: ReadonlySet<string> = new Set(FEEDBACK_ALLOWED_MIME_TYPES);
const SAFE_FILENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;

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

export function matchesImageMagicBytes(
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

function validateSingleAttachment(
  item: FeedbackAttachmentInput | undefined,
  index: number,
  maxBytes: number,
): { readonly attachment: ValidatedFeedbackAttachment | null; readonly error: string | null } {
  if (
    !item ||
    typeof item.mimeType !== "string" ||
    typeof item.filename !== "string" ||
    typeof item.bytesBase64 !== "string"
  ) {
    return { attachment: null, error: `attachments[${index}] fields must be strings` };
  }
  const mime = item.mimeType.trim().toLowerCase();
  const filename = item.filename.trim();
  if (!MIME_SET.has(mime)) {
    return { attachment: null, error: `attachments[${index}] unsupported mimeType "${mime}"` };
  }
  if (!SAFE_FILENAME_RE.test(filename) || filename.includes("..")) {
    return { attachment: null, error: `attachments[${index}] invalid filename "${filename}"` };
  }
  const decoded = decodeBase64Strict(item.bytesBase64);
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

export function validateFeedbackAttachments(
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
