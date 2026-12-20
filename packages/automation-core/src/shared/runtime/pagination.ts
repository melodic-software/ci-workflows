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

/** Parse RFC 8288 Link header and return the URL marked rel="next", if any. */
export function parseNextLink(
  linkHeader: string | null | undefined,
): string | null {
  if (
    linkHeader === undefined ||
    linkHeader === null ||
    linkHeader.trim().length === 0
  ) {
    return null;
  }
  let cursor = 0;
  while (cursor < linkHeader.length) {
    const openIdx = linkHeader.indexOf("<", cursor);
    if (openIdx < 0) break;
    const closeIdx = linkHeader.indexOf(">", openIdx + 1);
    if (closeIdx < 0) break;
    const url = linkHeader.slice(openIdx + 1, closeIdx).trim();
    const nextComma = linkHeader.indexOf(",", closeIdx + 1);
    const segmentEnd = nextComma < 0 ? linkHeader.length : nextComma;
    const afterUrl = linkHeader.slice(closeIdx + 1, segmentEnd).trimStart();
    if (afterUrl.startsWith(";") && url.length > 0) {
      for (const param of afterUrl.slice(1).split(";")) {
        const relMatch = /^[ \t]*rel[ \t]*=[ \t]*"([^"]+)"[ \t]*$/i.exec(param);
        const relTokens = relMatch?.[1]?.trim().split(/\s+/) ?? [];
        if (relTokens.includes("next")) {
          return url;
        }
      }
    }
    cursor = nextComma < 0 ? linkHeader.length : nextComma + 1;
  }
  return null;
}

function appendBoundedItems<T>(
  target: T[],
  incoming: readonly T[],
  maxItems: number | undefined,
): boolean {
  if (maxItems === undefined) {
    target.push(...incoming);
    return false;
  }
  const remaining = maxItems - target.length;
  if (remaining <= 0) {
    return true;
  }
  if (incoming.length > remaining) {
    target.push(...incoming.slice(0, remaining));
    return true;
  }
  target.push(...incoming);
  return target.length >= maxItems;
}

function normalizeLimit(raw: number | undefined, fallback: number): number {
  if (raw === undefined || !Number.isFinite(raw)) {
    return fallback;
  }
  return Math.max(1, Math.trunc(raw));
}

/**
 * Iterate a cursor-paginated GraphQL connection while capping pages and
 * explicitly reporting cursor loops, missing cursors, or page truncation.
 */
export async function paginateGraphqlConnection<T>(
  fetchPage: (
    after: string | null,
    pageIndex: number,
  ) => Promise<GraphqlConnectionPage<T>>,
  options: PaginationOptions = {},
): Promise<PaginatedResult<T>> {
  const maxPages = normalizeLimit(options.maxPages, DEFAULT_MAX_PAGES);
  const maxItems =
    options.maxItems === undefined
      ? undefined
      : normalizeLimit(options.maxItems, 1);
  const items: T[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | null = null;
  let pagesFetched = 0;
  let totalCount: number | undefined;
  let stopReason: PaginationStopReason = "completed";
  let truncated = false;

  while (pagesFetched < maxPages) {
    options.signal?.throwIfAborted();
    const page = await fetchPage(cursor, pagesFetched);
    pagesFetched += 1;
    if (page.totalCount !== undefined) {
      totalCount = page.totalCount;
    }
    const reachedCap = appendBoundedItems(items, page.nodes, maxItems);
    if (!page.pageInfo.hasNextPage) {
      break;
    }
    if (reachedCap) {
      stopReason = "max-items-reached";
      truncated = true;
      break;
    }
    const nextCursor = page.pageInfo.endCursor;
    if (nextCursor === null || nextCursor.length === 0) {
      stopReason = "missing-cursor";
      truncated = true;
      break;
    }
    if (seenCursors.has(nextCursor)) {
      stopReason = "cursor-loop-detected";
      truncated = true;
      break;
    }
    if (pagesFetched >= maxPages) {
      stopReason = "max-pages-reached";
      truncated = true;
      cursor = nextCursor;
      break;
    }
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }

  return {
    items,
    pagesFetched,
    truncated,
    stopReason,
    ...(totalCount === undefined ? {} : { totalCount }),
    ...(cursor === null ? {} : { lastCursor: cursor }),
  };
}

/**
 * Iterate a REST list endpoint using RFC 8288 Link rel="next" headers with
 * cycle detection and explicit truncation reporting.
 */
export async function paginateRestList<T>(
  fetchPage: (request: {
    readonly nextUrl: string | null;
    readonly page: number;
  }) => Promise<RestListPage<T>>,
  options: PaginationOptions = {},
): Promise<PaginatedResult<T>> {
  const maxPages = normalizeLimit(options.maxPages, DEFAULT_MAX_PAGES);
  const maxItems =
    options.maxItems === undefined
      ? undefined
      : normalizeLimit(options.maxItems, 1);
  const items: T[] = [];
  const seenUrls = new Set<string>();
  let nextUrl: string | null = null;
  let pagesFetched = 0;
  let stopReason: PaginationStopReason = "completed";
  let truncated = false;

  while (pagesFetched < maxPages) {
    options.signal?.throwIfAborted();
    const page = await fetchPage({ nextUrl, page: pagesFetched + 1 });
    pagesFetched += 1;
    const reachedCap = appendBoundedItems(items, page.items, maxItems);
    const parsedNext = parseNextLink(page.linkHeader);
    if (parsedNext === null) {
      break;
    }
    if (reachedCap) {
      stopReason = "max-items-reached";
      truncated = true;
      break;
    }
    if (seenUrls.has(parsedNext)) {
      stopReason = "cursor-loop-detected";
      truncated = true;
      break;
    }
    if (pagesFetched >= maxPages) {
      stopReason = "max-pages-reached";
      truncated = true;
      nextUrl = parsedNext;
      break;
    }
    seenUrls.add(parsedNext);
    nextUrl = parsedNext;
  }

  return {
    items,
    pagesFetched,
    truncated,
    stopReason,
    ...(nextUrl === null ? {} : { lastCursor: nextUrl }),
  };
}
