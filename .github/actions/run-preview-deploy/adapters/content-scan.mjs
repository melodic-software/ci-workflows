import path from "node:path";

const BINARY_EXTENSIONS = new Set([
  ".br",
  ".gif",
  ".gz",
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
  ".zip",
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
  ["R2 key pair", /^(?=.*?\b[0-9a-f]{32}\b)(?=.*?\b[0-9a-f]{64}\b)/iu],
  ["R2 key pair", /\b(?:accessKeyId|secretAccessKey)\b/u],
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
  ["private domain", /(?<![A-Za-z0-9-])[A-Za-z0-9-]{1,63}\.(?:local|internal|lan)\b/iu],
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

function normalizeHtmlText(text) {
  return text
    .replace(/<[^<>]*>/gu, "")
    .replace(/&(?:#x([0-9a-f]+)|#([0-9]+)|(amp|lt|gt|quot|apos|nbsp));/giu, (_, hex, dec, name) =>
      hex
        ? codePoint(Number.parseInt(hex, 16))
        : dec
          ? codePoint(Number(dec))
          : HTML_ENTITIES[name.toLowerCase()],
    )
    .replace(/\\\\/gu, "\\");
}

function matchFirstPattern(lines, patterns) {
  for (const line of lines) {
    for (const [label, re] of patterns) {
      if (re.test(line)) return label;
    }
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

function scanPreviewText(text) {
  const raw = String(text ?? "").replace(STAMP_RE, "$1$2");
  const lines = new Set([...raw.split(/\r?\n/u), ...normalizeHtmlText(raw).split(/\r?\n/u)]);
  return {
    credential: matchFirstPattern(lines, CREDENTIAL_PATTERNS),
    machine: matchFirstPattern(lines, MACHINE_PATTERNS),
  };
}

export function scanPreviewAssets(files, { isPublic }) {
  for (const file of files) {
    if (isBinaryAsset(file.manifestPath, file.content)) continue;
    const hit = scanPreviewText(file.content.toString("utf8"));
    if (hit.credential !== null) {
      throw new Error(
        `Preview asset ${JSON.stringify(file.manifestPath)} blocked by content scan: detected ${hit.credential}`,
      );
    }
    if (isPublic && hit.machine !== null) {
      throw new Error(
        `Preview asset ${JSON.stringify(file.manifestPath)} blocked by public content scan: detected ${hit.machine}`,
      );
    }
  }
}
