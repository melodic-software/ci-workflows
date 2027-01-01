// @ts-check
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { ghRest } from "./merge-queue.mjs";

/** @import { Exec, ReadFile, Gh } from "./types.ts" */

const UNZIP_NO_MATCH = 11;

/** @param {Exec} exec @param {string} repo @param {number} artifactId */
const downloadArtifact = (exec, repo, artifactId) =>
  execFileSync("gh", ["api", `repos/${repo}/actions/artifacts/${artifactId}/zip`], {
    ...exec,
    maxBuffer: 32 * 1024 * 1024,
  });

/** @param {Exec} exec @param {() => Buffer} readZip @param {string} memberName */
function readZipMember(exec, readZip, memberName) {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "verdict-art-"));
  try {
    const zipPath = path.join(tmpDir, "artifact.zip");
    writeFileSync(zipPath, readZip());
    return execFileSync("unzip", ["-p", zipPath, memberName], {
      ...exec,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    });
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "status" in error &&
      error.status === UNZIP_NO_MATCH
    ) {
      return "";
    }
    throw error;
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

/** @param {Exec} exec @returns {ReadFile} */
function createArtifactReader(exec) {
  /** @type {{ repo: string, artifactId: number, zip: Buffer } | null} */
  let last = null;
  /** @param {string} repo @param {number} artifactId */
  const readZip = (repo, artifactId) => {
    if (last?.repo !== repo || last.artifactId !== artifactId) {
      last = { repo, artifactId, zip: downloadArtifact(exec, repo, artifactId) };
    }
    return last.zip;
  };
  return (repo, artifactId, memberName) =>
    readZipMember(exec, () => readZip(repo, artifactId), memberName);
}

/** @param {Exec} [exec] @returns {Gh} */
export function createGhClient(exec = {}) {
  return {
    rest: (endpoint, options) => ghRest(endpoint, options, exec),
    fetchArtifactFile: createArtifactReader(exec),
  };
}
