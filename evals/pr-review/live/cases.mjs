import fs from "node:fs";
import path from "node:path";

export const CASES_DIR = path.join(import.meta.dirname, "cases");
const LABEL_FILES = ["positives.json", "positives-2.json", "negatives.json"];

export const caseFiles = (lane, dir = CASES_DIR) =>
  LABEL_FILES.map((name) => path.join(dir, lane, name)).filter((file) => fs.existsSync(file));

export const readCaseFile = (file) => JSON.parse(fs.readFileSync(file, "utf8")).cases;

export const readLaneCases = (lane, dir) => caseFiles(lane, dir).flatMap(readCaseFile);
