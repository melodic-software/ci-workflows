import fs from "node:fs";
import path from "node:path";

const describe = (abs, stat) => {
  if (stat.isSymbolicLink()) return fs.readlinkSync(abs);
  return stat.isFile() ? fs.readFileSync(abs, "base64") : "folder";
};

export function readFolderState(dir) {
  const names = ["", ...fs.readdirSync(dir, { recursive: true })];
  return Object.fromEntries(
    names.map((name) => {
      const abs = path.join(dir, name);
      const stat = fs.lstatSync(abs);
      return [name, [stat.mtimeMs, stat.mode, describe(abs, stat)]];
    }),
  );
}

export function listDifferences(before, after) {
  const names = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...names].filter((name) => JSON.stringify(before[name]) !== JSON.stringify(after[name]));
}
