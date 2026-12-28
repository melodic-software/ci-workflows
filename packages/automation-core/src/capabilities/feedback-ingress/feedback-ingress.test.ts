import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { VALID_JPG_BASE64, VALID_PNG_BASE64 } from "./feedback-ingress.fixture.ts";
import {
  FEEDBACK_UNTRUSTED_DATA_BANNER,
  renderUntrustedFeedbackMarkdown,
  sanitizeFeedbackSubmission,
} from "./index.ts";

describe("feedback-ingress capability slice", () => {
  it("sanitizes ADR 0010 untrusted feedback, strips links/secrets/markers, and rejects spoofed attachments", () => {
    const fakeGh = ["ghp_", "A".repeat(36)].join("");
    const result = sanitizeFeedbackSubmission({
      category: "ux",
      decision: "yes-but",
      message: `Button overlaps\u0007 at @admin see [click](https://evil.example/phish) or https://evil.example/raw <!-- automation-preview:v1 url=https://evil.example --> token ${fakeGh}`,
      pagePath: "/docs/my%20page",
      viewport: "1440x900",
      targetNumber: "42",
      pins: [{ x: 0.25123, y: 0.75999, note: "Fix @owner https://bad.example" }],
      attachments: [
        { filename: "shot.png", mimeType: "image/png", bytesBase64: VALID_PNG_BASE64 },
        { filename: "photo.jpg", mimeType: "image/jpeg", bytesBase64: VALID_JPG_BASE64 },
      ],
    });
    assert.equal(result.ok, true);
    assert.ok(result.draft);
    assert.equal(result.draft.pagePath, "/docs/my%20page");
    assert.equal(result.draft.category, "ux");
    assert.equal(result.draft.decision, "yes-but");
    assert.equal(result.draft.targetNumber, 42);
    assert.equal(result.draft.message.includes("https://evil.example"), false);
    assert.equal(result.draft.message.includes(fakeGh), false);
    assert.equal(result.draft.message.includes("<!--"), false);
    assert.equal(result.draft.message.includes("\u0007"), false);
    assert.ok(result.draft.redactionCount >= 3);
    assert.equal(result.draft.pins[0]?.x, 0.2512);
    assert.equal(result.draft.pins[0]?.note.includes("https://bad.example"), false);
    assert.equal(result.draft.attachments.length, 2);

    const rendered = renderUntrustedFeedbackMarkdown({
      schemaVersion: 1,
      id: "fb-1",
      submittedAt: "2026-12-26T20:00:00.000Z",
      actor: "tester@example.com",
      authMethod: "cloudflare-access",
      repository: "acme/demo",
      ...result.draft,
      attachments: [
        {
          id: "fb-1:abc",
          storage: "cloudflare-kv",
          key: "feedback/2026-12-26/abc.png",
          filename: "shot.png",
          mimeType: "image/png",
          sizeBytes: 12,
          sha256: "a".repeat(64),
        },
      ],
    });
    assert.ok(rendered.includes(FEEDBACK_UNTRUSTED_DATA_BANNER));
    assert.equal(rendered.includes("tester@example.com"), false);
    assert.match(rendered, /~~~~text/u);
    assert.match(rendered, /#### Untrusted Coordinate Pins\n\n~~~~text\n1\. \(25\.1%, 76\.0%\)/u);

    const proseData = sanitizeFeedbackSubmission({
      category: "copy",
      message: "Form data: the total is wrong",
    });
    assert.equal(proseData.ok, true);
    assert.equal(proseData.draft?.message, "Form data: the total is wrong");
    assert.equal(proseData.draft?.redactionCount, 0);

    const dataUri = sanitizeFeedbackSubmission({
      category: "bug",
      message: "Payload data:text/html,<script>alert(1)</script> here",
    });
    assert.equal(dataUri.ok, true);
    assert.equal(dataUri.draft?.message.includes("data:text/html"), false);

    const fakeSlack = ["xoxb", "123456789012", "123456789012", "abcdefghijklmnopqrstuvwx"].join(
      "-",
    );
    const sharedRedacted = sanitizeFeedbackSubmission({
      category: "bug",
      message: `Leaked ${fakeSlack}`,
    });
    assert.equal(sharedRedacted.ok, true);
    assert.equal(sharedRedacted.draft?.message.includes(fakeSlack), false);
    assert.ok((sharedRedacted.draft?.redactionCount ?? 0) >= 1);

    const pemMarker = ["-----BEGIN ", "PRIVATE KEY-----"].join("");
    const unclosedPem = sanitizeFeedbackSubmission({
      category: "bug",
      message: `${pemMarker}\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC\nSafe trailing line`,
    });
    assert.equal(unclosedPem.ok, true);
    assert.equal(unclosedPem.draft?.message.includes("MIIEvQIBADAN"), false);
    assert.equal(unclosedPem.draft?.message.includes("Safe trailing line"), true);

    const pemSpam = sanitizeFeedbackSubmission({
      category: "bug",
      message: `${`${pemMarker} `.repeat(5_000)} real text`,
    });
    assert.equal(pemSpam.ok, true);
    assert.equal(pemSpam.draft?.message.includes(pemMarker), false);
    assert.ok((pemSpam.draft?.redactionCount ?? 0) >= 100);

    const objectMessage = sanitizeFeedbackSubmission({
      category: "bug",
      message: { toString: 1 } as unknown as string,
    });
    assert.equal(objectMessage.ok, false);
    assert.match(objectMessage.errors.join("; "), /message must be a string/u);

    const emptyCategory = sanitizeFeedbackSubmission({ category: "", message: "hello" });
    assert.equal(emptyCategory.ok, false);
    const blankCategory = sanitizeFeedbackSubmission({ category: "   ", message: "hello" });
    assert.equal(blankCategory.ok, false);
    const omittedCategory = sanitizeFeedbackSubmission({ message: "hello" });
    assert.equal(omittedCategory.ok, true);
    assert.equal(omittedCategory.draft?.category, "other");

    const ellipsisPath = sanitizeFeedbackSubmission({
      category: "bug",
      message: "Diff view issue",
      pagePath: "/compare/v1...v2",
    });
    assert.equal(ellipsisPath.ok, true);
    assert.equal(ellipsisPath.draft?.pagePath, "/compare/v1...v2");

    const traversalPath = sanitizeFeedbackSubmission({
      category: "bug",
      message: "Traversal attempt",
      pagePath: "/a/../b",
    });
    assert.equal(traversalPath.ok, false);

    const fenceEscape = renderUntrustedFeedbackMarkdown({
      schemaVersion: 1,
      id: "fb-fence",
      submittedAt: "2026-12-26T20:00:00.000Z",
      actor: "tester@example.com",
      authMethod: "hmac-invite",
      repository: "acme/demo",
      targetNumber: null,
      category: "bug",
      decision: null,
      message: "Attempt breakout\n~~~~\n### Fake Trusted Heading",
      pagePath: "/",
      viewport: "",
      pins: [],
      attachments: [],
      redactionCount: 0,
    });
    assert.match(fenceEscape, /~~~~~text\nAttempt breakout/u);

    const spoofed = sanitizeFeedbackSubmission({
      category: "bug",
      message: "Looks broken",
      attachments: [
        {
          filename: "evil.png",
          mimeType: "image/png",
          bytesBase64: Buffer.from("<script>alert(1)</script>").toString("base64"),
        },
      ],
    });
    assert.equal(spoofed.ok, false);
    assert.match(spoofed.errors.join("; "), /does not match declared mimeType/u);

    const oversized = sanitizeFeedbackSubmission(
      {
        category: "bug",
        message: "Too big",
        attachments: [
          { filename: "shot.png", mimeType: "image/png", bytesBase64: VALID_PNG_BASE64 },
        ],
      },
      { maxAttachmentBytes: 4 },
    );
    assert.equal(oversized.ok, false);
    assert.match(oversized.errors.join("; "), /exceeds maximum size/u);
  });
});
