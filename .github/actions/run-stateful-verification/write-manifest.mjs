import fs from "node:fs";
import path from "node:path";

const [dir, mode, outcome, durationRaw, manifestOut] = process.argv.slice(2);
if (!dir || !manifestOut) {
  throw new Error("usage: write-manifest.mjs <dir> <mode> <outcome> <durationMs> <manifestOut>");
}

const files = [];
function walk(current) {
  for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
    const full = path.join(current, entry.name);
    if (entry.isDirectory()) {
      walk(full);
    } else if (entry.isFile() && full !== manifestOut) {
      const stat = fs.statSync(full);
      files.push({
        path: path.relative(dir, full).split(path.sep).join("/"),
        bytes: stat.size,
      });
    }
  }
}

walk(dir);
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
