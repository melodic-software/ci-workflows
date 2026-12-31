import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export const lockOf = ({ file, source }) =>
  path.posix.join(path.posix.dirname(file), `${source.package}-requirements.txt`);

const COMPILE =
  "pip compile --quiet --no-config --no-header --no-annotate --universal --python-version 3.11 --only-binary :all: --generate-hashes - --output-file".split(
    " ",
  );

for (const { version, tool } of JSON.parse(process.env.VERSION_BUMP_READY ?? "[]")) {
  if (tool.source?.type !== "pypi" || !fs.existsSync(lockOf(tool))) continue;
  execFileSync("uv", [...COMPILE, lockOf(tool), "--upgrade"], {
    input: `${tool.source.package}==${version}\n`,
    stdio: ["pipe", "ignore", "inherit"],
  });
}
