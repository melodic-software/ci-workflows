import {
  type FeedbackHttpFetch,
  type FeedbackTokenProvider,
  isGitHubAppInstallationToken,
} from "./feedback-contract.ts";

const DEFAULT_GITHUB_API_BASE = "https://api.github.com";
const REQUEST_TIMEOUT_MS = 15_000;
const REFRESH_BUFFER_MS = 120_000;
const DEFAULT_TOKEN_TTL_MS = 3_600_000;
const INSTALLATION_ID_RE = /^[1-9][0-9]{0,19}$/u;
const REPO_SLUG_RE = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/u;
const DEFAULT_APP_PERMISSIONS: Readonly<Record<string, "read" | "write">> = Object.freeze({
  issues: "write",
});
const textEncoder = new TextEncoder();

export interface GitHubAppTokenProviderConfig {
  readonly appId: string;
  readonly installationId: string;
  readonly privateKeyPem: string;
  readonly repository: string;
  readonly fetchImpl: FeedbackHttpFetch;
  readonly permissions?: Readonly<Record<string, "read" | "write">> | undefined;
  readonly apiBaseUrl?: string | undefined;
  readonly now?: (() => number) | undefined;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i] ?? 0);
  }
  return globalThis.btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function decodePkcs8Pem(pem: string): ArrayBuffer {
  const normalized = pem.replaceAll("\\n", "\n").trim();
  const lines = normalized.split(/\r?\n/u).map((line) => line.trim());
  const header = lines[0] ?? "";
  const footer = lines[lines.length - 1] ?? "";
  const expectedPrefix = "-----BEGIN ";
  const expectedSuffix = "PRIVATE KEY-----";
  if (!header.startsWith(expectedPrefix) || !header.endsWith(expectedSuffix)) {
    throw new Error("GitHub App privateKeyPem must be an unencrypted PKCS#8 PEM private key");
  }
  if (header.includes("RSA PRIVATE KEY") || header.includes("ENCRYPTED")) {
    throw new Error("GitHub App privateKeyPem must be an unencrypted PKCS#8 PEM private key");
  }
  if (!footer.startsWith("-----END ") || !footer.endsWith(expectedSuffix)) {
    throw new Error("GitHub App privateKeyPem is missing PEM footer");
  }
  const b64 = lines.slice(1, -1).join("");
  if (!b64) {
    throw new Error("GitHub App privateKeyPem body is empty");
  }
  const binary = globalThis.atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

function assertSafeApiBaseUrl(rawUrl: string): string {
  const parsed = new URL(rawUrl);
  const isLoopback = parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost";
  if (parsed.protocol !== "https:" && !isLoopback) {
    throw new Error(`GitHub App apiBaseUrl must use https: (got "${parsed.protocol}")`);
  }
  return parsed.toString().replace(/\/+$/u, "");
}

function assertValidRepoName(repository: string): string {
  const trimmed = repository.trim();
  if (!REPO_SLUG_RE.test(trimmed)) {
    throw new Error(`Invalid GitHub App target repository "${repository}"`);
  }
  const [, repo = ""] = trimmed.split("/");
  return repo;
}

async function signAppJwt(appId: string, privateKey: CryptoKey, nowMs: number): Promise<string> {
  const nowSec = Math.floor(nowMs / 1000);
  const header = bytesToBase64Url(textEncoder.encode(JSON.stringify({ alg: "RS256", typ: "JWT" })));
  const payload = bytesToBase64Url(
    textEncoder.encode(JSON.stringify({ iat: nowSec - 60, exp: nowSec + 540, iss: appId })),
  );
  const signingInput = `${header}.${payload}`;
  const sig = await globalThis.crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    privateKey,
    toArrayBuffer(textEncoder.encode(signingInput)),
  );
  return `${signingInput}.${bytesToBase64Url(new Uint8Array(sig))}`;
}

export function createGitHubAppTokenProvider(
  config: GitHubAppTokenProviderConfig,
): FeedbackTokenProvider {
  const appId = config.appId.trim();
  const installationId = config.installationId.trim();
  if (!appId) throw new Error("GitHub App appId is required");
  if (!INSTALLATION_ID_RE.test(installationId)) {
    throw new Error(`Invalid GitHub App installationId "${config.installationId}"`);
  }
  const pkcs8Der = decodePkcs8Pem(config.privateKeyPem);
  const apiBaseUrl = assertSafeApiBaseUrl(config.apiBaseUrl ?? DEFAULT_GITHUB_API_BASE);
  const repoName = assertValidRepoName(config.repository);
  const permissions = config.permissions ?? DEFAULT_APP_PERMISSIONS;
  const nowFn = config.now ?? (() => Date.now());

  let cached: { readonly token: string; readonly expiresAtMs: number } | null = null;

  const importPrivateKey = (): Promise<CryptoKey> =>
    globalThis.crypto.subtle.importKey(
      "pkcs8",
      pkcs8Der.slice(0),
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["sign"],
    );

  const mintInstallationToken = async (): Promise<string> => {
    const nowMs = nowFn();
    const key = await importPrivateKey();
    const jwt = await signAppJwt(appId, key, nowMs);
    const body = { repositories: [repoName], permissions };
    const res = await config.fetchImpl(
      `${apiBaseUrl}/app/installations/${encodeURIComponent(installationId)}/access_tokens`,
      {
        method: "POST",
        headers: {
          accept: "application/vnd.github+json",
          authorization: `Bearer ${jwt}`,
          "content-type": "application/json",
          "user-agent": "melodic-feedback-ingress",
          "x-github-api-version": "2022-11-28",
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      },
    );
    if (!res.ok) {
      throw new Error(`GitHub App installation token mint failed (HTTP ${res.status})`);
    }
    const parsed = (await res.json()) as {
      readonly token?: unknown;
      readonly expires_at?: unknown;
    };
    const token = typeof parsed.token === "string" ? parsed.token.trim() : "";
    if (!isGitHubAppInstallationToken(token)) {
      throw new Error("GitHub App token endpoint did not return a ghs_ installation token");
    }
    const parsedExp =
      typeof parsed.expires_at === "string" ? Date.parse(parsed.expires_at) : Number.NaN;
    const expiresAtMs = Number.isFinite(parsedExp) ? parsedExp : nowMs + DEFAULT_TOKEN_TTL_MS;
    cached = { token, expiresAtMs };
    return token;
  };

  return async (): Promise<string> => {
    const nowMs = nowFn();
    if (cached && nowMs < cached.expiresAtMs - REFRESH_BUFFER_MS) {
      return cached.token;
    }
    return await mintInstallationToken();
  };
}
