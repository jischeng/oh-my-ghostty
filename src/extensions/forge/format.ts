import { t } from "../../state/i18n";
import type { IconName, IconTone } from "../../ui";
import type { Item, Problem, Repository, Status } from "./model";

export const service = (repo: Repository) => repo.provider === "github" ? "GitHub" : "GitLab";
export const statusLabel = (s: Status) => t(`ext.forge.status.${s}`);

export function indicator(status: Status): { icon: IconName; tone: IconTone } {
  switch (status) {
    case "ready": return { icon: "doneCircle", tone: "status-done" };
    case "open": return { icon: "issue", tone: "status-done" };
    case "closed": return { icon: "doneCircle", tone: "fg-muted" };
    case "merged": return { icon: "gitMerge", tone: "status-working" };
    case "changes": return { icon: "errorCircle", tone: "status-error" };
    case "conflict": return { icon: "warning", tone: "status-error" };
    case "blocked": return { icon: "hand", tone: "status-blocked" };
    case "review": return { icon: "gitPullRequest", tone: "status-working" };
    case "draft": return { icon: "pencil", tone: "fg-muted" };
    case "unknown": return { icon: "question", tone: "fg-muted" };
  }
}

export function age(iso: string, now = Date.now()): string {
  const minutes = Math.floor((now - Date.parse(iso)) / 60000);
  if (!Number.isFinite(minutes)) return "";
  if (minutes < 1) return t("ext.forge.now");
  if (minutes < 60) return t("ext.forge.minutes", { n: minutes });
  if (minutes < 1440) return t("ext.forge.hours", { n: Math.floor(minutes / 60) });
  if (minutes < 1440 * 30) return t("ext.forge.days", { n: Math.floor(minutes / 1440) });
  return new Date(iso).toISOString().slice(0, 10);
}

export function failure(code: Problem, repo: Repository | null) {
  const cli = repo?.provider === "gitlab" ? "glab" : "gh";
  if (code === "missing") return t("ext.forge.error.missing", { cli });
  if (code === "auth") return t("ext.forge.error.auth", { cli, host: repo?.host ?? "" });
  return t(`ext.forge.error.${code}`);
}

export function rowHint(item: Item) {
  return [item.title, statusLabel(item.status), item.updated, ...item.labels].filter(Boolean).join("\n");
}
