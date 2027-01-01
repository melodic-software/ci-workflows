import { readFileSync } from "node:fs";
import process from "node:process";

import { renderPrText } from "#automation-core/presentation";
import { readTextNames } from "#automation-core/text-rules";

const text = JSON.parse(readFileSync(process.stdin.fd, "utf8"));
try {
  process.stdout.write(`${renderPrText(text, readTextNames(process.env.STANDARDS_DIR))}\n`);
} catch (error) {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
}
