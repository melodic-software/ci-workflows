import fs from "node:fs";
import path from "node:path";

export function applyEdit(text, { path: file, find, replace }) {
  const parts = text.split(find);
  if (parts.length !== 2) {
    throw new Error(
      `${file} holds the text to replace ${parts.length - 1} times, not once: ${find}`,
    );
  }
  return parts.join(replace);
}

export function withTree(commitText, tree) {
  const end = commitText.indexOf("\n\n");
  const header = commitText
    .slice(0, end)
    .replace(/^tree .*$/mu, `tree ${tree}`)
    .replace(/\ngpgsig(?:-sha256)? .*(?:\n .*)*/gu, "");
  return `${header}${commitText.slice(end)}`;
}

export async function plantFault(git, { cwd, headSha, edits, scratchDir }) {
  const env = { GIT_INDEX_FILE: path.join(scratchDir, "fault-index") };
  const objectFile = path.join(scratchDir, "fault-object");
  const read = async (...args) => (await git(args, { cwd, env })).toString();
  const store = async (type, text) => {
    fs.writeFileSync(objectFile, text);
    return (await read("hash-object", "-t", type, "-w", "--no-filters", objectFile)).trim();
  };
  await read("read-tree", headSha);
  for (const edit of edits) {
    const [mode] = (await read("ls-files", "--stage", "--", edit.path)).split(" ");
    const blob = await store("blob", applyEdit(await read("show", `:${edit.path}`), edit));
    await read("update-index", "--cacheinfo", `${mode},${blob},${edit.path}`);
  }
  const tree = (await read("write-tree")).trim();
  const commit = await store("commit", withTree(await read("cat-file", "commit", headSha), tree));
  fs.appendFileSync(path.join(cwd, ".git/shallow"), `${commit}\n`);
  return commit;
}
