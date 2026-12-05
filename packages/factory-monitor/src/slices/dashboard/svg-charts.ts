/**
 * Pure inline SVG generators for dashboard sparklines, ratio meters, stacked bars, and stage pipelines.
 * Zero external assets, zero scripts, strict CSP compliant.
 */

import { type MetricTone, toFiniteNumber } from "./formatters.ts";
import type { StageMetricsSummary } from "./stage-taxonomy.ts";

const TONE_COLOR_VAR: Readonly<Record<MetricTone, string>> = Object.freeze({
  ok: "var(--tone-ok)",
  warn: "var(--tone-warn)",
  danger: "var(--tone-danger)",
  neutral: "var(--tone-neutral)",
});

function escapeAttr(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

export interface SparklineOptions {
  readonly width?: number;
  readonly height?: number;
  readonly tone?: MetricTone;
  readonly ariaLabel: string;
}

/**
 * Render an accessible inline SVG sparkline polyline with subtle area fill.
 */
export function renderSparklineSvg(
  values: readonly number[],
  options: SparklineOptions,
): string {
  const width = options.width ?? 160;
  const height = options.height ?? 32;
  const pad = 3;
  const toneColor = TONE_COLOR_VAR[options.tone ?? "neutral"];
  const label = escapeAttr(options.ariaLabel);

  const clean = values.filter(
    (v) => typeof v === "number" && Number.isFinite(v),
  );
  if (clean.length < 2) {
    const midY = (height / 2).toFixed(1);
    return `<svg class="sparkline" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="${label}"><line x1="${pad}" y1="${midY}" x2="${width - pad}" y2="${midY}" stroke="var(--border)" stroke-width="1.5" stroke-dasharray="3 3" /></svg>`;
  }

  const min = Math.min(...clean);
  const max = Math.max(...clean);
  const span = max - min;
  const innerW = width - pad * 2;
  const innerH = height - pad * 2;

  const coords = clean.map((val, idx) => {
    const x = pad + (idx / (clean.length - 1)) * innerW;
    const norm = span === 0 ? 0.5 : (val - min) / span;
    const y = pad + innerH - norm * innerH;
    return { x: Number(x.toFixed(1)), y: Number(y.toFixed(1)) };
  });

  const pointsAttr = coords.map((p) => `${p.x},${p.y}`).join(" ");
  const first = coords[0];
  const last = coords[coords.length - 1];
  const baselineY = (height - pad).toFixed(1);
  const areaPoints =
    first && last
      ? `${first.x},${baselineY} ${pointsAttr} ${last.x},${baselineY}`
      : pointsAttr;

  return `<svg class="sparkline" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="${label}"><polygon points="${areaPoints}" fill="${toneColor}" fill-opacity="0.14" /><polyline fill="none" stroke="${toneColor}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" points="${pointsAttr}" />${last ? `<circle cx="${last.x}" cy="${last.y}" r="2.5" fill="${toneColor}" />` : ""}</svg>`;
}

export interface MeterBarOptions {
  readonly width?: number;
  readonly height?: number;
  readonly tone?: MetricTone;
  readonly ariaLabel: string;
}

/**
 * Render an accessible inline SVG horizontal meter bar for ratios in `[0, 1]`.
 */
export function renderMeterBarSvg(
  ratio: number | null,
  options: MeterBarOptions,
): string {
  const width = options.width ?? 160;
  const height = options.height ?? 10;
  const clamped = ratio === null ? 0 : clamp01(ratio);
  const fillW = Number((clamped * width).toFixed(1));
  const toneColor = TONE_COLOR_VAR[options.tone ?? "neutral"];
  const label = escapeAttr(options.ariaLabel);

  return `<svg class="meter-bar" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="${label}"><rect x="0" y="0" width="${width}" height="${height}" rx="5" fill="var(--surface-track)" />${fillW > 0 ? `<rect x="0" y="0" width="${fillW}" height="${height}" rx="5" fill="${toneColor}" />` : ""}</svg>`;
}

export interface StackedBarSegment {
  readonly label: string;
  readonly value: number;
  readonly tone: MetricTone;
}

/**
 * Render an accessible inline SVG stacked bar for multi-category counts (e.g. Ready/Waiting/Blocked PRs).
 */
export function renderStackedBarSvg(
  segments: readonly StackedBarSegment[],
  options: {
    readonly width?: number;
    readonly height?: number;
    readonly ariaLabel: string;
  },
): string {
  const width = options.width ?? 160;
  const height = options.height ?? 10;
  const label = escapeAttr(options.ariaLabel);
  const total = segments.reduce(
    (sum, s) => sum + Math.max(0, toFiniteNumber(s.value)),
    0,
  );

  if (total <= 0) {
    return `<svg class="meter-bar" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="${label}"><rect x="0" y="0" width="${width}" height="${height}" rx="5" fill="var(--surface-track)" /></svg>`;
  }

  let cursor = 0;
  const rects: string[] = [];
  for (const seg of segments) {
    const cleanVal = Math.max(0, toFiniteNumber(seg.value));
    if (cleanVal === 0) continue;
    const segW = (cleanVal / total) * width;
    const color = TONE_COLOR_VAR[seg.tone];
    rects.push(
      `<rect x="${cursor.toFixed(1)}" y="0" width="${segW.toFixed(1)}" height="${height}" fill="${color}"><title>${escapeAttr(`${seg.label}: ${cleanVal}`)}</title></rect>`,
    );
    cursor += segW;
  }

  return `<svg class="meter-bar" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="${label}"><rect x="0" y="0" width="${width}" height="${height}" rx="5" fill="var(--surface-track)" />${rects.join("")}</svg>`;
}

/**
 * Render an inline SVG horizontal activity bar chart covering all 7 active factory lifecycle stages.
 */
export function renderStagePipelineSvg(
  stages: readonly StageMetricsSummary[],
): string {
  const rowHeight = 26;
  const topPad = 8;
  const labelW = 110;
  const barMaxW = 320;
  const countW = 72;
  const width = labelW + barMaxW + countW + 16;
  const height = topPad * 2 + stages.length * rowHeight;

  const maxSpans = Math.max(
    1,
    ...stages.map((s) => Math.max(0, toFiniteNumber(s.spanCount))),
  );
  const rows = stages.map((stage, idx) => {
    const y = topPad + idx * rowHeight;
    const spanCount = Math.max(0, toFiniteNumber(stage.spanCount));
    const barW =
      spanCount > 0
        ? Math.max(6, Math.round((spanCount / maxSpans) * barMaxW))
        : 0;
    const color = TONE_COLOR_VAR[stage.tone];
    const stageLabel = escapeAttr(stage.id);
    const countLabel = escapeAttr(`${spanCount} spans`);
    return `<g transform="translate(0, ${y})"><text x="${labelW - 10}" y="15" text-anchor="end" font-size="12" fill="var(--text-muted)">${stageLabel}</text><rect x="${labelW}" y="4" width="${barMaxW}" height="14" rx="4" fill="var(--surface-track)" />${barW > 0 ? `<rect x="${labelW}" y="4" width="${barW}" height="14" rx="4" fill="${color}" />` : ""}<text x="${labelW + barMaxW + 10}" y="15" font-size="11" fill="var(--text-primary)">${countLabel}</text></g>`;
  });

  return `<svg class="stage-chart" viewBox="0 0 ${width} ${height}" role="img" aria-label="Factory lifecycle stage span volume">${rows.join("")}</svg>`;
}
