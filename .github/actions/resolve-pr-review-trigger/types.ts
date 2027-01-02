import type { ChangedFile, PullRequest } from "../automerge-dependabot/types.ts";
import type {
  Account,
  ActorIds,
  TriggerEvent,
  TriggerPull,
  WorkflowRun,
} from "../check-trusted-trigger/types.ts";

export type Request = (route: string, accept?: string) => Promise<Pick<Response, "json" | "text">>;
export type ReadAll = <Item extends object>(request: Request, route: string) => Promise<Item[]>;
export type Reader = { request: Request; repository: string };
export type RunReader = Reader & { workflowRun: WorkflowRun };
type Repository = Pick<Reader, "repository"> & { repositoryId: string };
export type BotBranch = { senderLogin: string; authorLogin: string; headRef: string };
export type Stop = { proceed: false; reason: string; accountId?: number | undefined };
type Proceed = {
  proceed: true;
  reason: string;
  prNumber: string;
  headSha: string;
  prAuthor?: string;
  headRef?: string;
  needsHeadLookup?: boolean;
  needsPullRequestCheck?: boolean;
};
export type Decision = Proceed | Stop;
export type ReviewPull = SyncRequest["pullRequest"] & {
  created_at: string;
  user: NonNullable<TriggerPull["user"]>;
  head: { repo: NonNullable<TriggerPull["head"]["repo"]> };
};

export interface Options extends Repository {
  eventName: string;
  ref: string;
  verifyProceed: string;
  inputPrNumber: string;
  inputHeadSha: string;
  allowWorkflowRun?: boolean;
  requireChecksForReady: boolean;
  isDependabotReviewEnabled: boolean;
  reviewStandardsSync?: boolean;
  trustedIds: ActorIds;
  trustedPeople: ReadonlySet<number>;
  payload: TriggerEvent & { pull_request?: ReviewPull };
  policyText: string;
  runId: number;
  hasPassedReview: () => boolean;
}
type ReviewRequest = Reader & Pick<Options, "payload" | "runId">;
export type DependabotPull = TriggerPull & PullRequest;
export type DependabotRequest = ReviewRequest &
  Pick<Options, "policyText" | "isDependabotReviewEnabled"> & {
    validate: (pr: TriggerPull) => Decision;
    now?: number;
  };
export type WorkflowRequest = ReviewRequest &
  Pick<Options, "repositoryId" | "trustedIds" | "trustedPeople">;
export type SyncRequest = Reader & {
  pullRequest: TriggerPull & { changed_files: number };
  files?: ChangedFile[];
};
export type HeadRequest = Reader & Pick<Proceed, "headSha">;
export type HeldPull = Reader & { prNumber: number };
export type ReleaseRequest = HeldPull & HeadRequest & Pick<Options, "trustedPeople">;
export type Candidate = Pick<Proceed, "headSha"> &
  Pick<Options, "runId"> & { allowFailedVerdict: boolean };

export type ValidateDispatch = (
  pr: TriggerPull | null,
  options: Repository & { prNumber: number | string; inputHeadSha?: string },
) => Decision;
export type DispatchInputs = Pick<
  Options,
  "ref" | "verifyProceed" | "inputPrNumber" | "inputHeadSha"
>;
export type PullPayload = Repository & { pr: TriggerPull; payload: TriggerEvent };
export type Routing = { eventName: string; sender: Account; author: Account };
export type GateArgs = { decision: Proceed; options: Options; request: Request };
export type Gates = Record<string, (params: GateArgs) => Decision | Promise<Decision>>;
export type RequestConfig = { apiUrl: string; token: string | undefined };
export type FetchPullRequest = (params: {
  request: Request;
  repository: string | undefined;
  prNumber: string;
}) => Promise<TriggerPull | null>;
export type ReadPolicyText = (
  eventName: string,
  payload: TriggerEvent,
  env: NodeJS.ProcessEnv,
  allowWorkflowRun: boolean,
) => string;
export type FinalDecision = (params: {
  decision: Proceed;
  request: Request;
  env: NodeJS.ProcessEnv;
}) => Promise<Decision>;
