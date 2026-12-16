/**
 * C# literal, comment, and preprocessor masking for `cant-fail-csharp.ts`.
 * Zero filesystem, process, or network imports.
 */

const LITERAL_START_RE = /\/\/|\/\*|(?:@\$?|\$@)"|"{3,}|["']/gu;
const VERBATIM_REST_RE = /(?:[^"]+|"")*("?)/uy;
const STRING_REST_RE = /(?:[^"\\]+|\\.)*"?/uy;
const CHARACTER_REST_RE = /(?:[^'\\]+|\\.)*'?/uy;

/**
 * Blanks literals, comments and preprocessor lines, keeping every column. A
 * comment or string that spans lines is carried to the line where it ends.
 */
export function maskCsharpLines(lines: readonly string[]): readonly string[] {
  let open = "";
  return lines.map((line) => {
    if (open === "" && /^\s*#/u.test(line)) return "";
    let out = "";
    let col = 0;
    while (col < line.length) {
      let end = line.length;
      if (open === '"') {
        VERBATIM_REST_RE.lastIndex = col;
        if (VERBATIM_REST_RE.exec(line)?.[1]) {
          end = VERBATIM_REST_RE.lastIndex;
          open = "";
        }
      } else if (open !== "") {
        const close = line.indexOf(open, col);
        if (close !== -1) {
          end = close + open.length;
          open = "";
        }
      } else {
        LITERAL_START_RE.lastIndex = col;
        const start = LITERAL_START_RE.exec(line);
        if (start === null) return out + line.slice(col);
        out += line.slice(col, start.index);
        col = start.index;
        const token = start[0];
        if (token === '"' || token === "'") {
          const restRe = token === '"' ? STRING_REST_RE : CHARACTER_REST_RE;
          restRe.lastIndex = col + 1;
          restRe.exec(line);
          end = restRe.lastIndex;
        } else if (token !== "//") {
          end = col + token.length;
          if (token === "/*") open = "*/";
          else open = token.startsWith('"') ? token : '"';
        }
      }
      out += " ".repeat(end - col);
      col = end;
    }
    return out;
  });
}
