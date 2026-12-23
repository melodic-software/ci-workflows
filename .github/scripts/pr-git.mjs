export const rawStatus = (meta) => meta.trim().split(/\s+/u).pop();

export const hasTwoPaths = (status) => /^[RC]/u.test(status);

function nextEntryOffset(combined, offset) {
  const metaEnd = combined.indexOf(0, offset);
  if (metaEnd === -1) return -1;
  const status = rawStatus(combined.subarray(offset, metaEnd).toString("utf8"));
  const path1End = combined.indexOf(0, metaEnd + 1);
  if (path1End === -1) return -1;
  if (!hasTwoPaths(status)) return path1End + 1;
  const path2End = combined.indexOf(0, path1End + 1);
  return path2End === -1 ? -1 : path2End + 1;
}

export function splitCombinedDiff(combined) {
  let offset = 0;
  while (offset < combined.length && combined[offset] === 0x3a) {
    const nextOffset = nextEntryOffset(combined, offset);
    if (nextOffset === -1) break;
    offset = nextOffset;
  }
  return {
    raw: combined.subarray(0, offset),
    numstat: combined.subarray(offset),
  };
}
