import type { Item, Kind, Status } from "./model";

export type Filter = "all" | Status | "assigned" | "unassigned";
export function reference(repo: { provider: string }, item: Item) {
  return (repo.provider === "gitlab" && item.kind === "pr" ? "!" : "#") + item.number;
}

// Search is local. No query (including pasted terminal text) reaches a CLI.
export function matches(item: Item, query: string) {
  const haystack = [item.title, "#" + item.number, "!" + item.number, "@" + item.author,
    ...item.labels, ...item.assignees.map(user => "@" + user), item.head, item.base].join(" ").toLowerCase();
  return query.toLowerCase().trim().split(/\s+/).every(word => haystack.includes(word));
}

export function groupOf(item: Item): Filter {
  return item.kind === "issue" && item.status === "open" ? item.assignees.length ? "assigned" : "unassigned" : item.status;
}

export function groups(kind: Kind, items: Item[], filter: Filter) {
  const counts = new Map<Filter, number>([["all", items.length]]);
  for (const item of items) {
    const key = groupOf(item);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const order: Filter[] = kind === "pr"
    ? ["all", "ready", "conflict", "changes", "review", "draft", "blocked", "unknown", "merged", "closed"]
    : ["all", "unassigned", "assigned", "closed", "unknown"];
  return order.filter(key => counts.has(key) || key === filter).map(key => ({ key, count: counts.get(key) ?? 0 }));
}

export function appendPage(previous: Item[], page: Item[]) {
  // Updated-at pagination is not a snapshot. An item can cross a page
  // boundary while the user reads. Replace it without duplicating its row.
  const unique = new Map(previous.map(item => [item.number, item]));
  for (const item of page) unique.set(item.number, item);
  return [...unique.values()];
}
