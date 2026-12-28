import fs from "node:fs";
import path from "node:path";

export const isReachedThroughLink = (rootDir, folder) =>
  fs.realpathSync(path.join(rootDir, folder)) !== path.join(fs.realpathSync(rootDir), folder);

export function linkPackages(staged, linkPath) {
  if (!fs.existsSync(staged)) return { reason: "" };
  if (fs.lstatSync(linkPath, { throwIfNoEntry: false })?.isSymbolicLink()) {
    fs.unlinkSync(linkPath);
  }
  fs.symlinkSync(staged, linkPath, "junction");
  return { reason: "", links: [linkPath] };
}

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

export function linkPackageFolders(rootDir, folders) {
  const links = [];
  try {
    for (const { installedDir, folder } of folders) {
      const target = path.join(rootDir, folder, "node_modules");
      const isMissing =
        fs.existsSync(installedDir) && isRealFolder(rootDir, folder) && !fs.existsSync(target);
      if (!isMissing) continue;
      fs.rmSync(target, { force: true });
      links.push(target);
      linkInstalledPackages(installedDir, target);
    }
  } catch (error) {
    removeDependencyLinks(links);
    throw error;
  }
  return links;
}

export function removeDependencyLinks(links) {
  for (const link of links) fs.rmSync(link, { force: true, recursive: true });
}
