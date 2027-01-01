import { readFileSync } from "node:fs";
import process from "node:process";

import { renderPrText } from "#automation-core/presentation";

process.stdout.write(`${renderPrText(JSON.parse(readFileSync(process.stdin.fd, "utf8")))}\n`);
