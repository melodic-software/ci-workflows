// The runner reads "::name::" at the start of a line and "##[name]" anywhere in it as a command:
// https://github.com/actions/runner/blob/main/src/Runner.Common/ActionCommand.cs
export const withoutCommands = (text) =>
  text.replaceAll(/[\r\n]+/gu, " ").replaceAll("##[", "## [");

export const writeLog = (line) => process.stdout.write(`${withoutCommands(line)}\n`);

export const writeError = (line) => process.stderr.write(`${withoutCommands(line)}\n`);
