import { sanitizeInlineText } from "#shared/presentation/index.ts";

import {
  FEEDBACK_MARKER_PREFIX,
  FEEDBACK_UNTRUSTED_DATA_BANNER,
  type SanitizedFeedbackRecord,
} from "./feedback-contract.ts";

function computeSafeTildeFence(text: string): string {
  let maxRun = 3;
  for (const match of text.matchAll(/~+/gu)) {
    if (match[0].length > maxRun) {
      maxRun = match[0].length;
    }
  }
  return "~".repeat(maxRun + 1);
}

export function renderUntrustedFeedbackMarkdown(record: SanitizedFeedbackRecord): string {
  const safeId = sanitizeInlineText(record.id);
  const safeActor = sanitizeInlineText(record.actor);
  const safePath = sanitizeInlineText(record.pagePath);
  const safeViewport = sanitizeInlineText(record.viewport);
  const fence = computeSafeTildeFence(record.message);
  const lines = [
    `${FEEDBACK_MARKER_PREFIX} id=${safeId} category=${record.category} auth=${record.authMethod} -->`,
    "> [!CAUTION]",
    `> ${FEEDBACK_UNTRUSTED_DATA_BANNER}`,
    "",
    "### Reviewer Feedback",
    "",
    `- **Category:** \`${record.category}\``,
    `- **Submitted By:** \`${safeActor}\` (\`${record.authMethod}\`)`,
    `- **Page Path:** \`${safePath}\``,
  ];
  if (record.decision !== null) {
    lines.push(`- **Decision:** \`${record.decision}\``);
  }
  if (safeViewport !== "") {
    lines.push(`- **Viewport:** \`${safeViewport}\``);
  }
  if (record.redactionCount > 0) {
    lines.push(`- **Sanitizer Redactions:** \`${record.redactionCount}\``);
  }
  lines.push("", "#### Untrusted Feedback Payload", "", `${fence}text`, record.message, fence);

  if (record.pins.length > 0) {
    lines.push("", "#### Coordinate Pins", "");
    for (let i = 0; i < record.pins.length; i += 1) {
      const pin = record.pins[i];
      if (!pin) continue;
      const pctX = (pin.x * 100).toFixed(1);
      const pctY = (pin.y * 100).toFixed(1);
      lines.push(`${i + 1}. \`(${pctX}%, ${pctY}%)\` — ${pin.note || "(no note)"}`);
    }
  }

  if (record.attachments.length > 0) {
    lines.push("", "#### Attachments (Stored Out-of-Band)", "");
    for (const att of record.attachments) {
      lines.push(
        `- \`${sanitizeInlineText(att.filename)}\` (\`${att.mimeType}\`, ${att.sizeBytes} bytes, store: \`${sanitizeInlineText(att.storage)}\`, key: \`${sanitizeInlineText(att.key)}\`, sha256: \`${att.sha256.slice(0, 12)}\`)`,
      );
    }
  }
  return `${lines.join("\n")}\n`;
}
