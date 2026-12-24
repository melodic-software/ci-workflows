import fs from "node:fs";
import path from "node:path";

export function findInStandards(standardsDir, ...parts) {
  const file = standardsDir ? path.join(standardsDir, ...parts) : "";
  return file && fs.existsSync(file) ? file : "";
}

export function requireStandardsConfig(tool, standardsDir, relativePath) {
  const configPath = path.join(standardsDir || "", relativePath);
  if (standardsDir && fs.existsSync(configPath)) return configPath;
  throw new Error(
    `${tool} reads its rules only from ${relativePath} in melodic-software/standards, and STANDARDS_DIR (${JSON.stringify(standardsDir || "")}) does not hold that file. In CI, restore the file on standards main, or correct its path in tools/${tool}.mjs of this action if it moved. In a local run, set STANDARDS_DIR to a standards checkout. A configuration in the checked repository is not read`,
  );
}
