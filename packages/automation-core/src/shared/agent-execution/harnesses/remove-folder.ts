import fs from "node:fs";
import path from "node:path";

function allowRemoval(folder: string): void {
  try {
    fs.chmodSync(folder, 0o700);
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      if (entry.isDirectory()) allowRemoval(path.join(folder, entry.name));
    }
  } catch {
    return;
  }
}

export function removeFolder(folder: string): void {
  if (fs.lstatSync(folder, { throwIfNoEntry: false })?.isDirectory()) allowRemoval(folder);
  fs.rmSync(folder, { recursive: true, force: true, maxRetries: 3 });
}
