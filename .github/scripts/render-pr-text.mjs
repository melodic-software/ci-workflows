import { readFileSync } from "node:fs";
import process from "node:process";

import { renderPrText } from "#automation-core/presentation";
import { readTextRules } from "#automation-core/text-rules";

const text = JSON.parse(readFileSync(process.stdin.fd, "utf8"));
try {
  process.stdout.write(`${renderPrText(text, readTextRules(process.env.STANDARDS_DIR))}\n`);
} catch (error) {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
}
