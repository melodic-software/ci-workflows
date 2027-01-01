import process from "node:process";

import { renderIssueBody } from "#automation-core/presentation";
import { readTextRules } from "#automation-core/text-rules";

const MAX_BODY_LENGTH = 60_000;
const MAX_LOCATIONS = 5;

function describeLink({ url, status, locations, more_locations: unlisted }) {
  const places = locations
    .slice(0, MAX_LOCATIONS)
    .map(({ path, line }) => `\`${path}\`${line ? ` line ${line}` : ""}`);
  const more = (unlisted ?? 0) + Math.max(0, locations.length - MAX_LOCATIONS);
  if (more > 0) places.push(`+${more} more locations`);
  return `- [ ] \`${url}\`, status ${status ?? "none"}: ${places.join(", ")}`;
}

function renderRollup({ marker, links, unlisted, runUrl, demotionUrl }) {
  const body = renderIssueBody(
    {
      goal: "Every link in this repository leads to a live source, so that readers can check what the text relies on.",
      acceptanceCriteria:
        "- [ ] Every URL listed below is removed, replaced with a live target, or, when its page is alive, ignored via `.lycheeignore` with dated evidence, so the weekly link check reports zero dead links.",
      text: [
        `The weekly online link check found these links dead in ${runUrl}. Each run rewrites this list.`,
        [
          ...links.map(describeLink),
          ...(unlisted > 0 ? [`- +${unlisted} more, see the run.`] : []),
        ].join("\n"),
        "The status is the code alone: the text the server sent is left out, since it is written outside the org and intake reads this body.",
        "Fix: point each listed place at a live source that holds the same fact, or remove the pointer. A page that is alive but refuses the checker gets an exact-URL `.lycheeignore` entry under a reason comment of at most 2 lines ending in a URL that records the dated evidence. Not a fix: ignoring a page that is gone or more than the exact URL, or closing this issue while a listed link is dead.",
        ...(demotionUrl
          ? [
              `When no live source is left, follow [the demotion path when a pointer later dies](${demotionUrl}): demote the pointer to a stamped record or an archived-snapshot citation; never re-expand it into a copy.`,
            ]
          : []),
      ].join("\n\n"),
    },
    issueRules,
  );
  return `${marker}\n\n${body}`;
}

const { LINKS, MORE, MARKER, RUN_URL, DEMOTION_PATH, STANDARDS_DIR } = process.env;
const { issue: issueRules } = readTextRules(STANDARDS_DIR);
const links = JSON.parse(LINKS);
const render = (kept) =>
  renderRollup({
    marker: MARKER,
    links: links.slice(0, kept),
    unlisted: Number(MORE) + links.length - kept,
    runUrl: RUN_URL,
    demotionUrl: DEMOTION_PATH,
  });
let kept = links.length;
while (kept > 0 && render(kept).length > MAX_BODY_LENGTH) kept -= 1;
process.stdout.write(render(kept));
