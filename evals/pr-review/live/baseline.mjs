import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

const BASELINE_DIR = path.join(import.meta.dirname, "..", "baseline");
const LABELS = ["positive", "negative"];

const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const writeJson = (file, value) => fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
const caseFile = (file, label) => file.replace(/\.json$/u, `.${label}s.json`);

export function readBaseline(file) {
  const summary = readJson(file);
  if (summary.cases) return summary;
  return {
    ...summary,
    cases: LABELS.flatMap((label) => readJson(caseFile(file, label)).cases),
  };
}

export function writeBaseline(summary, dir = BASELINE_DIR) {
  const { cases, ...rest } = summary;
  const file = path.join(dir, `${summary.lane}.json`);
  writeJson(file, rest);
  for (const label of LABELS) {
    writeJson(caseFile(file, label), { cases: cases.filter((item) => item.label === label) });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  writeBaseline(readJson(process.argv[2]));
}
