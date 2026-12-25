import fs from "node:fs";
import path from "node:path";

const ALLOWED_MODES = new Set(["tui", "web", "api"]);
const ALLOWED_OUTCOMES = new Set(["success", "failure"]);

function readConfig(configPath) {
  if (!configPath || !fs.existsSync(configPath)) return;
  const cfg = JSON.parse(fs.readFileSync(configPath, "utf8"));
  const sv = cfg?.checks?.statefulVerification ?? {};
  const command = typeof sv.command === "string" ? sv.command : "";
  const scalar = (value) => (typeof value === "string" ? value.trim() : "");
  process.stdout.write(`${[command, scalar(sv.mode), scalar(sv.seedFlag)].join("\0")}\0`);
}

function collectFiles(dir, current, manifestOut, files) {
  for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
    const full = path.join(current, entry.name);
    if (entry.isDirectory()) {
      collectFiles(dir, full, manifestOut, files);
    } else if (entry.isFile() && full !== manifestOut) {
      files.push({
        path: path.relative(dir, full).split(path.sep).join("/"),
        bytes: fs.statSync(full).size,
      });
    }
  }
}

function writeManifest(dir, mode, outcome, durationRaw, manifestOut) {
  const files = [];
  collectFiles(dir, dir, manifestOut, files);
  files.sort((a, b) => a.path.localeCompare(b.path));
  fs.writeFileSync(
    manifestOut,
    `${JSON.stringify(
      {
        schemaVersion: 1,
        mode,
        outcome,
        durationMs: Number(durationRaw) || 0,
        files,
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
  process.stdout.write(String(files.length));
}

function writeSummary(manifestPath, summaryOut) {
  const parsed = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  if (!ALLOWED_MODES.has(parsed?.mode)) {
    throw new Error(`Invalid stateful verification mode in manifest: ${String(parsed?.mode)}`);
  }
  if (!ALLOWED_OUTCOMES.has(parsed?.outcome)) {
    throw new Error(
      `Invalid stateful verification outcome in manifest: ${String(parsed?.outcome)}`,
    );
  }
  if (
    typeof parsed?.durationMs !== "number" ||
    !Number.isFinite(parsed.durationMs) ||
    parsed.durationMs < 0
  ) {
    throw new Error(`Invalid durationMs in manifest: ${String(parsed?.durationMs)}`);
  }
  const fileCount = Array.isArray(parsed?.files) ? parsed.files.length : 0;
  const lines = [
    "## Stateful Verification Evidence",
    "",
    `- Mode: \`${parsed.mode}\` | Outcome: \`${parsed.outcome}\` | Duration: \`${Math.trunc(parsed.durationMs)}ms\` | Files: \`${fileCount}\``,
    "",
    "Canonical evidence bundle (recordings, screenshots, logs) is attached as a workflow Actions artifact (`retention-days: 14`).",
    "",
  ];
  fs.writeFileSync(summaryOut, lines.join("\n"), "utf8");
}

const [command, ...args] = process.argv.slice(2);
if (command === "read-config") {
  readConfig(args[0]);
} else if (command === "write-manifest") {
  writeManifest(args[0], args[1], args[2], args[3], args[4]);
} else if (command === "write-summary") {
  writeSummary(args[0], args[1]);
} else {
  throw new Error(`Unknown command: ${String(command)}`);
}
