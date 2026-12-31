import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const LOCK_ROOT = ".github/actions/run-automation-core/check-tools";

export const PIN_OF_LOCK = Object.freeze({
  "ast-grep": "ast-grep-static-analysis",
  biome: "biome-static-analysis",
  complexipy: "complexipy-static-analysis",
  gdtoolkit: "gdtoolkit-static-analysis",
  knip: "knip-static-analysis",
  pyright: "pyright",
  ruff: "ruff",
  tombi: "tombi-static-analysis",
  ty: "ty-static-analysis",
  yamllint: "yamllint-static-analysis",
});

function renewNpm(dir, version) {
  const file = path.join(dir, "package.json");
  const manifest = JSON.parse(fs.readFileSync(file, "utf8"));
  const [name] = Object.keys(manifest.dependencies);
  manifest.dependencies[name] = version;
  fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
  fs.rmSync(path.join(dir, "package-lock.json"), { force: true });
  const args = ["install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund"];
  execFileSync("npm", args, { cwd: dir, stdio: "inherit" });
}

function renewPython(dir, version) {
  const file = path.join(dir, "requirements.in");
  const [name] = fs.readFileSync(file, "utf8").split("==");
  fs.writeFileSync(file, `${name}==${version}\n`);
  const args = ["pip", "compile", "--no-config", "--universal", "--python-version", "3.11"];
  args.push("--upgrade", "--generate-hashes", "requirements.in", "-o", "requirements.txt");
  execFileSync("uv", args, { cwd: dir, stdio: ["ignore", "ignore", "inherit"] });
}

export function renewLocks(bumps) {
  for (const [lock, pin] of Object.entries(PIN_OF_LOCK)) {
    const bump = bumps.find((entry) => entry.name === pin);
    if (!bump) continue;
    const dir = path.join(LOCK_ROOT, lock);
    const renew = fs.existsSync(path.join(dir, "package.json")) ? renewNpm : renewPython;
    renew(dir, bump.version);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  renewLocks(JSON.parse(process.env.VERSION_BUMP_READY ?? "[]"));
}
