import { bwrapWorks } from "./parity.fixture.ts";

const isCheckRun = Boolean(process.env.CI && process.env.GITHUB_RUN_ID);
const withBwrap = { skip: !bwrapWorks && !isCheckRun && "bwrap unavailable on this host" };

export { bwrapWorks, isCheckRun, withBwrap };
