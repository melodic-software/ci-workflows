import { stripBiDiControlChars } from "#shared/presentation/index.ts";

export const PREVIEW_TARGET_KINDS = Object.freeze({
  pullRequest: "pr",
  issue: "issue",
} as const);
export type PreviewTargetKind = (typeof PREVIEW_TARGET_KINDS)[keyof typeof PREVIEW_TARGET_KINDS];

const TARGET_NUMBER_RE = /^[1-9][0-9]{0,9}$/u;

export function parseOptionalTargetNumber(raw: string | number | undefined): {
  readonly ok: boolean;
  readonly value: number | null;
} {
  const text = String(raw ?? "").trim();
  if (text === "") return { ok: true, value: null };
  if (!TARGET_NUMBER_RE.test(text)) return { ok: false, value: null };
  return { ok: true, value: Number.parseInt(text, 10) };
}

export function parseOptionalTargetKind(raw: string | undefined): {
  readonly ok: boolean;
  readonly value: PreviewTargetKind | null;
} {
  const cleaned = stripBiDiControlChars(raw ?? "")
    .trim()
    .toLowerCase();
  if (cleaned === "") return { ok: true, value: null };
  const value = Object.values(PREVIEW_TARGET_KINDS).find((kind) => kind === cleaned) ?? null;
  return { ok: value !== null, value };
}
