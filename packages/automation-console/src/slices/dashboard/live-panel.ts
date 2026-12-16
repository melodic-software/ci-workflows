/**
 * Pure zero-I/O HTML containers for the live SSE event stream, run-artifact inspector drawer,
 * and local Human-in-the-Loop (HIL) dispatch/signal controls. Wired progressively by `/app.js`.
 */

import { escapeHtml as esc } from "./section-renderers.ts";

export function renderLiveConsoleSection(repos: readonly string[]): string {
  const repoOptions = repos
    .map((repo) => `<option value="${esc(repo)}">${esc(repo)}</option>`)
    .join("");

  return `<section id="live-console" class="block live-console" data-section="live-console" aria-labelledby="live-console-heading">
  <div class="between">
    <h2 id="live-console-heading">Live Execution Stream &amp; HIL Controls</h2>
    <span id="sse-status" class="live-badge neutral" role="status">Connecting to /api/events...</span>
  </div>
  <div class="live-grid">
    <div class="live-card">
      <div class="between">
        <h3>Stage Transitions</h3>
        <button type="button" id="refresh-runs-btn">Refresh runs</button>
      </div>
      <div id="live-events-list" class="live-events" aria-live="polite">
        <p class="note">Waiting for live lifecycle events...</p>
      </div>
    </div>
    <div class="live-card">
      <h3>Discovered Runs</h3>
      <div id="runs-list" class="live-events">
        <p class="note">Loading runs from /api/runs...</p>
      </div>
    </div>
  </div>
  <div id="run-inspector-drawer" class="live-card inspector-drawer" hidden>
    <div class="between">
      <h3 id="inspector-title">Run Inspector</h3>
      <button type="button" id="inspector-close-btn">Close</button>
    </div>
    <div id="inspector-meta" class="note"></div>
    <div id="inspector-body" class="inspector-body"></div>
  </div>
  <div id="hil-controls" class="live-card hil-panel" data-hil-panel>
    <div class="between">
      <h3>Human-in-the-Loop Controls</h3>
      <span id="hil-session-status" class="note">Checking local session capabilities...</span>
    </div>
    <div class="hil-grid">
      <div class="hil-group">
        <h4>Dispatch Workflow</h4>
        <div class="hil-row">
          <label>Repository<select id="hil-dispatch-repo">${repoOptions}</select></label>
          <label>Workflow<select id="hil-dispatch-workflow"></select></label>
          <label>Ref<input id="hil-dispatch-ref" type="text" value="main" maxlength="128"></label>
          <label>Issue #<input id="hil-dispatch-issue" type="number" min="1" placeholder="optional"></label>
          <label>PR #<input id="hil-dispatch-pr" type="number" min="1" placeholder="optional"></label>
        </div>
        <div class="hil-actions">
          <button type="button" id="hil-dispatch-btn" disabled>Dispatch workflow</button>
        </div>
      </div>
      <div class="hil-group">
        <h4>Apply or Remove Signal Label</h4>
        <div class="hil-row">
          <label>Repository<select id="hil-signal-repo">${repoOptions}</select></label>
          <label>Target<select id="hil-signal-kind"><option value="issue">Issue</option><option value="pull_request">Pull request</option></select></label>
          <label>Number<input id="hil-signal-number" type="number" min="1" placeholder="e.g. 42"></label>
          <label>Action<select id="hil-signal-action"><option value="add-label">Add label</option><option value="remove-label">Remove label</option></select></label>
          <label>Label<select id="hil-signal-label"></select></label>
        </div>
        <div class="hil-actions">
          <button type="button" id="hil-signal-btn" disabled>Send signal</button>
        </div>
      </div>
    </div>
    <div id="hil-feedback" class="note" role="status" aria-live="polite"></div>
  </div>
</section>`;
}
