const DEFAULT_MAX_PAGES = 20;

export type PaginationStopReason =
  | "completed"
  | "max-pages-reached"
  | "cursor-loop-detected"
  | "missing-cursor"
  | "max-items-reached";

export interface GraphqlPageInfo {
  readonly hasNextPage: boolean;
  readonly endCursor: string | null;
}

export interface GraphqlConnectionPage<T> {
  readonly nodes: readonly T[];
  readonly pageInfo: GraphqlPageInfo;
  readonly totalCount?: number;
}

export interface RestListPage<T> {
  readonly items: readonly T[];
  readonly linkHeader?: string | null;
}

export interface PaginationOptions {
  readonly maxPages?: number;
  readonly maxItems?: number;
  readonly signal?: AbortSignal;
}

export interface PaginatedResult<T> {
  readonly items: readonly T[];
  readonly pagesFetched: number;
  readonly totalCount?: number;
  readonly truncated: boolean;
  readonly stopReason: PaginationStopReason;
  readonly lastCursor?: string;
}

function hasNextRelation(linkParams: string): boolean {
  if (!linkParams.startsWith(";")) return false;
  return linkParams
    .slice(1)
    .split(";")
    .some((param) => {
      const relations = /^[ \t]*rel[ \t]*=[ \t]*"([^"]+)"[ \t]*$/i.exec(param)?.[1];
      return relations?.trim().split(/\s+/).includes("next") ?? false;
    });
}

export function parseNextLink(linkHeader: string | null | undefined): string | null {
  const header = linkHeader ?? "";
  let cursor = 0;
  while (cursor < header.length) {
    const openIdx = header.indexOf("<", cursor);
    if (openIdx < 0) break;
    const closeIdx = header.indexOf(">", openIdx + 1);
    if (closeIdx < 0) break;
    const url = header.slice(openIdx + 1, closeIdx).trim();
    const nextComma = header.indexOf(",", closeIdx + 1);
    const segmentEnd = nextComma < 0 ? header.length : nextComma;
    const linkParams = header.slice(closeIdx + 1, segmentEnd).trimStart();
    if (url.length > 0 && hasNextRelation(linkParams)) return url;
    cursor = segmentEnd + 1;
  }
  return null;
}

interface AppendOutcome {
  readonly reachedCap: boolean;
  readonly droppedItems: boolean;
}

function appendBoundedItems<T>(
  target: T[],
  incoming: readonly T[],
  maxItems: number | undefined,
): AppendOutcome {
  if (maxItems === undefined) {
    target.push(...incoming);
    return { reachedCap: false, droppedItems: false };
  }
  const room = maxItems - target.length;
  target.push(...incoming.slice(0, room));
  return {
    reachedCap: target.length >= maxItems,
    droppedItems: incoming.length > room,
  };
}

function normalizeLimit(raw: number | undefined, fallback: number): number {
  if (raw === undefined || !Number.isFinite(raw)) {
    return fallback;
  }
  return Math.max(1, Math.trunc(raw));
}

function findCursorProblem(
  nextCursor: string | null,
  seenCursors: ReadonlySet<string | null>,
): PaginationStopReason | undefined {
  if (nextCursor === null || nextCursor.length === 0) return "missing-cursor";
  return seenCursors.has(nextCursor) ? "cursor-loop-detected" : undefined;
}

export async function paginateGraphqlConnection<T>(
  fetchPage: (after: string | null, pageIndex: number) => Promise<GraphqlConnectionPage<T>>,
  options: PaginationOptions = {},
): Promise<PaginatedResult<T>> {
  const maxPages = normalizeLimit(options.maxPages, DEFAULT_MAX_PAGES);
  const maxItems = options.maxItems === undefined ? undefined : normalizeLimit(options.maxItems, 1);
  const items: T[] = [];
  const seenCursors = new Set<string | null>();
  let cursor: string | null = null;
  let pagesFetched = 0;
  let totalCount: number | undefined;
  let stopReason: PaginationStopReason = "completed";

  while (pagesFetched < maxPages) {
    options.signal?.throwIfAborted();
    const page = await fetchPage(cursor, pagesFetched);
    pagesFetched += 1;
    if (page.totalCount !== undefined) {
      totalCount = page.totalCount;
    }
    const { reachedCap, droppedItems } = appendBoundedItems(items, page.nodes, maxItems);
    if (!page.pageInfo.hasNextPage && !droppedItems) {
      break;
    }
    if (reachedCap) {
      stopReason = "max-items-reached";
      break;
    }
    const nextCursor = page.pageInfo.endCursor;
    const cursorProblem = findCursorProblem(nextCursor, seenCursors);
    if (cursorProblem !== undefined) {
      stopReason = cursorProblem;
      break;
    }
    if (pagesFetched >= maxPages) {
      stopReason = "max-pages-reached";
      cursor = nextCursor;
      break;
    }
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }

  return {
    items,
    pagesFetched,
    truncated: stopReason !== "completed",
    stopReason,
    ...(totalCount === undefined ? {} : { totalCount }),
    ...(cursor === null ? {} : { lastCursor: cursor }),
  };
}

export async function paginateRestList<T>(
  fetchPage: (request: {
    readonly nextUrl: string | null;
    readonly page: number;
  }) => Promise<RestListPage<T>>,
  options: PaginationOptions = {},
): Promise<PaginatedResult<T>> {
  return paginateGraphqlConnection(async (nextUrl, pageIndex) => {
    const page = await fetchPage({ nextUrl, page: pageIndex + 1 });
    const next = parseNextLink(page.linkHeader);
    return {
      nodes: page.items,
      pageInfo: { hasNextPage: next !== null, endCursor: next },
    };
  }, options);
}
