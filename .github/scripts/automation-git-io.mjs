import process from "node:process";

/** Git environment that authenticates to `GITHUB_SERVER_URL` when `GH_TOKEN` is set. */
export function buildGitEnv(env) {
  const gitEnv = { ...process.env };
  if (env.GH_TOKEN && env.GITHUB_SERVER_URL) {
    const basic = Buffer.from(`x-access-token:${env.GH_TOKEN}`).toString(
      "base64",
    );
    process.stdout.write(`::add-mask::${basic}\n`);
    Object.assign(gitEnv, {
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: `http.${env.GITHUB_SERVER_URL}/.extraheader`,
      GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}`,
    });
  }
  return gitEnv;
}

function advanceDiffEntryOffset(combined, offset) {
  const metaEnd = combined.indexOf(0, offset);
  if (metaEnd === -1) return -1;
  const meta = combined.subarray(offset, metaEnd).toString("utf8");
  const status = (meta.trim().split(/\s+/u).pop() || "").trim();
  const path1End = combined.indexOf(0, metaEnd + 1);
  if (path1End === -1) return -1;
  if (!status.startsWith("R") && !status.startsWith("C")) {
    return path1End + 1;
  }
  const path2End = combined.indexOf(0, path1End + 1);
  return path2End === -1 ? -1 : path2End + 1;
}

/** Split `git diff --raw --numstat -z` output into its raw and numstat parts. */
export function splitCombinedDiff(combined) {
  let offset = 0;
  while (offset < combined.length && combined[offset] === 0x3a) {
    const nextOffset = advanceDiffEntryOffset(combined, offset);
    if (nextOffset === -1) break;
    offset = nextOffset;
  }
  return {
    raw: combined.subarray(0, offset),
    numstat: combined.subarray(offset),
  };
}
