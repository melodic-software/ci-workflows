import fs from "node:fs";
import path from "node:path";

export function findInStandards(standardsDir, ...parts) {
  const file = standardsDir ? path.join(standardsDir, ...parts) : "";
  return file && fs.existsSync(file) ? file : "";
}

export function requireInStandardsIfSet(tool, standardsDir, ...parts) {
  const stdDir = String(standardsDir || "").trim();
  if (!stdDir) return "";
  const relativePath = path.posix.join(...parts);
  const file = path.join(stdDir, ...parts);
  if (fs.existsSync(file)) return file;
  throw new Error(
    `${tool} expects its shared rule file ${relativePath} in melodic-software/standards, and STANDARDS_DIR (${JSON.stringify(stdDir)}) does not hold ${file}. In CI, restore the file on standards main, or correct its path in tools/${tool}.mjs of this action if it moved. In a local run, set STANDARDS_DIR to a standards checkout.`,
  );
}

export function requireStandardsConfig(tool, standardsDir, relativePath) {
  const configPath = path.join(standardsDir || "", relativePath);
  if (standardsDir && fs.existsSync(configPath)) return configPath;
  throw new Error(
    `${tool} reads its rules only from ${relativePath} in melodic-software/standards, and STANDARDS_DIR (${JSON.stringify(standardsDir || "")}) does not hold that file. In CI, restore the file on standards main, or correct its path in tools/${tool}.mjs of this action if it moved. In a local run, set STANDARDS_DIR to a standards checkout. A configuration in the checked repository is not read`,
  );
}
