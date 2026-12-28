export const everyFinding = () => true;

export const describeFormatFix = (finding, command) => ({
  ...finding,
  message: `The file is not formatted. Fix: run \`${command}\`. Not a fix: leaving the file out of the check.`,
});

export const withoutRepeats = (findings, known) =>
  findings.filter(
    ({ file, code }) => !known.some((other) => other.file === file && other.code === code),
  );
