"use strict";

const path = require("node:path");

const nodeFolder = path.dirname(process.execPath);
const REAL_NPM = `env "PATH=${nodeFolder}:$PATH" '${nodeFolder}/npm'`;

const stopInsideItself = (name) => {
  const markInPath = `/inside-${name}-wrapper`;
  return `case ":$PATH:" in
*:${markInPath}:*)
  echo "The ${name} wrapper was called from within itself. Fix: let it call the real ${name}, not a shim." >&2
  exit 70 ;;
esac
export PATH="${markInPath}:$PATH"`;
};

module.exports = { REAL_NPM, stopInsideItself };
