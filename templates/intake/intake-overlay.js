export const OVERLAY_SHORTCUT_KEY = "u";
export const OVERLAY_CATEGORIES = Object.freeze(["bug", "ux", "copy", "layout", "idea", "other"]);
export const OVERLAY_DECISIONS = Object.freeze([
  "",
  "approve",
  "yes-but",
  "revise",
  "no-because",
  "not-now",
  "new-issue",
]);
export const DEFAULT_MAX_FILE_BYTES = 2 * 1024 * 1024;
export const MAX_OVERLAY_PINS = 25;
export const OVERLAY_ELEMENT_TAG = "intake-overlay";

const OVERLAY_CSS = [
  ":host{all:initial;font-family:system-ui,-apple-system,sans-serif;color:#f8fafc}",
  ".fb-pill{position:fixed;right:16px;bottom:16px;z-index:99991;background:#0f172a;color:#f8fafc;border:1px solid #334155;border-radius:999px;padding:8px 14px;font-size:13px;font-weight:600;cursor:pointer;box-shadow:0 4px 16px rgba(15,23,42,.35)}",
  ".fb-canvas,.fb-pins{position:fixed;inset:0;z-index:99990;width:100vw;height:100vh;pointer-events:none}",
  '.fb-canvas[data-active="true"]{pointer-events:auto;cursor:crosshair;touch-action:none}',
  ".fb-pin-dot{position:fixed;width:22px;height:22px;margin:-11px 0 0 -11px;border-radius:50%;background:#ef4444;color:#fff;font-size:11px;font-weight:700;display:flex;align-items:center;justify-content:center;border:2px solid #fff}",
  ".fb-panel{position:fixed;right:16px;bottom:60px;z-index:99992;width:320px;max-width:calc(100vw - 32px);background:#0f172a;color:#f8fafc;border:1px solid #334155;border-radius:12px;padding:14px;box-shadow:0 12px 32px rgba(15,23,42,.45);display:none;flex-direction:column;gap:10px;font-size:13px}",
  '.fb-panel[data-open="true"]{display:flex}',
  ".fb-row{display:flex;gap:6px;align-items:center;flex-wrap:wrap}",
  ".fb-btn{background:#1e293b;color:#f8fafc;border:1px solid #475569;border-radius:6px;padding:5px 9px;font-size:12px;cursor:pointer}",
  '.fb-btn[data-selected="true"]{background:#2563eb;border-color:#60a5fa}',
  ".fb-input,.fb-select,.fb-textarea{width:100%;box-sizing:border-box;background:#1e293b;color:#f8fafc;border:1px solid #475569;border-radius:6px;padding:6px 8px;font-size:12px}",
  ".fb-textarea{min-height:76px;resize:vertical}",
  ".fb-status{font-size:12px;color:#cbd5e1;min-height:16px}",
].join("\n");

export function sanitizeAttachmentFilename(rawName) {
  const base =
    String(rawName ?? "")
      .replaceAll("\\", "/")
      .split("/")
      .pop() || "";
  const cleaned = base
    .replaceAll("..", "-")
    .replaceAll(/[^A-Za-z0-9._-]+/gu, "-")
    .replaceAll(/-+/gu, "-")
    .replace(/^[^A-Za-z0-9]+/u, "")
    .slice(0, 64);
  return cleaned || "attachment.png";
}

function isSafeParsedTokenUrl(parsed) {
  if (parsed.protocol === "https:") return true;
  return (
    parsed.protocol === "http:" &&
    (parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "localhost" ||
      parsed.hostname === "[::1]")
  );
}

function isSafeTokenEndpoint(targetUrl) {
  if (targetUrl.startsWith("/")) {
    if (targetUrl.startsWith("//") || targetUrl.startsWith("/\\")) return false;
    if (typeof globalThis.location?.href === "string") {
      try {
        return isSafeParsedTokenUrl(new URL(targetUrl, globalThis.location.href));
      } catch {
        return false;
      }
    }
    return true;
  }
  try {
    return isSafeParsedTokenUrl(new URL(targetUrl));
  } catch {
    return false;
  }
}

function formatTransportError(body, status) {
  if (typeof body?.error === "string") return body.error;
  if (Array.isArray(body?.errors)) return body.errors.join("; ");
  return `HTTP ${status}`;
}

export function buildAttachmentUrl(endpoint, key) {
  const base = String(endpoint || "/v1/intake")
    .trim()
    .replace(/\/(?:v1\/intake|feedback)\/?$/u, "")
    .replace(/\/+$/u, "");
  const segments = String(key || "")
    .split("/")
    .filter(Boolean);
  if (
    segments.length === 0 ||
    segments.some((seg) => seg === "." || seg === ".." || seg.includes("\\"))
  ) {
    throw new Error("Invalid attachment key");
  }
  const encodedKey = segments.map(encodeURIComponent).join("/");
  return `${base}/v1/attachments/${encodedKey}`;
}

export function createFeedbackTransport({
  mode = "cloudflare",
  endpoint = "/v1/intake",
  authToken = "",
  fetchImpl = globalThis.fetch,
} = {}) {
  const normalizedMode = mode === "local" ? "local" : "cloudflare";
  const targetUrl = String(endpoint || "/v1/intake").trim();
  const credentials = normalizedMode === "cloudflare" ? "include" : "same-origin";

  const buildAuthHeaders = (url, extra = {}) => {
    const headers = { ...extra };
    if (authToken) {
      if (!isSafeTokenEndpoint(url)) {
        throw new Error("Refusing to send auth token over insecure non-loopback endpoint");
      }
      headers["x-feedback-token"] = authToken;
    }
    return headers;
  };

  return Object.freeze({
    mode: normalizedMode,
    endpoint: targetUrl,
    async submit(payload) {
      const headers = buildAuthHeaders(targetUrl, { "content-type": "application/json" });
      const res = await fetchImpl(targetUrl, {
        method: "POST",
        headers,
        credentials,
        body: JSON.stringify(payload),
      });
      const body = await res.json().catch(() => ({ ok: false }));
      if (!res.ok) {
        throw new Error(formatTransportError(body, res.status));
      }
      return body;
    },
    async fetchAttachment(key) {
      const url = buildAttachmentUrl(targetUrl, key);
      const headers = buildAuthHeaders(url);
      const res = await fetchImpl(url, { method: "GET", headers, credentials });
      if (!res.ok) {
        const body = await res.json().catch(() => ({ ok: false }));
        throw new Error(formatTransportError(body, res.status));
      }
      return await res.blob();
    },
  });
}

export function buildFeedbackPayload({
  repository = "",
  category = "other",
  decision = "",
  message = "",
  pagePath = "/",
  viewport = "",
  targetNumber = "",
  pins = [],
  attachments = [],
} = {}) {
  const trimmedRepo = String(repository || "").trim();
  return {
    ...(trimmedRepo ? { repository: trimmedRepo } : {}),
    category,
    message,
    pagePath,
    ...(viewport ? { viewport } : {}),
    ...(decision ? { decision } : {}),
    ...(targetNumber ? { targetNumber } : {}),
    ...(pins.length > 0 ? { pins } : {}),
    ...(attachments.length > 0 ? { attachments } : {}),
  };
}

export function resolveEventOriginTarget(event) {
  if (event && typeof event.composedPath === "function") {
    const path = event.composedPath();
    if (Array.isArray(path) && path.length > 0) return path[0];
  }
  return event?.target ?? null;
}

export function shouldIgnoreShortcutTarget(target) {
  if (!target || typeof target !== "object") return false;
  const tag = String(target.tagName ?? "").toUpperCase();
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  return Boolean(target.isContentEditable);
}

function el(doc, tag, attrs = {}, text = "") {
  const node = doc.createElement(tag);
  for (const [key, val] of Object.entries(attrs)) node.setAttribute(key, String(val));
  if (text !== "") node.textContent = text;
  return node;
}

function readFileAsBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result ?? "");
      const idx = result.indexOf(",");
      resolve(idx >= 0 ? result.slice(idx + 1) : result);
    };
    reader.onerror = () => reject(new Error("Failed to read file"));
    reader.readAsDataURL(file);
  });
}

function buildSelect(doc, className, values, ariaLabel) {
  const select = el(doc, "select", { class: className, "aria-label": ariaLabel });
  for (const value of values) {
    select.appendChild(el(doc, "option", { value }, value || "(optional decision)"));
  }
  return select;
}

const BaseHtmlElement =
  typeof globalThis.HTMLElement === "function" ? globalThis.HTMLElement : class {};

export class IntakeOverlayElement extends BaseHtmlElement {
  constructor() {
    super();
    this._open = false;
    this._mode = "interact";
    this._strokes = [];
    this._activeStroke = null;
    this._pins = [];
    this._files = [];
    this._fileSelectionSeq = 0;
    this._fileReadError = null;
    this._pendingFileRead = Promise.resolve();
    this._submitting = false;
    this._onKeyDown = (event) => this._handleKeyDown(event);
    this._onResize = () => {
      if (this._mode === "draw" || this._mode === "pin") this._resizeCanvas();
    };
  }

  connectedCallback() {
    if (!this._shadow) {
      const doc = this.ownerDocument;
      this._shadow = this.attachShadow({ mode: "open" });
      this._shadow.appendChild(el(doc, "style", {}, OVERLAY_CSS));
      this._canvas = el(doc, "canvas", { class: "fb-canvas", "data-active": "false" });
      this._pinsLayer = el(doc, "div", { class: "fb-pins" });
      this._pill = el(doc, "button", { type: "button", class: "fb-pill" }, "Feedback [U]");
      this._panel = this._buildPanel(doc);
      this._shadow.append(this._canvas, this._pinsLayer, this._panel, this._pill);
      this._bindEvents();
    }
    globalThis.removeEventListener?.("keydown", this._onKeyDown);
    globalThis.addEventListener?.("keydown", this._onKeyDown);
    globalThis.removeEventListener?.("resize", this._onResize);
    globalThis.addEventListener?.("resize", this._onResize);
  }

  disconnectedCallback() {
    globalThis.removeEventListener?.("keydown", this._onKeyDown);
    globalThis.removeEventListener?.("resize", this._onResize);
  }

  _buildPanel(doc) {
    const panel = el(doc, "section", { class: "fb-panel", "data-open": "false" });
    const modeRow = el(doc, "div", { class: "fb-row" });
    this._modeButtons = {};
    for (const [id, label] of [
      ["interact", "Interact"],
      ["pin", "Drop Pin"],
      ["draw", "Draw"],
    ]) {
      const btn = el(
        doc,
        "button",
        { type: "button", class: "fb-btn", "data-selected": id === "interact" ? "true" : "false" },
        label,
      );
      btn.addEventListener("click", () => this._setMode(id));
      this._modeButtons[id] = btn;
      modeRow.appendChild(btn);
    }
    const clearBtn = el(doc, "button", { type: "button", class: "fb-btn" }, "Clear");
    clearBtn.addEventListener("click", () => this._clearAnnotations());
    modeRow.appendChild(clearBtn);
    this._categorySelect = buildSelect(doc, "fb-select", OVERLAY_CATEGORIES, "Feedback category");
    this._decisionSelect = buildSelect(doc, "fb-select", OVERLAY_DECISIONS, "Feedback decision");
    this._messageInput = el(doc, "textarea", {
      class: "fb-textarea",
      placeholder: "Describe feedback...",
    });
    this._fileInput = el(doc, "input", {
      type: "file",
      class: "fb-input",
      accept: "image/png,image/jpeg,image/webp",
    });
    this._submitBtn = el(doc, "button", { type: "button", class: "fb-btn" }, "Send Feedback");
    this._statusEl = el(doc, "div", { class: "fb-status", role: "status" });
    panel.append(
      modeRow,
      this._categorySelect,
      this._decisionSelect,
      this._messageInput,
      this._fileInput,
      this._submitBtn,
      this._statusEl,
    );
    return panel;
  }

  _bindEvents() {
    this._pill.addEventListener("click", () => this._toggleOpen());
    this._submitBtn.addEventListener("click", () => void this._submit());
    this._fileInput.addEventListener("change", () => void this._handleFileSelection());
    this._canvas.addEventListener("pointerdown", (event) => this._handlePointerDown(event));
    this._canvas.addEventListener("pointermove", (event) => this._handlePointerMove(event));
    this._canvas.addEventListener("pointerup", () => this._handlePointerUp());
    this._canvas.addEventListener("pointercancel", () => this._handlePointerUp());
  }

  _handleKeyDown(event) {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (shouldIgnoreShortcutTarget(resolveEventOriginTarget(event))) return;
    if (String(event.key ?? "").toLowerCase() === OVERLAY_SHORTCUT_KEY) {
      event.preventDefault?.();
      this._toggleOpen();
    }
  }

  _toggleOpen() {
    this._open = !this._open;
    this._panel.setAttribute("data-open", String(this._open));
    if (!this._open) this._setMode("interact");
  }

  _setMode(mode) {
    this._mode = mode;
    for (const [id, btn] of Object.entries(this._modeButtons)) {
      btn.setAttribute("data-selected", String(id === mode));
    }
    const active = mode === "draw" || mode === "pin";
    this._canvas.setAttribute("data-active", String(active));
    if (active) this._resizeCanvas();
  }

  _resizeCanvas() {
    const w = globalThis.innerWidth || 1280;
    const h = globalThis.innerHeight || 720;
    if (this._canvas.width !== w || this._canvas.height !== h) {
      this._canvas.width = w;
      this._canvas.height = h;
      this._redrawStrokes();
    }
  }

  _handlePointerDown(event) {
    const rect = this._canvas.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    if (this._mode === "pin") {
      if (this._pins.length >= MAX_OVERLAY_PINS) {
        this._statusEl.textContent = `Maximum of ${MAX_OVERLAY_PINS} pins.`;
        return;
      }
      this._pins.push({
        x: rect.width > 0 ? x / rect.width : 0,
        y: rect.height > 0 ? y / rect.height : 0,
        note: `Pin #${this._pins.length + 1}`,
      });
      this._renderPins();
      return;
    }
    if (this._mode === "draw") {
      if (event.pointerId !== undefined) this._canvas.setPointerCapture?.(event.pointerId);
      this._activeStroke = [{ x, y }];
      this._strokes.push(this._activeStroke);
    }
  }

  _handlePointerMove(event) {
    if (!this._activeStroke) return;
    const rect = this._canvas.getBoundingClientRect();
    this._activeStroke.push({ x: event.clientX - rect.left, y: event.clientY - rect.top });
    this._redrawStrokes();
  }

  _handlePointerUp() {
    this._activeStroke = null;
  }

  _redrawStrokes() {
    const ctx = this._canvas.getContext?.("2d");
    if (!ctx) return;
    ctx.clearRect(0, 0, this._canvas.width, this._canvas.height);
    ctx.strokeStyle = "#ef4444";
    ctx.lineWidth = 3;
    ctx.lineCap = "round";
    for (const stroke of this._strokes) {
      if (stroke.length < 2) continue;
      ctx.beginPath();
      ctx.moveTo(stroke[0].x, stroke[0].y);
      for (let i = 1; i < stroke.length; i += 1) ctx.lineTo(stroke[i].x, stroke[i].y);
      ctx.stroke();
    }
  }

  _renderPins() {
    const doc = this.ownerDocument;
    while (this._pinsLayer.firstChild) this._pinsLayer.removeChild(this._pinsLayer.firstChild);
    this._pins.forEach((pin, idx) => {
      const dot = el(doc, "div", { class: "fb-pin-dot" }, String(idx + 1));
      dot.style.left = `${(pin.x * 100).toFixed(2)}%`;
      dot.style.top = `${(pin.y * 100).toFixed(2)}%`;
      this._pinsLayer.appendChild(dot);
    });
  }

  _clearAnnotations() {
    this._strokes = [];
    this._pins = [];
    this._files = [];
    this._fileReadError = null;
    this._fileSelectionSeq += 1;
    this._fileInput.value = "";
    this._redrawStrokes();
    this._renderPins();
  }

  _handleFileSelection() {
    this._files = [];
    this._fileReadError = null;
    const seq = ++this._fileSelectionSeq;
    const maxBytes =
      Number.parseInt(this.getAttribute("max-attachment-bytes") || "", 10) ||
      DEFAULT_MAX_FILE_BYTES;
    const file = this._fileInput.files?.[0];
    if (!file) {
      this._pendingFileRead = Promise.resolve();
      return;
    }
    if (file.size > maxBytes) {
      this._statusEl.textContent = `File exceeds ${maxBytes} byte limit.`;
      this._fileInput.value = "";
      this._pendingFileRead = Promise.resolve();
      return;
    }
    this._pendingFileRead = readFileAsBase64(file)
      .then((bytesBase64) => {
        if (seq !== this._fileSelectionSeq) return;
        const filename = sanitizeAttachmentFilename(file.name);
        this._files = [{ filename, mimeType: file.type, bytesBase64 }];
        this._statusEl.textContent = `Attached ${filename}.`;
      })
      .catch((error) => {
        if (seq !== this._fileSelectionSeq) return;
        const msg = error instanceof Error ? error.message : String(error);
        this._fileReadError = msg;
        this._fileInput.value = "";
        this._statusEl.textContent = `Error: ${msg}`;
      });
  }

  _collectAttachments() {
    const attachments = [...this._files];
    if (this._strokes.length > 0 && typeof this._canvas.toDataURL === "function") {
      const dataUrl = this._canvas.toDataURL("image/png");
      const comma = dataUrl.indexOf(",");
      if (comma >= 0) {
        attachments.push({
          filename: "annotation-overlay.png",
          mimeType: "image/png",
          bytesBase64: dataUrl.slice(comma + 1),
        });
      }
    }
    return attachments;
  }

  _resolveRepository() {
    return (this.getAttribute("data-repository") || this.getAttribute("repository") || "").trim();
  }

  async _submit() {
    if (this._submitting) return;
    this._submitting = true;
    this._submitBtn.disabled = true;
    this._statusEl.textContent = "Sending...";
    try {
      await this._pendingFileRead;
      if (this._fileReadError) {
        this._statusEl.textContent = `Error: ${this._fileReadError}`;
        return;
      }
      const transport = createFeedbackTransport({
        mode: this.getAttribute("transport") || "cloudflare",
        endpoint: this.getAttribute("endpoint") || "/v1/intake",
        authToken: this.getAttribute("auth-token") || "",
      });
      const viewport =
        globalThis.innerWidth && globalThis.innerHeight
          ? `${globalThis.innerWidth}x${globalThis.innerHeight}`
          : "";
      const payload = buildFeedbackPayload({
        repository: this._resolveRepository(),
        category: this._categorySelect.value,
        decision: this._decisionSelect.value,
        message: this._messageInput.value,
        pagePath: globalThis.location?.pathname || "/",
        viewport,
        targetNumber: this.getAttribute("target-number") || "",
        pins: this._pins,
        attachments: this._collectAttachments(),
      });
      const res = await transport.submit(payload);
      this._statusEl.textContent = `Sent (${res.id || "ok"}).`;
      this._messageInput.value = "";
      this._clearAnnotations();
    } catch (error) {
      this._statusEl.textContent = `Error: ${error instanceof Error ? error.message : String(error)}`;
    } finally {
      this._submitting = false;
      this._submitBtn.disabled = false;
    }
  }
}

export const FeedbackOverlayElement = IntakeOverlayElement;

if (typeof globalThis.customElements?.define === "function") {
  if (!globalThis.customElements.get(OVERLAY_ELEMENT_TAG)) {
    globalThis.customElements.define(OVERLAY_ELEMENT_TAG, IntakeOverlayElement);
  }
}
