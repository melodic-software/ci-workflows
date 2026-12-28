import type {
  CommitStatusPublicationReceipt,
  CommitStatusPublicationRequest,
  CommitStatusPublisher,
  ReviewStageVerdictsInput,
} from "./index.ts";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const SHA_MG = "c".repeat(40);

const PASSING_STAGES: ReviewStageVerdictsInput = {
  code: { verdict: "pass", provenance: "claude-code" },
  security: { verdict: "pass", provenance: "claude-code" },
  spec: { verdict: "skip", skipKind: "stage-disabled", blocking: false },
};

function createRecordingPublisher() {
  const requests: CommitStatusPublicationRequest[] = [];
  const publisher: CommitStatusPublisher = {
    async publishStatus(request) {
      requests.push(request);
      return {
        published: true,
        sha: request.sha,
        state: request.state,
        context: request.context,
        id: `status-${requests.length}`,
      } satisfies CommitStatusPublicationReceipt;
    },
  };
  return { publisher, requests };
}

export { createRecordingPublisher, PASSING_STAGES, SHA_A, SHA_B, SHA_MG };
