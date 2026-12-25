import type { MergeRiskPolicyDecision, RiskDigestPayload } from "./types.ts";

export interface BuildRiskDigestInput {
  readonly repository: string;
  readonly prNumber: number;
  readonly headSha: string;
  readonly decision: MergeRiskPolicyDecision;
  readonly generatedAt?: string | undefined;
}

export function buildRiskDigestPayload(input: BuildRiskDigestInput): RiskDigestPayload {
  const touchedCriticalOrDigestPaths = Object.freeze([
    ...new Set([
      ...input.decision.blastRadius.matchedCriticalPaths,
      ...input.decision.blastRadius.matchedTrustRootPaths,
      ...input.decision.blastRadius.matchedDigestPaths,
    ]),
  ]);

  return Object.freeze({
    schemaVersion: 1,
    repository: input.repository.trim(),
    prNumber: Math.max(0, Math.trunc(input.prNumber)),
    headSha: input.headSha.trim().toLowerCase(),
    tier: input.decision.tier,
    actorTrust: input.decision.actorTrust.level,
    changeDirection: input.decision.changeDirection.direction,
    blastRadius: input.decision.blastRadius.radius,
    ownerReleaseApplied: input.decision.ownerReleaseApplied,
    ...(input.decision.ownerRelease?.actorLogin
      ? { ownerReleaseActor: input.decision.ownerRelease.actorLogin }
      : {}),
    reasons: Object.freeze([...input.decision.reasons]),
    touchedCriticalOrDigestPaths,
    generatedAt: input.generatedAt ?? new Date().toISOString(),
  });
}

export function formatRiskDigestMarkdown(payload: RiskDigestPayload): string {
  const shortSha = payload.headSha.slice(0, 7) || "unknown";
  const lines = [
    `### Merge Risk Digest — ${payload.repository}#${payload.prNumber} (\`${shortSha}\`)`,
    "",
    `- **Tier:** \`${payload.tier}\``,
    `- **Dimensions:** actor=\`${payload.actorTrust}\`, direction=\`${payload.changeDirection}\`, blastRadius=\`${payload.blastRadius}\``,
  ];
  if (payload.ownerReleaseApplied) {
    lines.push(
      `- **Owner Release:** verified (${payload.ownerReleaseActor ?? "owner"}) for \`${shortSha}\``,
    );
  }
  if (payload.touchedCriticalOrDigestPaths.length > 0) {
    lines.push(
      `- **Paths:** ${payload.touchedCriticalOrDigestPaths.map((p) => `\`${p}\``).join(", ")}`,
    );
  }
  if (payload.reasons.length > 0) {
    lines.push(`- **Reasons:** ${payload.reasons.join("; ")}`);
  }
  return lines.join("\n");
}
