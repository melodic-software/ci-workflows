import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const ID = /^\w+(?:[.-]\w+)*$/u;
const VERSION = /^\d+(?:\.\d+){1,3}(?:-[\dA-Za-z.-]+)?$/u;
const SHA512 = /^[\dA-Za-z+/]{86}==$/u;
const RUNTIME = /^[a-z][\da-z.-]*$/u;
const FRAMEWORK_WITH_PACKS = /^net\d+\.\d+(?:-[a-z]+[\d.]*)?$/u;

function readLock(file) {
  try {
    if (fs.lstatSync(file).isFile()) return JSON.parse(fs.readFileSync(file, "utf8")).dependencies;
  } catch {}
  throw new Error(`${file} is not a readable lock file`);
}

function listLockFiles() {
  const files = execFileSync("git", ["ls-files", "-z", "--", ":(glob)**/packages.lock.json"], {
    encoding: "utf8",
  });
  return files.split("\0").filter(Boolean);
}

function readLocks(files) {
  const locked = { frameworks: new Set(), runtimes: new Set(), packages: new Map() };
  for (const file of files) {
    for (const [target, packages] of Object.entries(readLock(file) ?? {})) {
      addTarget(locked, file, target);
      for (const [name, entry] of Object.entries(packages ?? {})) {
        if (entry?.type !== "Project") addPackage(locked.packages, file, name, entry);
      }
    }
  }
  return locked;
}

function addTarget({ frameworks, runtimes }, file, target) {
  const [framework, runtime] = target.split(/\/(.*)/su);
  if (FRAMEWORK_WITH_PACKS.test(framework)) frameworks.add(framework);
  if (runtime === undefined) return;
  if (!RUNTIME.test(runtime)) throw new Error(`${file} names an invalid runtime`);
  runtimes.add(runtime);
}

function addPackage(packages, file, name, entry) {
  const { resolved, contentHash } = entry ?? {};
  if (!ID.test(name) || !VERSION.test(resolved) || !SHA512.test(contentHash)) {
    throw new Error(`${file} names an invalid package: an id, version or sha512 hash is wrong`);
  }
  const id = name.toLowerCase();
  const version = resolved.toLowerCase();
  const versions = packages.get(id) ?? new Map();
  if ((versions.get(version) ?? contentHash) !== contentHash) {
    throw new Error(`The lock files have two hashes for ${id} ${version}`);
  }
  packages.set(id, versions.set(version, contentHash));
}

function write(file) {
  const lockFiles = listLockFiles();
  if (lockFiles.length === 0) return;
  const { frameworks, runtimes, packages } = readLocks(lockFiles);
  const downloads = [...packages].map(([id, versions]) => {
    const exact = [...versions.keys()].map((version) => `[${version}]`).join(";");
    return `    <PackageDownload Include="${id}" Version="${exact}" />\n`;
  });
  fs.writeFileSync(
    file,
    `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <TargetFrameworks>${[...frameworks].join(";") || "net$(BundledNETCoreAppTargetFrameworkVersion)"}</TargetFrameworks>
    <RuntimeIdentifiers>${[...runtimes].join(";")}</RuntimeIdentifiers>
  </PropertyGroup>
  <ItemGroup>
${downloads.join("")}  </ItemGroup>
</Project>
`,
  );
}

function verify(folder) {
  for (const [id, versions] of readLocks(listLockFiles()).packages) {
    for (const [version, contentHash] of versions) {
      const metadata = path.join(folder, id, version, ".nupkg.metadata");
      if (JSON.parse(fs.readFileSync(metadata, "utf8")).contentHash !== contentHash) {
        throw new Error(`${id} ${version} does not match the hash in the lock file`);
      }
    }
  }
}

const [command, target] = process.argv.slice(2);
try {
  ({ write, verify })[command](target);
} catch (error) {
  process.stdout.write(error.message);
}
