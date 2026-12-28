// @ts-check
import process from "node:process";

/** @param {string} line */
export function printLine(line) {
  process.stdout.write(`${line}\n`);
}
