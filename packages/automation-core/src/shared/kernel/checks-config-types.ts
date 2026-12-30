import type { StaticAnalysisToolSetting } from "./static-analysis-tools.ts";

export type StaticAnalysisMode = "auto" | "enforcing" | "advisory";

export interface StaticAnalysisExclusion {
  readonly glob: string;
  readonly rule?: string | undefined;
  readonly reason: string;
}

export interface StaticAnalysisToolConfig {
  readonly enabled?: boolean | undefined;
  readonly reason?: string | undefined;
  readonly mode?: StaticAnalysisMode | undefined;
  readonly includePlugins?: boolean | undefined;
  readonly exclude?: readonly StaticAnalysisExclusion[] | undefined;
}

export interface StaticAnalysisChecksConfig {
  readonly mode?: StaticAnalysisMode | undefined;
  readonly tools?: Readonly<Record<string, StaticAnalysisToolConfig>> | undefined;
}

export type StringOrStringArray = string | readonly string[];

type StaticAnalysisToolSwitches = {
  readonly [Setting in StaticAnalysisToolSetting]?: boolean | undefined;
};

type StaticAnalysisToolModes = {
  readonly [Setting in StaticAnalysisToolSetting as `${Setting}Mode`]?:
    | StaticAnalysisMode
    | undefined;
};

export interface RunChecksConfig extends StaticAnalysisToolSwitches, StaticAnalysisToolModes {
  readonly typos?: boolean | undefined;
  readonly typosExclude?: string | undefined;
  readonly typosPaths?: string | undefined;
  readonly gitleaks?: boolean | undefined;
  readonly editorconfig?: boolean | undefined;
  readonly editorconfigExclude?: string | undefined;
  readonly markdown?: boolean | undefined;
  readonly markdownGlobs?: StringOrStringArray | undefined;
  readonly markdownExtraGlobs?: StringOrStringArray | undefined;
  readonly shellcheck?: boolean | undefined;
  readonly shellGlobs?: StringOrStringArray | undefined;
  readonly shellExtraExcludeCodes?: string | undefined;
  readonly actionlint?: boolean | undefined;
  readonly execBit?: boolean | undefined;
  readonly machineSpecificPaths?: boolean | undefined;
  readonly machineSpecificPathsExclude?: string | undefined;
  readonly eolRenormalize?: boolean | undefined;
  readonly commentHygiene?: boolean | undefined;
  readonly commentHygieneExclude?: string | undefined;
  readonly commentLint?: boolean | undefined;
  readonly lycheeOffline?: boolean | undefined;
  readonly lycheeOfflineExclude?: string | undefined;
  readonly maxFileLinesMode?: Exclude<StaticAnalysisMode, "advisory"> | undefined;
  readonly policyRatchets?: boolean | undefined;
  readonly workflowPolicies?: "advisory" | "enforcing" | undefined;
  readonly policyRatchetsMode?: StaticAnalysisMode | undefined;
  readonly biomeIncludePlugins?: boolean | undefined;
  readonly tsc?: boolean | undefined;
  readonly pyright?: boolean | undefined;
  readonly shfmt?: boolean | undefined;
  readonly psscriptanalyzer?: boolean | undefined;
  readonly dotnetFormat?: boolean | undefined;
  readonly goTest?: boolean | undefined;
  readonly commentLintScope?: "diff" | "repo" | undefined;
  readonly commentLintMaxFindings?: string | number | undefined;
}

export type CodeqlLanguage = "actions" | "csharp" | "go" | "javascript-typescript" | "python";

export interface CodeqlChecksConfig {
  readonly languages?: readonly CodeqlLanguage[] | undefined;
  readonly minRateLimitRemaining?: number | undefined;
  readonly maxAgeDays?: number | undefined;
}

export type PrContractDraftPolicy = "allow" | "refuse";
export type PrContractTitleMode = "enforce" | "off";
export type PrContractLinkageMode = "advisory" | "enforce" | "off";

export interface PrContractChecksConfig {
  readonly draft?: PrContractDraftPolicy | undefined;
  readonly exemptAuthors?: readonly string[] | undefined;
  readonly enforceHoldLabel?: boolean | undefined;
  readonly allowForks?: boolean | undefined;
  readonly holdLabel?: string | undefined;
  readonly titleMode?: PrContractTitleMode | undefined;
  readonly types?: readonly string[] | undefined;
  readonly requireScope?: boolean | undefined;
  readonly doNotMergeLabel?: string | undefined;
  readonly linkageMode?: PrContractLinkageMode | undefined;
  readonly issueRefPattern?: string | undefined;
  readonly rateLimitWaitSeconds?: number | undefined;
}
