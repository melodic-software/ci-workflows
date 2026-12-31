import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { STANDARDS_ROOT } from "../../scripts/standards-checkout-fixture.cjs";
import { makeTemporaryDirectory } from "../../scripts/temporary-directories.cjs";
import { writeStandards } from "./git-fixture.mjs";
import { resolveBiomeInvocation } from "./tools/biome.mjs";

const LAYERS_FOLDER = path.join("components", "lefthook", "lib");
const NO_RULES = '{ "root": false }\n';

export function writeBiomeStandards(dir, { rules = NO_RULES, limits = NO_RULES } = {}) {
  writeStandards(dir, {
    "components/biome/biome.json": rules,
    "components/biome/biome-complexity.json": limits,
  });
  fs.cpSync(path.join(STANDARDS_ROOT, LAYERS_FOLDER), path.join(dir, LAYERS_FOLDER), {
    recursive: true,
  });
}

export function makeBiomeStandards(layers) {
  const dir = makeTemporaryDirectory("sa-biome-std-");
  writeBiomeStandards(dir, layers);
  return dir;
}

export function runPrintedBiomeFix({ dir, standardsDir, gitEnv }, { message }) {
  const [biome] = resolveBiomeInvocation(standardsDir, gitEnv).cmd;
  const [, fix] = /`(.*)`/u.exec(message) ?? [];
  execFileSync("bash", ["-ec", fix], {
    cwd: dir,
    env: {
      ...gitEnv,
      PATH: [path.dirname(biome), gitEnv.PATH].join(path.delimiter),
      STANDARDS_DIR: standardsDir,
    },
  });
}
