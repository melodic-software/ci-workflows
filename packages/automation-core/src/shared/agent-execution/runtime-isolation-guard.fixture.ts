import { bwrapWorks } from "./parity.fixture.ts";

const inCi = Boolean(process.env.CI);
const withBwrap = { skip: !bwrapWorks && !inCi && "bwrap unavailable on this host" };

export { bwrapWorks, inCi, withBwrap };
