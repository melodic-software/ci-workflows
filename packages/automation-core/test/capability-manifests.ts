import { globSync, readFileSync } from "node:fs";
import path from "node:path";

interface CapabilityManifest {
  readonly capability: string;
  readonly stage: string;
  readonly allowedEffects: readonly string[];
}

export const readCapabilityManifests = (repoRoot: string) =>
  globSync("packages/automation-core/src/capabilities/**/*.manifest.json", { cwd: repoRoot })
    .sort()
    .map((manifestPath) => ({
      ...(JSON.parse(
        readFileSync(path.join(repoRoot, manifestPath), "utf8"),
      ) as CapabilityManifest),
      manifestPath,
      promptPath: manifestPath.replace(/\.manifest\.json$/u, ".md"),
    }));
