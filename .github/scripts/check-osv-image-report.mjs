import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const BLOCKING_WORDS = new Set(["HIGH", "CRITICAL"]);
const NON_BLOCKING_WORDS = new Set([
  "MEDIUM",
  "MODERATE",
  "LOW",
  "NEGLIGIBLE",
  "NONE",
  "UNIMPORTANT",
]);

function parseNumericSeverity(raw) {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!/^\d+(?:\.\d+)?$/u.test(trimmed)) return null;
  const num = Number(trimmed);
  return Number.isFinite(num) ? num : null;
}

function classifyScalar(raw) {
  const numeric = parseNumericSeverity(raw);
  if (numeric !== null) return numeric >= 7 ? "blocking" : "non-blocking";
  if (typeof raw !== "string") return null;
  const word = raw.trim().toUpperCase();
  if (BLOCKING_WORDS.has(word)) return "blocking";
  if (NON_BLOCKING_WORDS.has(word)) return "non-blocking";
  return null;
}

function normalizeEcosystem(ecosystem) {
  const lower = ecosystem.trim().toLowerCase();
  if (lower.startsWith("ubuntu:") && lower.endsWith(":lts")) {
    return lower.slice(0, -4);
  }
  return lower;
}

function matchesScannedPackage(affectedPkg, scannedPkg) {
  if (!affectedPkg || typeof affectedPkg !== "object") return false;
  if (scannedPkg?.name) {
    if (
      typeof affectedPkg.name !== "string" ||
      affectedPkg.name.toLowerCase() !== scannedPkg.name.toLowerCase()
    ) {
      return false;
    }
  }
  if (scannedPkg?.ecosystem) {
    if (
      typeof affectedPkg.ecosystem !== "string" ||
      normalizeEcosystem(affectedPkg.ecosystem) !== normalizeEcosystem(scannedPkg.ecosystem)
    ) {
      return false;
    }
  }
  return true;
}

function hasFixedEvent(affectedEntry) {
  for (const range of affectedEntry?.ranges ?? []) {
    for (const event of range?.events ?? []) {
      if (typeof event?.fixed === "string" && event.fixed.length > 0) {
        return true;
      }
    }
  }
  return false;
}

function isFixableForPackage(vuln, scannedPkg) {
  for (const entry of vuln?.affected ?? []) {
    if (matchesScannedPackage(entry?.package, scannedPkg) && hasFixedEvent(entry)) {
      return true;
    }
  }
  return false;
}

function classifyVulnSeverity(vuln) {
  const candidates = [
    vuln?.database_specific?.severity,
    vuln?.ecosystem_specific?.severity,
    ...(vuln?.severity ?? []).map((entry) => entry?.score),
  ];
  let sawNonBlocking = false;
  for (const candidate of candidates) {
    const verdict = classifyScalar(candidate);
    if (verdict === "blocking") return "blocking";
    if (verdict === "non-blocking") sawNonBlocking = true;
  }
  return sawNonBlocking ? "non-blocking" : "unknown";
}

function classifyGroupSeverity(maxSeverity, fixableVulns) {
  const direct = classifyScalar(maxSeverity);
  if (direct !== null) return direct;
  let allNonBlocking = fixableVulns.length > 0;
  for (const vuln of fixableVulns) {
    const verdict = classifyVulnSeverity(vuln);
    if (verdict === "blocking") return "blocking";
    if (verdict !== "non-blocking") allNonBlocking = false;
  }
  return allNonBlocking ? "non-blocking" : "unknown";
}

function recordGroupFindings(group, ctx) {
  const ids = Array.isArray(group?.ids) ? group.ids : [];
  for (const id of ids) ctx.coveredIds.add(id);
  const fixable = ids
    .map((id) => ctx.vulnById.get(id))
    .filter((v) => v && isFixableForPackage(v, ctx.scannedPkg));
  if (fixable.length === 0) return;
  if (classifyGroupSeverity(group?.max_severity, fixable) !== "non-blocking") {
    ctx.blockingIds.add(fixable[0].id);
  }
}

function recordUngroupedFindings(vulns, ctx) {
  for (const vuln of vulns) {
    if (!vuln?.id || ctx.coveredIds.has(vuln.id)) continue;
    if (!isFixableForPackage(vuln, ctx.scannedPkg)) continue;
    if (classifyGroupSeverity("", [vuln]) !== "non-blocking") {
      ctx.blockingIds.add(vuln.id);
    }
  }
}

function processPackageEntry(pkgEntry, blockingIds) {
  const vulns = Array.isArray(pkgEntry?.vulnerabilities) ? pkgEntry.vulnerabilities : [];
  const ctx = {
    scannedPkg: pkgEntry?.package ?? {},
    vulnById: new Map(vulns.map((v) => [v?.id, v])),
    coveredIds: new Set(),
    blockingIds,
  };
  for (const group of pkgEntry?.groups ?? []) {
    recordGroupFindings(group, ctx);
  }
  recordUngroupedFindings(vulns, ctx);
}

export function collectBlockingFixableIds(report) {
  const blockingIds = new Set();
  for (const result of report?.results ?? []) {
    for (const pkgEntry of result?.packages ?? []) {
      processPackageEntry(pkgEntry, blockingIds);
    }
  }
  return [...blockingIds].sort((a, b) => a.localeCompare(b));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const reportPath = process.argv[2];
  if (!reportPath) {
    throw new Error("Usage: check-osv-image-report.mjs <osv-report.json>");
  }
  const report = JSON.parse(fs.readFileSync(reportPath, "utf8"));
  const blocking = collectBlockingFixableIds(report);
  process.stdout.write(`${blocking.length}\n`);
}
