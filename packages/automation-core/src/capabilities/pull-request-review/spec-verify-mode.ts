/**
 * Routes a reduced spec-verify outcome by the stage's configured mode. Only the exact mode
 * `advisory` keeps a spec fail or hold out of the pipeline outcome; any other value, an empty
 * one included, blocks. factory-core and automation-core must not import each other, so each
 * has a copy of this file. `.github/scripts/spec-verify-mode.test.cjs` fails when the copies differ.
 */

export function routeSpecVerifyOutcome(params: {
  readonly specMode: string | undefined;
  readonly specStatus: string;
  readonly verifyHold: boolean;
  readonly specReasons: readonly string[];
  readonly failureReasons: string[];
  readonly advisoryReasons: string[];
}): { readonly blocking: boolean; readonly verifyHold: boolean } {
  if ((params.specMode ?? "").trim() !== "advisory") {
    params.failureReasons.push(...params.specReasons);
    return { blocking: true, verifyHold: params.verifyHold };
  }
  if (params.specStatus === "fail" || params.specStatus === "hold") {
    const reasons =
      params.specReasons.length > 0
        ? params.specReasons
        : [`spec-verify ended '${params.specStatus}'`];
    params.advisoryReasons.push(
      ...reasons.map((reason) => `${reason} (advisory: does not block)`),
    );
  }
  return { blocking: false, verifyHold: false };
}
