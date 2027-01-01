import { WAITING_VERDICT } from "./review-wait.ts";

export function routeSpecVerifyOutcome(params: {
  readonly specMode: string | undefined;
  readonly specStatus: string;
  readonly verifyHold: boolean;
  readonly specReasons: readonly string[];
  readonly specDegradedReasons: readonly string[];
  readonly failureReasons: string[];
  readonly degradedReasons: string[];
  readonly advisoryReasons: string[];
}): { readonly blocking: boolean; readonly verifyHold: boolean; readonly specStatus: string } {
  const { specStatus, advisoryReasons } = params;
  const advise = (reasons: readonly string[]) =>
    advisoryReasons.push(...reasons.map((reason) => `${reason} (advisory: does not block)`));
  if ((params.specMode ?? "").trim() !== "advisory") {
    params.failureReasons.push(...params.specReasons);
    params.degradedReasons.push(...params.specDegradedReasons);
    return { blocking: true, verifyHold: params.verifyHold, specStatus };
  }
  if (specStatus === WAITING_VERDICT) {
    advise(["spec-verify did not run because of a usage or credit limit"]);
    return { blocking: false, verifyHold: false, specStatus: "skip" };
  }
  params.degradedReasons.push(...params.specDegradedReasons);
  if (specStatus === "fail" || specStatus === "hold") {
    advise(
      params.specReasons.length > 0 ? params.specReasons : [`spec-verify ended '${specStatus}'`],
    );
  }
  return { blocking: false, verifyHold: false, specStatus };
}
