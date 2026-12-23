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
