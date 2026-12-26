import { evaluateAiReviewStatus } from "./evaluate.ts";
import type {
  AiReviewStatusConfig,
  AiReviewStatusExecutionResult,
  CommitStatusPublicationReceipt,
  CommitStatusPublicationRequest,
  CommitStatusPublisher,
  EvaluateAiReviewStatusInput,
} from "./types.ts";

export interface PublishAiReviewStatusParams {
  readonly input: EvaluateAiReviewStatusInput;
  readonly config?: AiReviewStatusConfig | undefined;
  readonly publisher: CommitStatusPublisher;
  readonly dryRun?: boolean | undefined;
}

export async function publishAiReviewStatus(
  params: PublishAiReviewStatusParams,
): Promise<AiReviewStatusExecutionResult> {
  const decision = evaluateAiReviewStatus(params.input, params.config);

  if (decision.action === "skip" || decision.state === null || params.dryRun) {
    return Object.freeze({
      decision,
      receipts: Object.freeze([]),
    });
  }

  const receipts: CommitStatusPublicationReceipt[] = [];
  for (const target of decision.targets) {
    const request: CommitStatusPublicationRequest = Object.freeze({
      sha: target.sha,
      state: decision.state,
      context: decision.context,
      description: decision.description,
      ...(decision.targetUrl === undefined ? {} : { targetUrl: decision.targetUrl }),
    });
    const receipt = await params.publisher.publishStatus(request);
    receipts.push(Object.freeze({ ...receipt }));
  }

  return Object.freeze({
    decision,
    receipts: Object.freeze(receipts),
  });
}
