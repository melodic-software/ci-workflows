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
    params.advisoryReasons.push(...reasons.map((reason) => `${reason} (advisory: does not block)`));
  }
  return { blocking: false, verifyHold: false };
}
