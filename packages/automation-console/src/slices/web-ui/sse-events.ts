/**
 * Bounded real-time SSE hub for `/api/events`.
 * Streams secret-scrubbed `lifecycle-event.v1.jsonl` records and programmatic transitions,
 * supports `Last-Event-ID` replay from a 200-event ring buffer, enforces a 32-subscriber cap,
 * emits periodic heartbeat comments, and cleans up on every disconnect path.
 */

import type http from "node:http";
import type {
  LifecycleEvent,
  SseEventEnvelope,
  SseEventPublisher,
} from "./console-types.ts";
import { scrubSecrets } from "./secret-scrub.ts";
import { createJsonlFileTailer } from "./sse-tail.ts";

export const MAX_SSE_SUBSCRIBERS = 32;
export const MAX_EVENT_RING_BUFFER = 200;
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 15_000;
export const DEFAULT_TAIL_POLL_INTERVAL_MS = 250;
const MAX_SEEN_EVENT_IDS = 1000;

export interface SseHubOptions {
  readonly lifecycleEventsPath?: string | undefined;
  readonly maxSubscribers?: number | undefined;
  readonly maxRingBuffer?: number | undefined;
  readonly heartbeatIntervalMs?: number | undefined;
  readonly tailPollIntervalMs?: number | undefined;
  readonly nowIso?: (() => string) | undefined;
  readonly cspHeader?: string | undefined;
}

export interface SseEventHub extends SseEventPublisher {
  readonly handleRequest: (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    signal?: AbortSignal,
  ) => void;
  readonly pollNow: () => void;
  readonly getSubscriberCount: () => number;
  readonly getBufferedEvents: () => readonly SseEventEnvelope[];
  readonly close: () => void;
}

interface SubscriberEntry {
  readonly res: http.ServerResponse;
  readonly cleanup: () => void;
}

function sanitizeSseField(raw: string, fallback: string): string {
  const cleaned = raw.replace(/[\r\n\0]/gu, "").trim();
  return cleaned || fallback;
}

function formatSseFrame(envelope: SseEventEnvelope): string {
  const safeId = sanitizeSseField(envelope.id, "0");
  const safeEvent = sanitizeSseField(envelope.eventName, "message");
  return `id: ${safeId}\nevent: ${safeEvent}\ndata: ${JSON.stringify(envelope.data)}\n\n`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Create a bounded SSE event hub with `Last-Event-ID` ring buffer and optional JSONL file tailing.
 */
export function createSseEventHub(options: SseHubOptions = {}): SseEventHub {
  const maxSubscribers = Math.max(
    1,
    options.maxSubscribers ?? MAX_SSE_SUBSCRIBERS,
  );
  const maxRingBuffer = Math.max(
    1,
    options.maxRingBuffer ?? MAX_EVENT_RING_BUFFER,
  );
  const heartbeatIntervalMs =
    options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
  const tailPollIntervalMs =
    options.tailPollIntervalMs ?? DEFAULT_TAIL_POLL_INTERVAL_MS;
  const nowIso = options.nowIso ?? (() => new Date().toISOString());

  const subscribers = new Set<SubscriberEntry>();
  const ringBuffer: SseEventEnvelope[] = [];
  const evictedIds = new Set<string>();
  const seenIds: string[] = [];
  const seenIdSet = new Set<string>();

  let nextSeq = 0;
  let closed = false;

  const trackSeenId = (id: string): boolean => {
    if (seenIdSet.has(id)) return false;
    seenIdSet.add(id);
    seenIds.push(id);
    if (seenIds.length > MAX_SEEN_EVENT_IDS) {
      const removed = seenIds.shift();
      if (removed !== undefined) seenIdSet.delete(removed);
    }
    return true;
  };

  const pushToRingBuffer = (envelope: SseEventEnvelope): void => {
    ringBuffer.push(envelope);
    if (ringBuffer.length > maxRingBuffer) {
      const dropped = ringBuffer.shift();
      if (dropped) {
        evictedIds.add(dropped.id);
        if (evictedIds.size > MAX_SEEN_EVENT_IDS) {
          const oldest = evictedIds.values().next().value;
          if (oldest !== undefined) evictedIds.delete(oldest);
        }
      }
    }
  };

  const recordEnvelope = (
    rawEvent: Record<string, unknown> | LifecycleEvent,
    opts?: { readonly eventName?: string; readonly id?: string },
    broadcast = true,
  ): SseEventEnvelope | null => {
    if (closed || !isPlainObject(rawEvent)) return null;
    const scrubbed = scrubSecrets({ ...rawEvent }) as Record<string, unknown>;
    nextSeq += 1;

    const rawEventId =
      opts?.id ??
      (typeof scrubbed.eventId === "string" && scrubbed.eventId.trim()
        ? scrubbed.eventId.trim()
        : undefined);
    const id = sanitizeSseField(rawEventId ?? String(nextSeq), String(nextSeq));
    if (rawEventId !== undefined && !trackSeenId(id)) return null;

    const rawEventName =
      opts?.eventName ??
      (typeof scrubbed.eventType === "string" && scrubbed.eventType.trim()
        ? scrubbed.eventType.trim()
        : "message");
    const envelope: SseEventEnvelope = Object.freeze({
      id,
      eventName: sanitizeSseField(rawEventName, "message"),
      data: Object.freeze(scrubbed),
    });

    pushToRingBuffer(envelope);
    if (broadcast) {
      const frame = formatSseFrame(envelope);
      for (const sub of [...subscribers]) {
        try {
          if (!sub.res.writableEnded) sub.res.write(frame);
          else sub.cleanup();
        } catch {
          sub.cleanup();
        }
      }
    }
    return envelope;
  };

  const tailer = createJsonlFileTailer(
    options.lifecycleEventsPath,
    (record, broadcast) => {
      recordEnvelope(record, undefined, broadcast);
    },
  );
  tailer.poll(false);

  const heartbeatTimer =
    heartbeatIntervalMs > 0
      ? setInterval(() => {
          if (closed || subscribers.size === 0) return;
          const comment = `: heartbeat ${nowIso()}\n\n`;
          for (const sub of [...subscribers]) {
            try {
              if (!sub.res.writableEnded) sub.res.write(comment);
              else sub.cleanup();
            } catch {
              sub.cleanup();
            }
          }
        }, heartbeatIntervalMs)
      : null;
  heartbeatTimer?.unref?.();

  const tailTimer =
    options.lifecycleEventsPath && tailPollIntervalMs > 0
      ? setInterval(() => {
          if (!closed) tailer.poll(true);
        }, tailPollIntervalMs)
      : null;
  tailTimer?.unref?.();

  const resolveReplayEvents = (
    lastEventId: string,
  ): readonly SseEventEnvelope[] => {
    const trimmed = lastEventId.trim();
    if (!trimmed) return [];
    const idx = ringBuffer.findIndex((entry) => entry.id === trimmed);
    if (idx >= 0) return ringBuffer.slice(idx + 1);
    if (evictedIds.has(trimmed)) return [...ringBuffer];
    if (/^\d+$/u.test(trimmed)) {
      const numericId = Number(trimmed);
      if (Number.isSafeInteger(numericId) && numericId >= 0) {
        const firstNumeric = ringBuffer.find((e) => /^\d+$/u.test(e.id));
        if (firstNumeric && numericId < Number(firstNumeric.id)) {
          return [...ringBuffer];
        }
      }
    }
    return [];
  };

  const handleRequest = (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    signal?: AbortSignal,
  ): void => {
    if (closed) {
      res.writeHead(503, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
      });
      res.end(JSON.stringify({ error: "SSE hub is closed" }));
      return;
    }
    if (subscribers.size >= maxSubscribers) {
      res.writeHead(503, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        "retry-after": "5",
      });
      res.end(JSON.stringify({ error: "Too Many Subscribers" }));
      return;
    }

    req.setTimeout?.(0);
    res.setTimeout?.(0);
    const headers: Record<string, string> = {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      connection: "keep-alive",
      "x-content-type-options": "nosniff",
      "x-accel-buffering": "no",
      "x-frame-options": "DENY",
    };
    if (options.cspHeader)
      headers["content-security-policy"] = options.cspHeader;
    res.writeHead(200, headers);
    res.write(`: connected ${nowIso()}\n\n`);

    const rawLastId = req.headers["last-event-id"];
    if (typeof rawLastId === "string" && rawLastId.trim()) {
      for (const item of resolveReplayEvents(rawLastId)) {
        res.write(formatSseFrame(item));
      }
    }

    let cleaned = false;
    const cleanup = (): void => {
      if (cleaned) return;
      cleaned = true;
      subscribers.delete(entry);
      req.off("close", cleanup);
      res.off("close", cleanup);
      res.off("error", cleanup);
      signal?.removeEventListener("abort", cleanup);
      if (!res.writableEnded) {
        try {
          res.end();
        } catch {
          void 0;
        }
      }
    };

    const entry: SubscriberEntry = { res, cleanup };
    subscribers.add(entry);
    req.on("close", cleanup);
    res.on("close", cleanup);
    res.on("error", cleanup);
    if (signal) {
      if (signal.aborted) cleanup();
      else signal.addEventListener("abort", cleanup, { once: true });
    }
  };

  const close = (): void => {
    if (closed) return;
    closed = true;
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    if (tailTimer) clearInterval(tailTimer);
    for (const sub of [...subscribers]) sub.cleanup();
    subscribers.clear();
  };

  return Object.freeze({
    handleRequest,
    publishEvent: (
      event: Record<string, unknown> | LifecycleEvent,
      opts?: { readonly eventName?: string; readonly id?: string },
    ) => recordEnvelope(event, opts, true),
    pollNow: () => {
      if (!closed) tailer.poll(true);
    },
    getSubscriberCount: () => subscribers.size,
    getBufferedEvents: () => Object.freeze([...ringBuffer]),
    close,
  });
}
