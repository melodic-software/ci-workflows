"use strict";

const OUTCOME_END = `          known-failure-class: \${{ steps.claude.outputs.lane-class }}
          handoff: \${{ steps.claude.outputs.handoff }}
`;

const leg = ({ job, name, secret, input, reason }) => ({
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
      find: `          selected: \${{ needs.check-key-credit.outputs.next-leg }}\n          key-off: \${{ vars.CLAUDE_API_KEYS_DISABLED == 'true' }}\n`,
      replace: `          reason: \${{ ${reason} }}\n`,
      count: 1,
    },
    {
      find: `          api-key: \${{ secrets.CLAUDE_API_KEY }}\n`,
      replace: `          ${input}: \${{ secrets.${secret} }}\n`,
      count: 1,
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
  workflow: ".github/workflows/intake-triage.yml",
  keyJob: "claude",
  legs: [
    leg({
      job: "triage-subscription",
      name: "subscription",
      secret: "CLAUDE_CODE_OAUTH_TOKEN",
      input: "subscription-token",
      reason:
        "needs.claude.outputs.next-reason || needs.check-key-credit.outputs.next-leg == 'subscription' && needs.check-key-credit.outputs.next-reason || 'no-key'",
    }),
    leg({
      job: "triage-fallback",
      name: "fallback",
      secret: "FALLBACK_CLAUDE_CODE_OAUTH_TOKEN",
      input: "fallback-token",
      reason: "needs.triage-subscription.outputs.next-reason",
    }),
  ],
};
