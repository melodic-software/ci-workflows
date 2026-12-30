import { sha256Hex } from "./sha256-pure.ts";

const MAX_SUBJECT_INPUT_LEN = 300;

export function affectedName(raw: string): string {
  return raw
    .slice(0, MAX_SUBJECT_INPUT_LEN)
    .replace(/[`'"]|\([^()]*\)/gu, "")
    .split(/\s+/u)
    .map((word) => {
      const host = /^[a-z][a-z0-9+.-]*:\/\/(?:[^/@]*@)?([^/:?#]+)/iu.exec(word)?.[1];
      const [name = ""] = /[^\\/]*$/u.exec(word.replace(/[\\/]+$/u, "")) ?? [];
      return host ?? name.replace(/(?::\d+)*[.,;:]*$/u, "");
    })
    .filter((word) => word !== "")
    .join(" ");
}

export function withSubject(subject: string | undefined, summary: string): string {
  return subject === undefined || summary.toLowerCase().includes(subject.toLowerCase())
    ? summary
    : `${subject}: ${summary}`;
}

export function fingerprintHarnessProblem(subject: string | undefined): string | undefined {
  const normalized = affectedName(subject ?? "")
    .toLowerCase()
    .replace(/\d+/gu, "#");
  return /\p{L}/u.test(normalized) && !normalized.includes("[redacted")
    ? sha256Hex(normalized).slice(0, 16)
    : undefined;
}
