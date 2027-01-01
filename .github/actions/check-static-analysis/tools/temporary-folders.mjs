import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const OWNED_FOLDER = /^sa-run-(\d+)-(\d+)-/u;
const ONLY_NAMESPACE = "0";

function readProcessNamespace() {
  try {
    return /\d+/u.exec(fs.readlinkSync("/proc/self/ns/pid"))?.[0] ?? ONLY_NAMESPACE;
  } catch {
    return ONLY_NAMESPACE;
  }
}

const temporaryRoot = () => fs.realpathSync(os.tmpdir());

export function makeTemporaryFolder(purpose) {
  const owner = `sa-run-${readProcessNamespace()}-${String(process.pid)}`;
  return fs.mkdtempSync(path.join(temporaryRoot(), `${owner}-${purpose}-`));
}

export function withTemporaryFolder(purpose, run) {
  const folder = makeTemporaryFolder(purpose);
  try {
    return run(folder);
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
}

function isRunning(pid) {
  try {
    return process.kill(pid, 0);
  } catch (error) {
    return error.code !== "ESRCH";
  }
}

function removeIfPossible(folder) {
  try {
    fs.rmSync(folder, { recursive: true, force: true });
  } catch {
    return false;
  }
  return true;
}

export function removeAbandonedFolders() {
  const root = temporaryRoot();
  const ownNamespace = readProcessNamespace();
  const abandoned = fs.readdirSync(root).filter((name) => {
    const [, namespace, pid] = OWNED_FOLDER.exec(name) ?? [];
    return namespace === ownNamespace && !isRunning(Number(pid));
  });
  return abandoned.filter((name) => removeIfPossible(path.join(root, name)));
}
