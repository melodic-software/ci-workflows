import path from "node:path";

const BLOCKED_ARCHIVE_EXTENSIONS = new Set([".7z", ".br", ".gz", ".rar", ".tar", ".tgz", ".zip"]);

const BINARY_EXTENSIONS = new Set([
  ".gif",
  ".ico",
  ".jpeg",
  ".jpg",
  ".mp3",
  ".mp4",
  ".ogg",
  ".otf",
  ".pdf",
  ".png",
  ".ttf",
  ".wasm",
  ".wav",
  ".webp",
  ".woff",
  ".woff2",
]);

const CREDENTIAL_PATTERNS = Object.freeze([
  ["private key", /-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----/u],
  ["AWS access key", /\b(?:AKIA|ASIA|ABIA|ACCA)[A-Z0-9]{16}\b/u],
  ["GitHub token", /\b(?:gh[pousr]_[0-9A-Za-z]{36}|github_pat_[0-9A-Za-z_]{82})/u],
  ["Anthropic key", /\bsk-ant-[A-Za-z0-9_-]{20}/u],
  ["OpenAI key", /\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20}/u],
  ["Slack token", /\bxox[abposr]-[0-9A-Za-z-]{10}/u],
  ["Stripe key", /\b[sr]k_(?:test|live|prod)_[0-9A-Za-z]{10}/u],
  [
    "password or secret assignment",
    /\b(?:password|passwd|pwd|secret|client_secret|api_?key|token)["']?\s*[:=]\s*["'][^"'\s$<>{}]{8}(?:[^"'\s$<>{}]{0,504}["']|[^"'\s$<>{}]{505})/iu,
  ],
  ["R2 secret key", /\bsecretAccessKey["']?\s*[:=]\s*["'][0-9a-f]{64}["']/iu],
  ["Azure client secret", /(?<![\w~.-])[\w~.-]{3}\dQ~[\w~.-]{31,34}(?![\w~.-])/u],
  ["Cloudflare API token", /\bcf(?:ut|at|k)_[A-Za-z0-9]{40}/u],
  [
    "Cloudflare API token",
    /\b(?:CLOUDFLARE|CF)_API_(?:TOKEN|KEY)["']?\s*[:=]\s*["']?[A-Za-z0-9_-]{37}/iu,
  ],
  ["upload token", /\bpgup_[A-Za-z0-9_-]{20}/u],
]);

const MACHINE_PATTERNS = Object.freeze([
  ["home path", /\/home\/[\w.-]{1,255}\//u],
  ["macOS home path", /\/Users\/[\w. -]{1,255}\//u],
  ["Windows profile path", /\b[A-Za-z]:\\Users\\/iu],
  ["WSL share path", /\\\\wsl(?:\$|\.localhost)/iu],
  ["WSL mount path", /\/mnt\/[a-z]\/Users\//u],
  ["root home path", /(?<![\w.-])\/root\//u],
  ["scratchpad slug", /-home-[\w.]{1,255}-/u],
  ["fleet hostname", /\bmelo-(?:desk|lap)-[0-9]{3}\b/iu],
  [
    "private domain",
    /(?:(?:https?:\/\/|@)[A-Za-z0-9-]{1,63}\.(?:local|internal|lan)\b|\b(?!env\.local\b)[A-Za-z0-9-]{1,63}\.(?:local|internal|lan)(?::[0-9]{1,5}|\/))/iu,
  ],
]);

const STAMP_RE = /(<!-- rv-gen:\S+) sha256:[0-9a-f]{64}( -->)/gu;
const HTML_ENTITIES = Object.freeze({
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
});

function codePoint(n) {
  return n <= 0x10ffff ? String.fromCodePoint(n) : "";
}

export function decodeHtmlEntities(text) {
  return text
    .replace(/&(?:#x([0-9a-f]+)|#([0-9]+)|(amp|lt|gt|quot|apos|nbsp));/giu, (_, hex, dec, name) =>
      hex
        ? codePoint(Number.parseInt(hex, 16))
        : dec
          ? codePoint(Number(dec))
          : HTML_ENTITIES[name.toLowerCase()],
    )
    .replace(/\\\\/gu, "\\");
}

function matchFirstInViews(views, patterns) {
  for (const lines of views) {
    for (let idx = 0; idx < lines.length; idx += 1) {
      const line = lines[idx] ?? "";
      for (const [label, re] of patterns) {
        if (re.test(line)) {
          return { label, line: idx + 1 };
        }
      }
    }
  }
  return null;
}

function decodeUtf16Bom(contentBuf) {
  if (contentBuf.byteLength < 2) return null;
  if (contentBuf[0] === 0xff && contentBuf[1] === 0xfe) {
    return new TextDecoder("utf-16le").decode(contentBuf.subarray(2));
  }
  if (contentBuf[0] === 0xfe && contentBuf[1] === 0xff) {
    return new TextDecoder("utf-16be").decode(contentBuf.subarray(2));
  }
  return null;
}

function isBinaryAsset(manifestPath, contentBuf) {
  const ext = path.extname(manifestPath).toLowerCase();
  if (BINARY_EXTENSIONS.has(ext)) return true;
  const sampleLen = Math.min(contentBuf.byteLength, 8192);
  for (let i = 0; i < sampleLen; i += 1) {
    if (contentBuf[i] === 0) return true;
  }
  return false;
}

function scanDecodedText(text, { scanMachine }) {
  const raw = String(text ?? "").replace(STAMP_RE, "$1$2");
  const views = [
    raw.split(/\r?\n/u),
    decodeHtmlEntities(raw).split(/\r?\n/u),
    decodeHtmlEntities(raw.replace(/<[^<>]*>/gu, "")).split(/\r?\n/u),
  ];
  return {
    credential: matchFirstInViews(views, CREDENTIAL_PATTERNS),
    machine: scanMachine ? matchFirstInViews(views, MACHINE_PATTERNS) : null,
  };
}

function scanSingleAsset(file, enforceMachineScan) {
  const ext = path.extname(file.manifestPath).toLowerCase();
  if (BLOCKED_ARCHIVE_EXTENSIONS.has(ext)) {
    throw new Error(
      `Preview asset ${JSON.stringify(file.manifestPath)} blocked by content scan: archive format "${ext}" is not permitted`,
    );
  }
  const utf16Text = BINARY_EXTENSIONS.has(ext) ? null : decodeUtf16Bom(file.content);
  const binary = utf16Text === null && isBinaryAsset(file.manifestPath, file.content);
  const decoded =
    utf16Text === null ? file.content.toString(binary ? "latin1" : "utf8") : utf16Text;
  const hit = scanDecodedText(decoded, { scanMachine: enforceMachineScan && !binary });
  if (hit.credential !== null) {
    throw new Error(
      `Preview asset ${JSON.stringify(file.manifestPath)} blocked by content scan at line ${hit.credential.line}: detected ${hit.credential.label}`,
    );
  }
  if (hit.machine !== null) {
    throw new Error(
      `Preview asset ${JSON.stringify(file.manifestPath)} blocked by public content scan at line ${hit.machine.line}: detected ${hit.machine.label}`,
    );
  }
}

export function scanPreviewAssets(files, { enforceMachineScan }) {
  for (const file of files) {
    scanSingleAsset(file, enforceMachineScan);
  }
}
