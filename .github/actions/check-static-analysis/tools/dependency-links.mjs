import fs from "node:fs";
import path from "node:path";

export const isReachedThroughLink = (rootDir, folder) =>
  fs.realpathSync(path.join(rootDir, folder)) !== path.join(fs.realpathSync(rootDir), folder);

export function linkInstalledPackages(installedDir, targetDir) {
  fs.mkdirSync(targetDir, { recursive: true });
  for (const entry of fs.readdirSync(installedDir, { withFileTypes: true })) {
    const installed = path.join(installedDir, entry.name);
    const target = path.join(targetDir, entry.name);
    if (entry.isSymbolicLink()) {
      fs.symlinkSync(fs.readlinkSync(installed), target);
    } else if (entry.name.startsWith("@")) {
      linkInstalledPackages(installed, target);
    } else {
      fs.symlinkSync(installed, target);
    }
  }
}

export function isRealFolder(rootDir, folder) {
  const dir = path.join(rootDir, folder);
  return (
    fs.existsSync(dir) && fs.statSync(dir).isDirectory() && !isReachedThroughLink(rootDir, folder)
  );
}

export const lacksPackages = (rootDir, { installedDir, folder }) =>
  fs.existsSync(installedDir) &&
  isRealFolder(rootDir, folder) &&
  !fs.existsSync(path.join(rootDir, folder, "node_modules"));

export function linkPackageFolders(rootDir, folders) {
  const links = [];
  try {
    for (const packages of folders) {
      if (!lacksPackages(rootDir, packages)) continue;
      const { installedDir, folder } = packages;
      const target = path.join(rootDir, folder, "node_modules");
      fs.rmSync(target, { force: true });
      links.push(target);
      linkInstalledPackages(installedDir, target);
    }
  } catch (error) {
    for (const link of links) fs.rmSync(link, { force: true, recursive: true });
    throw error;
  }
  return links;
}
