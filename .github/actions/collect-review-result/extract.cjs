"use strict";

async function run({ core }) {
  const fs = require("node:fs");
  const env = process.env;
  const chunkFiles = String(env.CHUNK_FILES ?? "").split(",");
  const chunks =
    /^[1-9][0-9]{0,5}$/u.test(env.CHUNKS ?? "") &&
    Number(env.CHUNKS) >= 2 &&
    Number(env.CHUNKS) <= Number(env.MAX_CHUNKS) &&
    chunkFiles.length === Number(env.CHUNKS) &&
    chunkFiles.every((n) => /^(?:0|[1-9][0-9]{0,5})$/u.test(n))
      ? Number(env.CHUNKS)
      : 1;
  const fileOf = (i, first, name) =>
    i === 0 ? env[first] : `${env.RESULTS_DIR}/chunk-${i + 1}/${name}`;
  const indexes = Array.from({ length: chunks }, (_, i) => i);
  const records = indexes.map((i) => {
    try {
      return (
        JSON.parse(
          fs
            .readFileSync(fileOf(i, "LOG_FILE", "log.jsonl"), "utf8")
            .trim()
            .split("\n")[0],
        ) ?? {}
      );
    } catch {
      return {};
    }
  });
  const total = (field, valid) =>
    records.every((r) => valid(r[field]))
      ? String(records.reduce((sum, r) => sum + r[field], 0))
      : "";
  const amount = (value) =>
    typeof value === "number" && Number.isFinite(value) && value >= 0;
  const wall =
    Math.max(...records.map((r) => Date.parse(r.ended_at ?? ""))) -
    Date.parse(records[0].started_at ?? "");
  const turns = total("num_turns", Number.isSafeInteger);
  core.setOutput("turns", turns);
  core.setOutput("cost", total("total_cost_usd", amount));
  core.setOutput("leg-ms", total("duration_ms", Number.isSafeInteger));
  core.setOutput(
    "wall-ms",
    Number.isSafeInteger(wall) && wall >= 0 ? String(wall) : "",
  );
  core.setOutput(
    "models",
    [...new Set(records.flatMap((r) => Object.keys(r.models_used ?? {})))]
      .filter((name) => /^[\w.:@[\]-]{1,100}$/u.test(name))
      .slice(0, 8)
      .join(","),
  );
  const incomplete = (reason, verdictClass = "incomplete") => {
    core.setOutput("verdict", reason);
    core.setOutput("verdict-class", verdictClass);
    core.info(`no completed review: ${reason}.`);
  };
  if (env.MODE_OK !== "true")
    return incomplete("the leg's permission mode was not confirmed");
  if (env.SCOPE !== "incremental" && env.FULL_DIFF !== "true") {
    return incomplete(
      "the full diff could not be written, so the review saw only part of the pull request",
    );
  }
  const CAP_VALUES = [
    "CHUNK_SUMMARY_CHARS",
    "CHUNK_COMMENTS",
    "CHUNK_SUMMARY_TOTAL",
    "CHUNK_COMMENTS_TOTAL",
  ];
  if (
    chunks > 1 &&
    !CAP_VALUES.every((name) => /^[1-9][0-9]{0,6}$/u.test(env[name] ?? ""))
  ) {
    return incomplete("the job could not read the chunk caps");
  }
  const caps =
    chunks === 1
      ? { summary: 20000, comments: 25 }
      : {
          summary: Math.max(
            400,
            Math.min(
              Math.max(
                Number(env.CHUNK_SUMMARY_CHARS),
                Math.floor(20000 / chunks),
              ),
              Math.floor(Number(env.CHUNK_SUMMARY_TOTAL) / chunks),
            ),
          ),
          comments: Math.max(
            3,
            Math.min(
              Number(env.CHUNK_COMMENTS),
              Math.floor(Number(env.CHUNK_COMMENTS_TOTAL) / chunks),
            ),
          ),
        };
  const MAX_BODY = 3000;
  const MAX_UNCOVERED_RULES = 5;
  const MAX_UNCOVERED_RULE_CHARS = 300;
  const cleanUncoveredRule = (value) => {
    const cleaned = value
      .replace(/<!--[\s\S]*?-->/gu, "")
      .replaceAll("<!--", "&lt;!--")
      .replace(/[\r\n\p{Zl}\p{Zp}]+/gu, " ")
      .replace(/[\p{Cc}\p{Cf}]/gu, "")
      .trim()
      .replace(/^Uncovered rule:\s*/iu, "")
      .trim();
    return cleaned
      ? [...cleaned].slice(0, MAX_UNCOVERED_RULE_CHARS).join("")
      : "";
  };
  const check = (file) => {
    let raw;
    try {
      raw = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      return "the leg wrote no structured output";
    }
    const summary =
      typeof raw?.summary === "string"
        ? raw.summary.replace(/<!--[\s\S]*?-->/gu, "").trim()
        : "";
    if (!Number.isSafeInteger(raw?.findings) || raw.findings < 0)
      return "the review returned no findings count";
    if (!summary) return "the review returned no summary";
    if (summary.length > caps.summary)
      return `the review's summary is over its ${caps.summary}-character cap`;
    if (!Array.isArray(raw.comments) || raw.comments.length > caps.comments)
      return "the review returned no comment list";
    const comments = [];
    const malformed = [];
    for (const c of raw.comments) {
      if (typeof c?.body !== "string" || c.body.trim() === "") {
        core.warning("a review comment with no body was dropped");
        continue;
      }
      const ok =
        typeof c.path === "string" &&
        /^[^/\0][^\0]{0,499}$/u.test(c.path) &&
        Number.isSafeInteger(c.line) &&
        c.line >= 1 &&
        (c.side === "RIGHT" || c.side === "LEFT") &&
        (c.start_line === undefined ||
          (Number.isSafeInteger(c.start_line) &&
            c.start_line >= 1 &&
            c.start_line < c.line));
      if (!ok) {
        malformed.push({
          ...(typeof c.path === "string" && /^[^\0\r\n`]{1,500}$/u.test(c.path)
            ? { path: c.path }
            : {}),
          ...(Number.isSafeInteger(c.line) && c.line >= 1
            ? { line: c.line }
            : {}),
          body: c.body.slice(0, MAX_BODY),
        });
        continue;
      }
      comments.push({
        path: c.path,
        line: c.line,
        side: c.side,
        ...(c.start_line === undefined ? {} : { start_line: c.start_line }),
        body: c.body.slice(0, MAX_BODY),
      });
    }
    let hold;
    if (raw.hold !== undefined) {
      const criteria = raw.hold?.criteria;
      const reason =
        typeof raw.hold?.reason === "string"
          ? raw.hold.reason
              .replace(/<!--[\s\S]*?-->/gu, "")
              .trim()
              .slice(0, 2000)
          : "";
      if (
        !Array.isArray(criteria) ||
        criteria.length === 0 ||
        new Set(criteria).size !== criteria.length ||
        !criteria.every((c) =>
          ["cost", "trust-gate", "critical-security"].includes(c),
        ) ||
        !reason
      ) {
        return "the review's hold is malformed";
      }
      hold = { criteria, reason };
    }
    const uncoveredRules = [];
    if (raw.uncovered_rules !== undefined) {
      if (
        !Array.isArray(raw.uncovered_rules) ||
        raw.uncovered_rules.length > MAX_UNCOVERED_RULES ||
        !raw.uncovered_rules.every((r) => typeof r === "string")
      ) {
        return "the review's uncovered_rules is malformed";
      }
      const seen = new Set();
      for (const entry of raw.uncovered_rules) {
        const cleaned = cleanUncoveredRule(entry);
        if (cleaned && !seen.has(cleaned)) {
          seen.add(cleaned);
          uncoveredRules.push(cleaned);
        }
      }
    }
    if (!Number.isSafeInteger(raw.files_read) || raw.files_read < 0)
      return "the review returned no files_read count";
    const flags =
      summary.match(/^[ \t]*(?:[-*+][ \t]+)?`?manifest \S+: flag/gmu)?.length ??
      0;
    return {
      findings: Math.max(
        raw.findings,
        comments.length + malformed.length,
        flags,
      ),
      filesRead: raw.files_read,
      summary,
      comments,
      malformed,
      hold,
      uncoveredRules,
    };
  };
  const outcomes = String(env.CHUNK_OUTCOMES ?? "").split(",");
  const reviews = [];
  for (const i of indexes) {
    const of = chunks === 1 ? "" : `chunk ${i + 1} of ${chunks}: `;
    if (chunks > 1 && outcomes[i] !== "success")
      return incomplete(`${of}the review step did not succeed`);
    const result = check(fileOf(i, "STRUCTURED_FILE", "structured.json"));
    const unposted = [
      "the leg wrote no structured output",
      "the review returned no summary",
    ].includes(result);
    if (typeof result === "string")
      return incomplete(
        `${of}${result}`,
        unposted ? "review-unposted" : "incomplete",
      );
    reviews.push(result);
  }
  if (!/^[1-9][0-9]{0,8}$/u.test(env.READ_BUDGET ?? ""))
    return incomplete("the job could not read one review's read budget");
  const READ_BUDGET = Number(env.READ_BUDGET);
  const counted =
    env.SCOPE === "incremental" ? env.SCOPE_FILES : env.WHOLE_FILES;
  if (!/^[0-9]{1,6}$/u.test(counted ?? ""))
    return incomplete("the job could not count the changed files in scope");
  let regular = false;
  try {
    regular = fs.lstatSync(env.SCOPE_DIFF).isFile();
  } catch {}
  if (!regular)
    return incomplete(
      "the diff file in scope is missing or not a regular file",
    );
  if (!/^[0-9]{1,12}$/u.test(env.SCOPE_BYTES ?? ""))
    return incomplete("the job could not measure the diff in scope");
  if (!/^[1-9][0-9]{0,5}$/u.test(env.MAX_CHUNK_FILES ?? ""))
    return incomplete(
      "the job could not read the files one review reads whole",
    );
  for (let k = 1; chunks > 1 && k <= chunks; k++) {
    let size = -1;
    try {
      const stat = fs.lstatSync(`${env.CHUNK_DIR}/chunk-${k}.patch`);
      if (stat.isFile()) size = stat.size;
    } catch {}
    if (size < 0 || size > READ_BUDGET) {
      return incomplete(
        `chunk ${k} of ${chunks}: its diff file is missing, not a regular file, or over the read budget`,
      );
    }
  }
  const changed = Number(counted);
  const listed = (value) =>
    /^[0-9]{1,6}$/u.test(value ?? "") ? Number(value) : 0;
  const leftOut = listed(env.COPIES) + listed(env.RENAMES);
  const counts =
    listed(env.COPIES) < changed &&
    leftOut <= changed &&
    (chunks === 1 ||
      (env.EXCLUDED === String(leftOut) &&
        chunkFiles.reduce((sum, n) => sum + Number(n), 0) + leftOut ===
          changed));
  const copies = counts ? listed(env.COPIES) : 0;
  const renames = counts ? listed(env.RENAMES) : 0;
  const skipped = copies + renames;
  core.setOutput("skipped", String(skipped));
  const bytes = Number(
    chunks === 1 &&
      skipped > 0 &&
      env.EXCLUDED === String(skipped) &&
      /^[0-9]{1,12}$/u.test(env.DISTINCT_BYTES ?? "")
      ? env.DISTINCT_BYTES
      : env.SCOPE_BYTES,
  );
  let dataFiles = [];
  if (/^[1-9][0-9]{0,5}$/u.test(env.DATA ?? "")) {
    try {
      if (fs.lstatSync(env.DATA_LIST).isFile())
        dataFiles = fs
          .readFileSync(env.DATA_LIST, "utf8")
          .split("\n")
          .filter(Boolean);
    } catch {}
    if (
      dataFiles.length !== Number(env.DATA) ||
      !dataFiles.every((name) => /^[A-Za-z0-9._/@+-]{1,500}$/u.test(name))
    ) {
      return incomplete(
        "the job could not name the generated data files it left out",
      );
    }
  }
  let binaryFiles = [];
  if (
    env.SCOPE !== "incremental" &&
    /^[1-9][0-9]{0,5}$/u.test(env.BINARY ?? "")
  ) {
    try {
      if (fs.lstatSync(env.BINARY_LIST).isFile())
        binaryFiles = fs
          .readFileSync(env.BINARY_LIST, "utf8")
          .split("\n")
          .filter(Boolean);
    } catch {}
    if (
      binaryFiles.length !== Number(env.BINARY) ||
      !binaryFiles.every((name) => /^[A-Za-z0-9._/@+-]{1,500}$/u.test(name))
    )
      binaryFiles = [];
  }
  const piecesIn = env.CHUNK_PIECES ? String(env.CHUNK_PIECES).split(",") : [];
  let pieceNames = [];
  try {
    pieceNames = env.PIECE_NAMES ? JSON.parse(env.PIECE_NAMES) : [];
  } catch {}
  const cutFiles = /^[1-9][0-9]{0,5}$/u.test(env.SLICED ?? "") && chunks > 1;
  if (
    (cutFiles && piecesIn.length === 0) ||
    (piecesIn.length > 0 &&
      (chunks === 1 ||
        piecesIn.length !== chunks ||
        !piecesIn.every((n) => /^(?:0|[1-9][0-9]{0,5})$/u.test(n)) ||
        !Array.isArray(pieceNames) ||
        pieceNames.length !== chunks ||
        !pieceNames.every(
          (list) =>
            Array.isArray(list) &&
            list.every((name) => typeof name === "string"),
        )))
  ) {
    return incomplete(
      "the job could not read how many cut-file pieces each chunk holds",
    );
  }
  const unitsOf = (i) => Number(chunkFiles[i]) + Number(piecesIn[i] ?? 0);
  const read =
    reviews.reduce(
      (sum, r, i) =>
        sum + (chunks === 1 ? r.filesRead : Math.min(r.filesRead, unitsOf(i))),
      0,
    ) - piecesIn.reduce((sum, n) => sum + Number(n), 0);
  const shortPieces = reviews.flatMap((r, i) =>
    piecesIn.length > 0 && pieceNames[i].length > 0 && r.filesRead < unitsOf(i)
      ? [
          `chunk ${i + 1} of ${chunks} reported files_read ${r.filesRead} of ${unitsOf(i)} and holds ${pieceNames[i].join(", ")}`,
        ]
      : [],
  );
  if (shortPieces.length > 0)
    core.warning(`cut files not read whole: ${shortPieces.join("; ")}`);
  const coverage = {
    read: Math.max(Math.min(read, changed - skipped), 0) + skipped,
    changed,
    ...(renames > 0 ? { renames } : {}),
    ...(dataFiles.length > 0 ? { data_files: dataFiles } : {}),
    ...(binaryFiles.length > 0 ? { binary_files: binaryFiles } : {}),
    ...(chunks === 1 && bytes > READ_BUDGET ? { over_budget: bytes } : {}),
    ...(chunks === 1 && changed - skipped > Number(env.MAX_CHUNK_FILES)
      ? { over_files: changed - skipped }
      : {}),
  };
  const malformed = reviews.flatMap((r) => r.malformed);
  const INLINE = 25;
  const SEVERITY = /^\s*`?severity: (CRITICAL|IMPORTANT|SUGGESTION)`?\s*$/gmu;
  const severity = (body) => {
    const found = [...body.matchAll(SEVERITY)].map((m) => m[1]);
    return found.length === 1 ? found[0] : "CRITICAL";
  };
  const RANK = { CRITICAL: 0, IMPORTANT: 1, SUGGESTION: 2 };
  const plain = (body) => body.replace(/\s+/gu, " ").trim();
  let duplicates = 0;
  let comments = reviews[0].comments;
  let overflow = [];
  if (chunks > 1) {
    const both = new Set();
    const kept = [];
    for (const c of reviews.flatMap((r) => r.comments)) {
      const same = `${c.path}\0${c.line}\0${c.side}\0${plain(c.body).toLowerCase()}`;
      if (both.has(same)) {
        duplicates++;
        continue;
      }
      both.add(same);
      kept.push(c);
    }
    kept.sort((a, b) => RANK[severity(a.body)] - RANK[severity(b.body)]);
    comments = kept.slice(0, INLINE);
    overflow = kept.slice(INLINE);
  }
  const findings = reviews.reduce((sum, r) => sum + r.findings, 0) - duplicates;
  const moved =
    renames > 0
      ? `\n\nVerified renames: ${renames} of ${changed} changed file(s) moved with no content or mode change; they count as read without a read of their unchanged content, and the review was asked to check each new path.`
      : "";
  const ceiling =
    chunks === 1 && /^[1-9][0-9]{0,5}$/u.test(env.OVER_CHUNKS ?? "")
      ? `\n\nChunk ceiling: the diff in scope needs ${env.OVER_CHUNKS} chunks, more than the ceiling of ${env.MAX_CHUNKS}, so it was reviewed unsplit, as a partial review.`
      : "";
  const cutShort =
    shortPieces.length > 0
      ? `\n\nCut files not read whole: ${shortPieces.join("; ")}.`
      : "";
  const CRITICAL_LINE = /^(\s*`?critical-findings: )(\d{1,6})(`?\s*)$/gmu;
  const chunkCritical = reviews.reduce((sum, r) => {
    const counts = [...r.summary.matchAll(CRITICAL_LINE)].map((m) =>
      Number(m[2]),
    );
    const summaryOnly = Math.max(
      r.findings - r.comments.length - r.malformed.length,
      0,
    );
    return (
      sum +
      (counts.length === 1
        ? counts[0]
        : Math.max(
            summaryOnly,
            counts.reduce((a, b) => a + b, 0),
          ))
    );
  }, 0);
  const head =
    chunks === 1
      ? reviews[0].summary
      : reviews
          .map(
            (r, i) =>
              `#### Chunk ${i + 1} of ${chunks} (${chunkFiles[i]} files)\n\n${r.summary.replace(CRITICAL_LINE, "").trim()}`,
          )
          .join("\n\n");
  const summaryOf = (excerpt) => {
    if (chunks === 1) return head + moved + ceiling;
    const ranked = overflow.toSorted(
      (a, b) => RANK[severity(a.body)] - RANK[severity(b.body)],
    );
    let entries;
    if (excerpt > 0) {
      entries = ranked.map((c) => {
        const text = plain(c.body);
        return `- ${severity(c.body)} \`${plain(c.path)}:${c.line}\` (${c.side}): ${text.length > excerpt ? `${text.slice(0, excerpt)}...` : text}`;
      });
    } else {
      const byPath = new Map();
      for (const c of ranked)
        byPath.set(plain(c.path), [...(byPath.get(plain(c.path)) ?? []), c]);
      entries = [...byPath].map(
        ([where, list]) =>
          `- \`${where}\`: ${list.map((c) => `${severity(c.body)} line ${c.line} (${c.side})`).join(", ")}`,
      );
    }
    const critical =
      chunkCritical +
      overflow.filter((c) => severity(c.body) === "CRITICAL").length;
    return (
      [
        head,
        ...(entries.length > 0
          ? [
              "",
              `Findings not posted inline (past the ${INLINE}-comment cap), most severe first:`,
              "",
              ...entries,
            ]
          : []),
        "",
        `critical-findings: ${critical}`,
      ].join("\n") +
      moved +
      ceiling +
      cutShort
    );
  };
  const uncoveredRules = [];
  {
    const seen = new Set();
    for (const r of reviews) {
      for (const rule of r.uncoveredRules ?? []) {
        if (!seen.has(rule) && uncoveredRules.length < MAX_UNCOVERED_RULES) {
          seen.add(rule);
          uncoveredRules.push(rule);
        }
      }
    }
  }
  const holds = reviews.flatMap((r, i) =>
    r.hold ? [{ ...r.hold, chunk: i + 1 }] : [],
  );
  const hold =
    holds.length === 0
      ? undefined
      : chunks === 1
        ? { criteria: holds[0].criteria, reason: holds[0].reason }
        : {
            criteria: [...new Set(holds.flatMap((h) => h.criteria))],
            reason: holds
              .map((h) => `Chunk ${h.chunk}: ${h.reason}`)
              .join("\n")
              .slice(0, 2000),
          };
  const PUBLISH_SUMMARY = 60000;
  const RESERVE = 200;
  const posted = (text) => text.length + 3 * (text.split("<!--").length - 1);
  const demoted = () =>
    comments.reduce(
      (n, c) =>
        n + posted(`- \`${c.path}:${c.line}\` (${c.side}): ${c.body}`) + 1,
      0,
    ) +
    malformed.reduce(
      (n, c) =>
        n + posted(`- \`${c.path ?? ""}:${c.line ?? ""}\`: ${c.body}`) + 1,
      0,
    );
  const reviewOf = (excerpt) => {
    const summary = summaryOf(excerpt);
    const text = JSON.stringify({
      findings,
      coverage,
      summary,
      comments,
      ...(malformed.length > 0 ? { malformed } : {}),
      ...(hold ? { hold } : {}),
      ...(uncoveredRules.length > 0 ? { uncovered_rules: uncoveredRules } : {}),
    });
    const need = posted(summary) + demoted() + RESERVE;
    // The status job gets the review as one environment string, capped at 32 pages (MAX_ARG_STRLEN):
    // https://man7.org/linux/man-pages/man2/execve.2.html
    return {
      text,
      need,
      ok:
        Buffer.byteLength(text, "utf8") <= 100000 &&
        (chunks === 1 || need <= PUBLISH_SUMMARY),
    };
  };
  let review;
  for (;;) {
    for (const excerpt of chunks === 1 ? [0] : [MAX_BODY, 300, 120, 0]) {
      review = reviewOf(excerpt);
      if (review.ok) break;
    }
    if (review.ok || comments.length === 0 || chunks === 1) break;
    overflow = [comments.at(-1), ...overflow];
    comments = comments.slice(0, -1);
  }
  if (!review.ok) {
    if (chunks === 1)
      return incomplete(
        "the review is over 100,000 bytes, too large to pass on",
      );
    return incomplete(
      `the merged review does not fit: ${comments.length + overflow.length} findings need ${review.need} summary characters with every inline comment demoted, over the ${PUBLISH_SUMMARY} publish-review keeps`,
    );
  }
  review = review.text;
  core.setOutput("review", review);
  core.setOutput("verdict", "complete");
  await core.summary
    .addRaw(
      `### review leg\n\n- Findings: ${findings}; comments: ${comments.length}; malformed: ${malformed.length}\n- Chunks: ${chunks}; data files left out: ${dataFiles.length}; verified renames counted as read: ${renames}\n- Turns: ${turns || "?"}\n`,
    )
    .write();
}

module.exports = { run };
