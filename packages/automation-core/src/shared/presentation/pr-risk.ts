export const RISK_NOT_REPORTED = "The run reported nothing about the risk of this change.";

export interface PrRisk {
  readonly door: "two-way" | "one-way";
  readonly rollback: string;
  readonly blastRadius: string;
  readonly loosenedChecks: readonly string[];
}

const readText = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

export function parsePrRisk(raw: unknown): PrRisk | null | undefined {
  if (raw === null) return null;
  if (typeof raw !== "object") return undefined;
  const { door, rollback, blast_radius, loosened_checks } = raw as Record<string, unknown>;
  const risk = { rollback: readText(rollback), blastRadius: readText(blast_radius) };
  if ((door !== "two-way" && door !== "one-way") || !risk.rollback || !risk.blastRadius) {
    return undefined;
  }
  const loosenedChecks = Array.isArray(loosened_checks)
    ? loosened_checks.map(readText).filter((text) => text !== "")
    : [];
  return { door, ...risk, loosenedChecks };
}
