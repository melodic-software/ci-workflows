"use strict";

const OUTCOME_END = `          known-failure-class: \${{ steps.chunks.outputs.lane-class || steps.claude.outputs.lane-class }}
          handoff: \${{ steps.chunks.outputs.handoff || steps.claude.outputs.handoff }}
`;

const leg = ({ job, name, secret, input, reason, standardsRef }) => ({
  job,
  substitutions: [
    {
      find: "          leg: key\n",
      replace: `          leg: ${name}\n`,
      count: 1,
    },
    {
      find: `          credential-set: \${{ secrets.CLAUDE_API_KEY != '' }}\n`,
      replace: `          credential-set: \${{ secrets.${secret} != '' }}\n`,
      count: 1,
    },
    {
      find: `          key-off: \${{ vars.CLAUDE_API_KEYS_DISABLED == 'true' || vars.REVIEWS_KEY_EXHAUSTED == 'true' }}\n`,
      replace: `          reason: \${{ ${reason} }}\n`,
      count: 1,
    },
    {
      find: "          ref: main\n",
      replace: `          ref: \${{ ${standardsRef} || 'main' }}\n`,
      count: 1,
    },
    {
      find: `          api-key: \${{ secrets.CLAUDE_API_KEY }}\n`,
      replace: `          ${input}: \${{ secrets.${secret} }}\n`,
      count: 2,
    },
    {
      find: OUTCOME_END,
      replace: `${OUTCOME_END}          fallback-reason: \${{ steps.credential.outputs.fallback-reason }}
`,
      count: 1,
    },
  ],
});

module.exports = {
  workflow: ".github/workflows/pr-review-cli.yml",
  keyJob: "review-key",
  legs: [
    leg({
      job: "review-subscription",
      name: "subscription",
      secret: "CLAUDE_CODE_OAUTH_TOKEN",
      input: "subscription-token",
      standardsRef: "needs.review-key.outputs.standards-sha",
      reason:
        "needs.review-key.outputs.next-reason || needs.check-key-credit.outputs.next-reason || needs.check-key-credit.result == 'skipped' && 'no-key' || ''",
    }),
    leg({
      job: "review-fallback",
      name: "fallback",
      secret: "FALLBACK_CLAUDE_CODE_OAUTH_TOKEN",
      input: "fallback-token",
      standardsRef:
        "needs.review-subscription.outputs.standards-sha || needs.review-key.outputs.standards-sha",
      reason: "needs.review-subscription.outputs.next-reason",
    }),
  ],
};
