const patchFor = (filePath: string, hunk: string) =>
  `diff --git a/${filePath} b/${filePath}\n--- a/${filePath}\n+++ b/${filePath}\n${hunk}`;

const modifiedFile = (filename: string, oldBlob: string, newBlob: string) => ({
  filename,
  status: "M",
  oldMode: "100644",
  newMode: "100644",
  oldBlob,
  newBlob,
  additions: 1,
  deletions: 1,
});

export { modifiedFile, patchFor };
