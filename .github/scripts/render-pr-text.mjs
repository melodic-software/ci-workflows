import process from "node:process";
import { json } from "node:stream/consumers";

import { renderPrText } from "#automation-core/presentation";
import { readTextNames } from "#automation-core/text-rules";

const text = await json(process.stdin);
try {
  process.stdout.write(`${renderPrText(text, readTextNames(process.env.STANDARDS_DIR))}\n`);
} catch (error) {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
}
