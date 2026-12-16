/**
 * Browser client script served at `GET /app.js` for the live loopback console.
 * Subscribes to `/api/events` via EventSource, inspects `/api/runs` transcripts & results,
 * validates `https://` GitHub deep links, and drives authenticated HIL controls via `/api/session`.
 */

export const CONSOLE_CLIENT_SCRIPT = `(function () {
  "use strict";
  var MAX_EVENTS = 50;
  var LIFECYCLE_EVENTS = [
    "stage.queued",
    "stage.started",
    "stage.progressed",
    "stage.completed",
    "stage.failed",
    "human.action_required",
    "signal.applied",
    "signal.removed"
  ];
  var sessionToken = "";
  var sessionCaps = { dispatch: false, signal: false };

  function byId(id) { return document.getElementById(id); }
  function clearNode(node) { while (node.firstChild) node.removeChild(node.firstChild); }
  function makeEl(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = String(text);
    return node;
  }
  function safeHttpsUrl(raw) {
    if (typeof raw !== "string") return null;
    var trimmed = raw.trim();
    if (!trimmed) return null;
    try {
      var parsed = new URL(trimmed);
      return parsed.protocol === "https:" ? parsed.href : null;
    } catch (_) {
      return null;
    }
  }
  function appendDeepLink(container, label, url) {
    var safe = safeHttpsUrl(url);
    if (!safe) return;
    var a = makeEl("a", "action-link", label || safe);
    a.href = safe;
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    container.appendChild(a);
  }
  function setOptions(selectEl, items) {
    if (!selectEl || !Array.isArray(items) || items.length === 0) return;
    var prev = selectEl.value;
    clearNode(selectEl);
    for (var i = 0; i < items.length; i += 1) {
      var opt = makeEl("option", "", items[i]);
      opt.value = String(items[i]);
      selectEl.appendChild(opt);
    }
    if (prev && items.indexOf(prev) >= 0) selectEl.value = prev;
  }
  function showInspector(titleText, metaText, renderFn) {
    var drawer = byId("run-inspector-drawer");
    var title = byId("inspector-title");
    var meta = byId("inspector-meta");
    var body = byId("inspector-body");
    if (!drawer || !title || !meta || !body) return;
    title.textContent = titleText;
    meta.textContent = metaText;
    clearNode(body);
    renderFn(body);
    drawer.hidden = false;
  }
  function inspectRun(runId, mode) {
    var path = "/api/runs/" + encodeURIComponent(runId) + "/" + (mode === "result" ? "result" : "transcript");
    fetch(path, { credentials: "same-origin" })
      .then(function (res) {
        return res.json().then(function (data) { return { ok: res.ok, status: res.status, data: data }; });
      })
      .then(function (resp) {
        if (!resp.ok) {
          showInspector("Run " + runId, "HTTP " + resp.status, function (body) {
            body.appendChild(makeEl("p", "", (resp.data && resp.data.error) || "Failed to load run details"));
          });
          return;
        }
        if (mode === "result") {
          showInspector("Run Result: " + runId, "run-result.v1.json", function (body) {
            var resObj = resp.data && resp.data.result;
            if (resObj && typeof resObj === "object") {
              var links = makeEl("div", "live-links");
              if (resObj.workItemRef && resObj.workItemRef.url) appendDeepLink(links, "Work Item", resObj.workItemRef.url);
              if (resObj.changeRef && resObj.changeRef.url) appendDeepLink(links, "Change / PR", resObj.changeRef.url);
              if (links.childNodes.length > 0) body.appendChild(links);
              body.appendChild(makeEl("pre", "", JSON.stringify(resObj, null, 2)));
            } else {
              body.appendChild(makeEl("p", "", "No run-result payload recorded yet."));
            }
          });
          return;
        }
        var lines = (resp.data && Array.isArray(resp.data.transcript)) ? resp.data.transcript : [];
        var note = resp.data && resp.data.truncated ? "Truncated transcript preview" : lines.length + " lines";
        showInspector("Transcript: " + runId, note, function (body) {
          if (lines.length === 0) {
            body.appendChild(makeEl("p", "", "No canonical transcript lines recorded."));
            return;
          }
          for (var i = 0; i < lines.length; i += 1) {
            var line = lines[i];
            var label = "[" + (line.sequence != null ? line.sequence : i) + "] " + (line.kind || "entry");
            var detail = line.text || (line.toolName ? "tool: " + line.toolName : JSON.stringify(line));
            body.appendChild(makeEl("pre", "", label + ": " + detail));
          }
        });
      })
      .catch(function (err) {
        showInspector("Run " + runId, "Request failed", function (body) { body.appendChild(makeEl("p", "", String(err))); });
      });
  }
  function makeInspectBtn(id, mode, label) {
    var btn = makeEl("button", "", label);
    btn.type = "button";
    btn.addEventListener("click", function () { inspectRun(id, mode); });
    return btn;
  }
  function renderRuns(runs) {
    var list = byId("runs-list");
    if (!list) return;
    clearNode(list);
    if (!Array.isArray(runs) || runs.length === 0) {
      list.appendChild(makeEl("p", "note", "No runs discovered yet."));
      return;
    }
    for (var i = 0; i < runs.length; i += 1) {
      var run = runs[i];
      var card = makeEl("div", "live-event-item");
      var head = makeEl("div", "live-event-head");
      head.appendChild(makeEl("strong", "", run.runId + " (" + (run.stage || "unknown") + " / " + (run.status || "unknown") + ")"));
      if (run.repository) head.appendChild(makeEl("span", "note", run.repository));
      card.appendChild(head);
      var actions = makeEl("div", "live-links");
      actions.appendChild(makeInspectBtn(run.runId, "transcript", "Transcript"));
      actions.appendChild(makeInspectBtn(run.runId, "result", "Result"));
      if (run.runUrl) appendDeepLink(actions, "GitHub Run", run.runUrl);
      if (run.workItemRef && run.workItemRef.url) appendDeepLink(actions, "Work Item", run.workItemRef.url);
      if (run.changeRef && run.changeRef.url) appendDeepLink(actions, "PR", run.changeRef.url);
      card.appendChild(actions);
      list.appendChild(card);
    }
  }
  function loadRuns() {
    fetch("/api/runs", { credentials: "same-origin" })
      .then(function (res) { return res.json(); })
      .then(function (payload) { if (payload && Array.isArray(payload.runs)) renderRuns(payload.runs); })
      .catch(function () {});
  }
  function appendLiveEvent(ev) {
    var list = byId("live-events-list");
    if (!list || !ev || typeof ev !== "object") return;
    if (list.firstElementChild && list.firstElementChild.tagName === "P") clearNode(list);
    var tone = ev.status === "failed" ? "danger" : ev.status === "waiting-human" ? "warn" : "";
    var card = makeEl("div", "live-event-item" + (tone ? " " + tone : ""));
    var head = makeEl("div", "live-event-head");
    head.appendChild(makeEl("strong", "", (ev.eventType || "event") + " [" + (ev.status || "info") + "]"));
    head.appendChild(makeEl("span", "note", (ev.repository || "") + " · " + (ev.stage || "") + " · " + (ev.timestamp || "")));
    card.appendChild(head);
    if (ev.humanActionRequired && ev.humanActionRequired.summary) {
      card.appendChild(makeEl("div", "", "Action required (tier " + ev.humanActionRequired.tier + "): " + ev.humanActionRequired.summary));
    }
    var links = makeEl("div", "live-links");
    if (ev.runRef && ev.runRef.id) links.appendChild(makeInspectBtn(ev.runRef.id, "transcript", "Inspect " + ev.runRef.id));
    if (ev.workItemRef && ev.workItemRef.url) appendDeepLink(links, "Work Item", ev.workItemRef.url);
    if (ev.changeRef && ev.changeRef.url) appendDeepLink(links, "PR", ev.changeRef.url);
    if (Array.isArray(ev.deepLinks)) {
      for (var i = 0; i < ev.deepLinks.length; i += 1) {
        var dl = ev.deepLinks[i];
        if (dl && dl.url) appendDeepLink(links, dl.label || "Link", dl.url);
      }
    }
    if (links.childNodes.length > 0) card.appendChild(links);
    list.insertBefore(card, list.firstChild);
    while (list.children.length > MAX_EVENTS) list.removeChild(list.lastChild);
  }
  function loadSession() {
    fetch("/api/session", { credentials: "same-origin" })
      .then(function (res) { return res.json(); })
      .then(function (data) {
        if (!data || typeof data.csrfToken !== "string") return;
        sessionToken = data.csrfToken;
        sessionCaps = data.capabilities || { dispatch: false, signal: false };
        setOptions(byId("hil-dispatch-repo"), data.allowedRepositories);
        setOptions(byId("hil-signal-repo"), data.allowedRepositories);
        setOptions(byId("hil-dispatch-workflow"), data.allowedWorkflows);
        setOptions(byId("hil-signal-label"), data.allowedLabels);
        var dispatchBtn = byId("hil-dispatch-btn");
        var signalBtn = byId("hil-signal-btn");
        if (dispatchBtn) dispatchBtn.disabled = !sessionCaps.dispatch;
        if (signalBtn) signalBtn.disabled = !sessionCaps.signal;
        var statusEl = byId("hil-session-status");
        if (statusEl) {
          statusEl.textContent = sessionCaps.dispatch || sessionCaps.signal
            ? "Authenticated local session active"
            : "Read-only mode (no repositories in HIL allowlist)";
        }
      })
      .catch(function () {});
  }
  function postHil(path, payload) {
    var feedback = byId("hil-feedback");
    if (!sessionToken) {
      if (feedback) feedback.textContent = "Session token unavailable.";
      return;
    }
    fetch(path, {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json", "X-Console-Token": sessionToken },
      body: JSON.stringify(payload)
    })
      .then(function (res) {
        return res.json().then(function (data) { return { ok: res.ok, status: res.status, data: data }; });
      })
      .then(function (resp) {
        if (!feedback) return;
        feedback.textContent = resp.ok
          ? "Accepted (" + resp.status + "): " + (resp.data.workflow || resp.data.label || "ok")
          : "Refused (" + resp.status + "): " + ((resp.data && resp.data.error) || "request failed");
      })
      .catch(function (err) { if (feedback) feedback.textContent = "HIL error: " + String(err); });
  }
  function wireUi() {
    var closeBtn = byId("inspector-close-btn");
    if (closeBtn) {
      closeBtn.addEventListener("click", function () {
        var drawer = byId("run-inspector-drawer");
        if (drawer) drawer.hidden = true;
      });
    }
    var refreshBtn = byId("refresh-runs-btn");
    if (refreshBtn) refreshBtn.addEventListener("click", loadRuns);
    var dispatchBtn = byId("hil-dispatch-btn");
    if (dispatchBtn) {
      dispatchBtn.addEventListener("click", function () {
        var inputs = {};
        var issueVal = (byId("hil-dispatch-issue") || {}).value;
        var prVal = (byId("hil-dispatch-pr") || {}).value;
        if (issueVal) inputs["issue-number"] = String(issueVal).trim();
        if (prVal) inputs["pr-number"] = String(prVal).trim();
        postHil("/api/hil/dispatch", {
          repository: (byId("hil-dispatch-repo") || {}).value || "",
          workflow: (byId("hil-dispatch-workflow") || {}).value || "",
          ref: (byId("hil-dispatch-ref") || {}).value || "main",
          inputs: inputs
        });
      });
    }
    var signalBtn = byId("hil-signal-btn");
    if (signalBtn) {
      signalBtn.addEventListener("click", function () {
        var numRaw = Number((byId("hil-signal-number") || {}).value);
        postHil("/api/hil/signal", {
          repository: (byId("hil-signal-repo") || {}).value || "",
          targetKind: (byId("hil-signal-kind") || {}).value || "issue",
          targetNumber: Number.isFinite(numRaw) ? numRaw : 0,
          action: (byId("hil-signal-action") || {}).value || "add-label",
          label: (byId("hil-signal-label") || {}).value || ""
        });
      });
    }
  }
  function connectSse() {
    var statusEl = byId("sse-status");
    if (typeof EventSource !== "function") {
      if (statusEl) statusEl.textContent = "EventSource unavailable";
      return;
    }
    var source = new EventSource('/api/events');
    source.addEventListener("open", function () {
      if (statusEl) { statusEl.textContent = "SSE Connected"; statusEl.className = "live-badge ok"; }
    });
    source.addEventListener("error", function () {
      if (statusEl) { statusEl.textContent = "SSE Reconnecting..."; statusEl.className = "live-badge warn"; }
    });
    var onEvent = function (ev) {
      try { appendLiveEvent(JSON.parse(ev.data)); loadRuns(); } catch (_) {}
    };
    source.addEventListener("message", onEvent);
    for (var i = 0; i < LIFECYCLE_EVENTS.length; i += 1) {
      source.addEventListener(LIFECYCLE_EVENTS[i], onEvent);
    }
  }
  wireUi();
  loadSession();
  loadRuns();
  connectSse();
})();
`;
