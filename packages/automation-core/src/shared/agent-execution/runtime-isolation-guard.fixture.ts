import { assertBwrapRoBindAvailable } from "./index.ts";

let bwrapWorks = false;
try {
  assertBwrapRoBindAvailable();
  bwrapWorks = true;
} catch {
  bwrapWorks = false;
}

const inCi = Boolean(process.env.CI);
const withBwrap = { skip: !bwrapWorks && !inCi && "bwrap unavailable on this host" };

export { bwrapWorks, inCi, withBwrap };
