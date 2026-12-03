export declare const DOSSIER_COMMAND_LABELS: readonly string[];
export declare const DOSSIER_EVENT_LABELS: Readonly<{
  explore: string;
  research: string;
  prototype: string;
}>;
export declare const DOSSIER_DISJOINT_PATHS: Readonly<{
  explore: string;
  research: string;
  prototype: string;
}>;
export declare function planDossierPhases(params: {
  readonly commandLabel: string;
  readonly enabled: boolean;
  readonly dossierEnabled?: boolean;
  readonly branchPrefix?: string;
  readonly issueNumber: number;
}): {
  readonly enabled: boolean;
  readonly dossierBranch: string;
  readonly runExplore: boolean;
  readonly runResearch: boolean;
  readonly runPrototype: boolean;
  readonly chainPrototypeAfterExplore: boolean;
  readonly runPrune: boolean;
  readonly disjointOutputs: Readonly<Record<string, string>>;
};
export declare function transitionDossierLabels(params: {
  readonly commandLabel: string;
  readonly completedPhases: readonly ("explore" | "research" | "prototype")[];
  readonly existingRepoLabels: readonly string[];
}): {
  readonly labelsToAdd: readonly string[];
  readonly labelsToRemove: readonly string[];
};
export declare function planAtomicDossierPush(params: {
  readonly dossierBranch: string;
  readonly stagedPaths: readonly string[];
  readonly attempt: number;
  readonly maxAttempts?: number;
  readonly leaseConflict?: boolean;
}): {
  readonly action:
    | "noop"
    | "fetch-rebase-push"
    | "rebase-retry-lease"
    | "fail-closed";
  readonly shouldRetry: boolean;
  readonly exhausted: boolean;
  readonly pushStrategy: "force-with-lease";
  readonly dossierBranch: string;
};
export declare function planDossierCompensation(params: {
  readonly issueNumber: number;
  readonly dossierBranch: string;
  readonly branchPushed: boolean;
  readonly labelsAdded: readonly string[];
  readonly labelsRemoved: readonly string[];
  readonly trackerWriteError: string | null;
}): {
  readonly compensationRequired: boolean;
  readonly actions: readonly string[];
  readonly summary: string;
};
export declare function evaluateExistingFixPivot(params: {
  readonly exploreExistingFixDetected?: boolean;
  readonly researchExistingFixDetected?: boolean;
  readonly evidence?: readonly string[];
  readonly openPullRequests?: readonly {
    readonly number: number;
    readonly authorLogin: string;
    readonly isDraft?: boolean;
    readonly matchesIssue?: boolean;
  }[];
  readonly mergedCommits?: readonly {
    readonly sha: string;
    readonly subject: string;
    readonly matchesIssue?: boolean;
  }[];
}): {
  readonly shouldPivot: boolean;
  readonly mode: "verify-existing-fix" | "author-fix";
  readonly candidatePrNumber: number | null;
  readonly candidateCommitSha: string | null;
  readonly evidenceSources: readonly string[];
};
