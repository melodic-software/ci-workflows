# Scan public repositories nightly instead of with CodeQL Default Setup

Every public repository should get CodeQL scanning at a cost that fits what it finds. GitHub's Default Setup scans each push to the default branch or a protected branch, and each pull request into one except those from forks. Those triggers cannot be changed, and each scan covers every language. We run CodeQL from one reusable workflow here instead, called on a nightly schedule. It scans only the languages whose files changed since their last scan, and each language again once its last scan is a week old. It scans a language when it cannot tell, and stands aside when API quota is low.

The reason is value for effort, measured in December 2026. The nightly scans used 26 runner minutes a night. Scanning only the changed languages of each pull request would use about 890 minutes a day, some 34 times as much, to show about seven alerts a night a few hours earlier. That figure and those below come from a model of three days of real pull requests and merges. Reading the open alerts found none that an outsider could use. Load, the first reason, no longer decides it: the [API quota per repository](https://docs.github.com/en/enterprise-cloud@latest/rest/using-the-rest-api/rate-limits-for-the-rest-api) is now 15,000 requests an hour on our plan, and the one morning we measured used at most 338 of the [500 jobs that may run at once](https://docs.github.com/en/enterprise-cloud@latest/actions/reference/limits).

Nightly is our judgment, not a consensus. [GitHub](https://docs.github.com/en/code-security/reference/code-scanning/workflow-configuration-options), [NIST SA-11(1)](https://raw.githubusercontent.com/usnistgov/oscal-content/main/nist.gov/SP800-53/rev5/json/NIST_SP-800-53_rev5_catalog.json), [Google](https://6826.csail.mit.edu/2020/papers/google-analysis-cacm.pdf) and [Facebook](https://discovery.ucl.ac.uk/id/eprint/10084236/1/O%27Hearn%20AAM%20scaling-static-analysis-at-facebook.pdf) favor results on the change itself. Google's nightly results went to a dashboard that "saw little use", and Facebook's fix rate rose from near zero to over 70 percent when results moved into code review. [OpenSSF](https://www.bestpractices.dev/en/criteria/0) only suggests a scan on every commit or at least daily, which nightly meets. We found no published comparison for CodeQL. The minutes on standard runners are [free in public repositories](https://docs.github.com/en/billing/concepts/product-billing/github-actions), so the 34-fold difference is not a bill.

## Considered options

- **Default Setup.** Tried twice. On `claude-code-plugins` on 2026-11-12, [the shared quota ran out three times](https://github.com/melodic-software/claude-code-plugins/blob/6503b7a30a148fa47bd6b6c2343cce5e4faba5f8/docs/adr/0099-keep-codeql-code-scanning-off.md) in under two and a half hours, with CodeQL using an estimated 23 to 40 percent of it. It was turned on for every public repository on 2026-12-19 and replaced by this workflow the next day. The reasons given then were noisy alerts and repeat scans of idle repositories, and its settings can fix only the noise. As it ran then, it would now use about 8,800 minutes a day.
- **Scan pull requests, changed languages only.** The best design if alerts must come before a merge. GitHub's faster [incremental scan](https://github.blog/changelog/2026-03-24-faster-incremental-analysis-with-codeql-in-pull-requests/) would help, but it does not cover workflow files, and it needs cache space that the largest repository does not have. The nightly scan would have to stay for a full view.
- **Scan in the merge queue, changed languages only.** About 490 minutes a day. A queue run has no pull request, so GitHub's incremental features do not work there, and changes merged without the queue would be missed.
- **No CodeQL.** The choice between those two trials. It left new code with no CodeQL analysis, and a scheduled scan avoids the load that caused it.
- **Scan private repositories too.** That needs paid GitHub Code Security licenses, and we keep that spending at zero.

## Consequences

- CodeQL reports a problem after it has merged, not on the pull request. Adding a pull request or push trigger to a caller brings back most of that cost.
- Leaving out unchanged languages saves little time, about 2 minutes a night in a replay of 30 nights. We do it to run only what a change needs.
- `CODEQL_OVERLAY_DATABASE_MODE: none` keeps the nightly scan from building a base database for incremental pull request scans. Nothing would use it, and the job may not write the cache that holds it. Moving to pull request scans means removing that setting and allowing the cache.
- A scan skipped for low quota still shows a green run, and the next automatic attempt is the following night.

## When to decide again

- **Scan pull requests** after one alert that an outsider could use, a defect that reached users before the night's scan, or more than about five confirmed defects a week. Try it in this repository first.
- **Use Default Setup** if GitHub lets it scan only some paths or only the changed languages.
- **Scan less than nightly** after 60 nights without a confirmed defect.
- **Cut load first** if the jobs running at once pass 450 of the 500.

The numbers five, 60 and 450 are judgment, not measurements.
