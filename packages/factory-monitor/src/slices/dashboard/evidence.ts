import type {
  CorrelatedTraceTimeline,
  TraceSpanNode,
} from "../../shared/types.ts";
import type { DashboardViewModel as Model } from "./dashboard-model.ts";

export function attributedRepository(
  vm: Model,
  t: CorrelatedTraceTimeline,
  s: TraceSpanNode,
) {
  if (s.entityKind === "repo" && s.entityId) return s.entityId;
  if (t.entityKind === "repo" && t.entityId) return t.entityId;
  return vm.snapshot.status.repositories.find((r) =>
    s.name.endsWith(`(${r.repository})`),
  )?.repository;
}

export function repositorySpans(vm: Model, repo: string) {
  return vm.snapshot.traces.traces.flatMap((t) =>
    t.spans.filter((s) => attributedRepository(vm, t, s) === repo),
  );
}

const categories: Record<string, string> = {
  "pr-blocker": "Blocked PR",
  "draft-pr": "Draft PR",
  "ci-hold-churn": "Repeated CI holds",
  "lead-time": "Lead time",
  "perf-budget": "Slow checks",
  "merge-queue": "Merge queue",
  tokens: "Token usage",
};

export function categoryName(id: string) {
  return Object.hasOwn(categories, id)
    ? (categories[id] ?? id)
    : id.replaceAll("-", " ");
}
