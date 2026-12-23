import fs from "node:fs";
import path from "node:path";

export function requireStandardsConfig(tool, standardsDir, relativePath) {
  const configPath = path.join(standardsDir || "", relativePath);
  if (standardsDir && fs.existsSync(configPath)) return configPath;
  throw new Error(
    `${tool} reads its rules only from ${relativePath} in a checkout of melodic-software/standards, and STANDARDS_DIR (${JSON.stringify(standardsDir || "")}) does not hold that file. Set STANDARDS_DIR to a checkout that has it. A configuration in this repository is not read.`,
  );
}
