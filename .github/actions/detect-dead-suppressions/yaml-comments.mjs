import { stripComment } from "../resolve-zizmor-config/merge-config.mjs";

const BLOCK_SCALAR =
  /^(?<dashes>\s*(?:-\s+)*)(?<key>\S.*?:\s+)?(?:[&!]\S+\s+)*[|>](?:[-+]|(?<depth>[1-9]))*$/u;

function scalarOpenedBy(content) {
  const header = BLOCK_SCALAR.exec(content.trimEnd())?.groups;
  if (header === undefined) return undefined;
  const parentIndent =
    header.key === undefined ? header.dashes.lastIndexOf("-") : header.dashes.length;
  return header.depth === undefined
    ? { minIndent: parentIndent + 1, isIndentKnown: false }
    : { minIndent: parentIndent + Number(header.depth), isIndentKnown: true };
}

export function yamlCommentOffsets(text) {
  let scalar;
  return text.split("\n").map((line) => {
    const indent = line.search(/\S/u);
    if (indent === -1) return line.length;
    if (scalar !== undefined && indent >= scalar.minIndent) {
      if (!scalar.isIndentKnown) scalar = { minIndent: indent, isIndentKnown: true };
      return line.length;
    }
    const content = stripComment(line);
    scalar = scalarOpenedBy(content);
    return content.length;
  });
}
