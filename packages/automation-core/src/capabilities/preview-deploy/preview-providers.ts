export interface PreviewProviderDescriptor {
  readonly id: string;
  readonly displayName: string;
  readonly requiredCredentialKeys: readonly string[];
  readonly allowedHostSuffixes: readonly string[];
}

export interface PreviewProviderReadiness {
  readonly ready: boolean;
  readonly outcome: "ready" | "skipped-unconfigured";
  readonly missingCredentials: readonly string[];
}

export const PREVIEW_PROVIDER_REGISTRY: Readonly<Record<string, PreviewProviderDescriptor>> =
  Object.freeze({
    "cloudflare-pages": Object.freeze({
      id: "cloudflare-pages",
      displayName: "Cloudflare Pages",
      requiredCredentialKeys: Object.freeze(["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"]),
      allowedHostSuffixes: Object.freeze([".pages.dev"]),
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
