export const DEFAULT_PREVIEW_PROVIDER = "cloudflare-workers-assets";
export const DEFAULT_PREVIEW_LIFECYCLE = "ephemeral" as const;
export const PREVIEW_LIFECYCLES = Object.freeze(["ephemeral", "persistent"] as const);
export type PreviewLifecycle = (typeof PREVIEW_LIFECYCLES)[number];
export const PREVIEW_ACCESS_TIERS = Object.freeze(["public", "shared", "private"] as const);
export type PreviewAccessTier = (typeof PREVIEW_ACCESS_TIERS)[number];
const DEFAULT_PREVIEW_POOL_PREFIX = "melodic-previews-";
export const DEFAULT_PUBLIC_PREVIEW_PROJECT = `${DEFAULT_PREVIEW_POOL_PREFIX}public`;
export const DEFAULT_SHARED_PREVIEW_PROJECT = `${DEFAULT_PREVIEW_POOL_PREFIX}shared`;
export const DEFAULT_PRIVATE_PREVIEW_PROJECT = `${DEFAULT_PREVIEW_POOL_PREFIX}private`;

export const SHARED_EPHEMERAL_PREVIEW_PROJECTS: readonly string[] = Object.freeze(
  PREVIEW_ACCESS_TIERS.map((tier) => `${DEFAULT_PREVIEW_POOL_PREFIX}${tier}`),
);

export const ALLOWED_PERSISTENT_EVENTS = Object.freeze([
  "push",
  "workflow_dispatch",
  "release",
  "schedule",
] as const);

const SHARED_EPHEMERAL_PREVIEW_PROJECT_SET: ReadonlySet<string> = new Set(
  SHARED_EPHEMERAL_PREVIEW_PROJECTS,
);
const ALLOWED_PERSISTENT_EVENT_SET: ReadonlySet<string> = new Set(ALLOWED_PERSISTENT_EVENTS);

export function parsePreviewLifecycle(raw: string | undefined): {
  readonly ok: boolean;
  readonly value: PreviewLifecycle;
} {
  const cleaned = String(raw ?? "")
    .trim()
    .toLowerCase();
  if (cleaned === "" || cleaned === "ephemeral") {
    return { ok: true, value: "ephemeral" };
  }
  if (cleaned === "persistent") {
    return { ok: true, value: "persistent" };
  }
  return { ok: false, value: DEFAULT_PREVIEW_LIFECYCLE };
}

export function isAllowedPersistentEvent(eventName: string | undefined): boolean {
  return ALLOWED_PERSISTENT_EVENT_SET.has(
    String(eventName ?? "")
      .trim()
      .toLowerCase(),
  );
}

export function isSharedEphemeralPreviewProject(
  projectName: string,
  extraSharedPools: readonly string[] = [],
): boolean {
  const normalized = projectName.trim().toLowerCase();
  if (SHARED_EPHEMERAL_PREVIEW_PROJECT_SET.has(normalized)) {
    return true;
  }
  return extraSharedPools.some((pool) => pool.trim().toLowerCase() === normalized);
}

export interface PreviewProviderDescriptor {
  readonly id: string;
  readonly displayName: string;
  readonly requiredCredentialKeys: readonly string[];
  readonly allowedHostSuffixes: readonly string[];
  readonly minHostnameLabels: number;
}

export interface PreviewProviderReadiness {
  readonly ready: boolean;
  readonly outcome: "ready" | "skipped-unconfigured";
  readonly missingCredentials: readonly string[];
}

export const PREVIEW_PROVIDER_REGISTRY: Readonly<Record<string, PreviewProviderDescriptor>> =
  Object.freeze({
    "cloudflare-workers-assets": Object.freeze({
      id: "cloudflare-workers-assets",
      displayName: "Cloudflare Workers Static Assets",
      requiredCredentialKeys: Object.freeze(["PREVIEW_DEPLOY_TOKEN", "PREVIEW_DEPLOY_ACCOUNT_ID"]),
      allowedHostSuffixes: Object.freeze([".workers.dev"]),
      minHostnameLabels: 4,
    }),
  });

export function listPreviewProviders(): readonly PreviewProviderDescriptor[] {
  return Object.values(PREVIEW_PROVIDER_REGISTRY);
}

export function resolvePreviewProvider(providerId: string): PreviewProviderDescriptor | null {
  const normalized = providerId.trim().toLowerCase();
  if (!Object.hasOwn(PREVIEW_PROVIDER_REGISTRY, normalized)) {
    return null;
  }
  return PREVIEW_PROVIDER_REGISTRY[normalized] ?? null;
}

export function evaluateProviderReadiness(
  descriptor: PreviewProviderDescriptor,
  presentCredentialKeys: ReadonlySet<string>,
): PreviewProviderReadiness {
  const missingCredentials = descriptor.requiredCredentialKeys.filter(
    (key) => !presentCredentialKeys.has(key),
  );
  if (missingCredentials.length > 0) {
    return {
      ready: false,
      outcome: "skipped-unconfigured",
      missingCredentials,
    };
  }
  return {
    ready: true,
    outcome: "ready",
    missingCredentials: [],
  };
}
