import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

import { queryPullRequestState } from "./merge-group-exit.mjs";
import { ghGraphql, ghRest } from "./merge-queue.mjs";

const MERGE_QUEUE_QUERY = `query($o: String!, $r: String!, $b: String!) {
  repository(owner: $o, name: $r) {
    mergeQueue(branch: $b) {
      entries(first: 100) {
        totalCount
        nodes {
          position
          pullRequest {
            number
          }
        }
      }
    }
  }
}`;

const UNZIP_NO_MATCH = 11;

const downloadArtifact = (exec, repo, artifactId) =>
  execFileSync("gh", ["api", `repos/${repo}/actions/artifacts/${artifactId}/zip`], {
    ...exec,
    maxBuffer: 32 * 1024 * 1024,
  });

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
    if (error.status === UNZIP_NO_MATCH) return "";
    throw error;
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

function createArtifactReader(exec) {
  let last = null;
  const readZip = (repo, artifactId) => {
    if (last?.repo !== repo || last.artifactId !== artifactId) {
      last = { repo, artifactId, zip: downloadArtifact(exec, repo, artifactId) };
    }
    return last.zip;
  };
  return (repo, artifactId, memberName) =>
    readZipMember(exec, () => readZip(repo, artifactId), memberName);
}

/** `exec` holds extra options for each read, such as another token or a quiet stderr. */
export function createGhClient(exec = {}) {
  const fetchArtifactFile = createArtifactReader(exec);
  return {
    rest: (endpoint, options) => ghRest(endpoint, options, exec),
    queryMergeQueue: (vars) => ghGraphql(MERGE_QUEUE_QUERY, vars),
    queryPullRequestState,
    fetchArtifactFile,
    readArtifactFile(...file) {
      try {
        return fetchArtifactFile(...file);
      } catch {
        return "";
      }
    },
    now() {
      return Date.now();
    },
    logNotice(message) {
      process.stderr.write(`${message}\n`);
    },
    createEventSubscription({ resourceUrl, events }) {
      const out = execFileSync(
        "gh",
        [
          "event",
          "subscription",
          "create",
          "--resource",
          resourceUrl,
          "--event",
          events.join(","),
          "--json",
          "id",
          "--jq",
          ".id",
        ],
        {
          encoding: "utf8",
          maxBuffer: 4 * 1024 * 1024,
        },
      );
      return out.trim();
    },
    listenEvent({ subscriptionId, timeoutSeconds }) {
      const bounded = Math.max(1, Math.ceil(timeoutSeconds));
      const res = spawnSync(
        "gh",
        [
          "event",
          "listen",
          "--subscription",
          subscriptionId,
          "--count",
          "1",
          "--timeout",
          `${bounded}s`,
        ],
        {
          encoding: "utf8",
          maxBuffer: 4 * 1024 * 1024,
        },
      );
      if (res.error) throw res.error;
      if (res.status === 0) {
        return { status: "event", output: (res.stdout ?? "").trim() };
      }
      if (res.status === 8) {
        return { status: "timeout", output: "" };
      }
      const detail =
        (res.stderr ?? "").trim() || (res.stdout ?? "").trim() || `exit ${String(res.status)}`;
      throw new Error(`gh event listen failed (${detail})`);
    },
    deleteEventSubscription(subscriptionId) {
      execFileSync("gh", ["event", "subscription", "delete", subscriptionId], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
    },
    sleep(seconds) {
      if (seconds > 0) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, seconds * 1000);
      }
    },
  };
}
