import process from "node:process";

export function printLine(line) {
  process.stdout.write(`${line}\n`);
}
