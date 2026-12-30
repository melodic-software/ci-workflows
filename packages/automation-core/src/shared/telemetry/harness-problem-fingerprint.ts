import { sha256Hex } from "./sha256-pure.ts";

export function affectedName(raw: string): string {
  return raw
    .replace(/[`'"]|\([^)]*\)/gu, "")
    .split(/\s+/u)
    .map((word) => {
      const host = /^[a-z][a-z0-9+.-]*:\/\/(?:[^/@]*@)?([^/:?#]+)/iu.exec(word)?.[1];
      const [name = ""] = /[^\\/]*$/u.exec(word.replace(/[\\/]+$/u, "")) ?? [];
      return host ?? name.replace(/(?::\d+)*[.,;:]*$/u, "");
    })
    .filter((word) => word !== "")
    .join(" ");
}

export function fingerprintHarnessProblem(subject: string | undefined): string | undefined {
  const normalized = affectedName(subject ?? "")
    .toLowerCase()
    .replace(/\d+/gu, "#");
  return /\p{L}/u.test(normalized) && !normalized.includes("[redacted")
    ? sha256Hex(normalized).slice(0, 16)
    : undefined;
}
