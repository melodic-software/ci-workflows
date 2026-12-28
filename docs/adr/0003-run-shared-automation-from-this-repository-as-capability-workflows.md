# Run shared automation from this repository, one workflow per capability

Issue and pull request automation grew up inside [`claude-code-plugins`](https://github.com/melodic-software/claude-code-plugins), a public plugin marketplace. Automation in other repositories then depended on workflow and policy files on that marketplace's `main` branch. The shared automation now lives here: each capability, such as reviewing or unblocking a pull request, is one reusable workflow backed by `packages/automation-core`. A repository adds thin callers and its own `automation.json`, so it does not depend on files on the marketplace's `main` branch.

## Considered options

- **Keep the workflows and grant files in `claude-code-plugins`.** The earlier home. It tied every caller to a repository whose job is publishing plugins.
- **Give every small activity its own workflow, with a model job and a report job.** The earlier shape. Unblocking a pull request alone took eleven workflows, and each new activity added more to maintain.

## Consequences

- Callers depend on workflow paths and inputs here, so renaming or removing one needs a coordinated change in every calling repository.
- The logs here are public, so the checks for callers read no private repository. `check-workflow-call-surface.cjs` reads the public callers. For private ones it uses the contract lists (`approvedReusableWorkflowContracts`, `approvedActionContracts`) in `components/runner-policy/policy.json` of `melodic-software/standards`; the runner policy fails a private call that they do not cover. `check-caller-settings.ts` reads public settings only. Not covered: private settings, `options-json` keys, behavior changes, and three cases only a private repository can have: an input that some callers leave out becomes required, a workflow output goes, or a call was merged past a failed check.
- `claude-code-plugins` keeps the lanes that work on its own plugins, such as plugin evals and applying Claude Code changelogs.
- Transcript upload, where a repository turns it on, still fetches one credential scanner from `claude-code-plugins`, pinned by commit and checksum.
