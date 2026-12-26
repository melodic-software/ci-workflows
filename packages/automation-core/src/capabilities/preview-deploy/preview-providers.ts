export const DEFAULT_PREVIEW_PROVIDER = "cloudflare-workers-assets";
export const DEFAULT_PUBLIC_PREVIEW_PROJECT = "melodic-previews-public";
export const DEFAULT_PRIVATE_PREVIEW_PROJECT = "melodic-previews-private";
export const DEFAULT_FRIENDS_PREVIEW_PROJECT = "melodic-previews-friends";

export const SHARED_EPHEMERAL_PREVIEW_PROJECTS: readonly string[] = Object.freeze([
  DEFAULT_PUBLIC_PREVIEW_PROJECT,
  DEFAULT_PRIVATE_PREVIEW_PROJECT,
  DEFAULT_FRIENDS_PREVIEW_PROJECT,
]);

const SHARED_EPHEMERAL_PREVIEW_PROJECT_SET: ReadonlySet<string> = new Set(
  SHARED_EPHEMERAL_PREVIEW_PROJECTS,
);

export function isSharedEphemeralPreviewProject(projectName: string): boolean {
  return SHARED_EPHEMERAL_PREVIEW_PROJECT_SET.has(projectName.trim().toLowerCase());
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
