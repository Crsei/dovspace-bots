import { createHash } from "node:crypto";
import { z } from "zod";
import type { PersonalCode } from "../shared/code-profile";

const itemNumber = z.number().int().positive();
export const sha = z.string().regex(/^[a-f0-9]{40}$/);
const actor = z.object({ login: z.string() });
const commentSchema = z.object({
  id: itemNumber,
  commit_id: sha.optional(),
  updated_at: z.string().optional(),
});
const payload = z.object({
  repository: z.object({ full_name: z.string() }),
  action: z.string(),
  pull_request: z
    .object({
      number: itemNumber,
      state: z.literal("open"),
      draft: z.literal(false),
      head: z.object({ sha }),
    })
    .optional(),
  check_run: z
    .object({
      id: itemNumber,
      head_sha: sha,
      conclusion: z.enum(["failure", "timed_out", "action_required"]),
      pull_requests: z.array(z.object({ number: itemNumber })).length(1),
    })
    .optional(),
  review: commentSchema.extend({ state: z.literal("changes_requested") }).optional(),
  comment: commentSchema.optional(),
  issue: z
    .object({
      number: itemNumber,
      state: z.literal("open"),
      pull_request: z.never().optional(),
      updated_at: z.string(),
      assignees: z.array(actor),
      labels: z.array(z.object({ name: z.string() })),
    })
    .optional(),
  assignee: actor.optional(),
  label: z.object({ name: z.string() }).optional(),
});

export interface CodeEvent {
  number: number;
  sha?: string;
  key: string;
  kind: "pr" | "review" | "check" | "comment" | "issue" | "assignment";
  id?: number;
}
export const digest = (data: unknown) =>
  createHash("sha256").update(JSON.stringify(data)).digest("hex");

/** Webhooks are hints only. Never forward the sender, body, paths, credentials or URLs. */
export function codeEvent(scope: PersonalCode, text: string): CodeEvent | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  const parsed = payload.safeParse(raw);
  if (!scope.login || !scope.repository || !parsed.success) return null;
  const {
    repository,
    action,
    pull_request: pr,
    check_run: check,
    issue,
    review,
    comment,
    label,
    assignee,
  } = parsed.data;
  if (repository.full_name.toLowerCase() !== scope.repository.toLowerCase()) return null;
  const make = (
    kind: CodeEvent["kind"],
    n: number,
    version: string,
    id?: number,
    updated?: string,
  ) => ({
    kind,
    number: n,
    id,
    sha: issue ? undefined : version,
    key: digest([scope, kind, n, version, id, updated]),
  });
  if (issue) return issueHint();
  if (
    scope.role === "pr-review" &&
    pr &&
    !issue &&
    ["opened", "reopened", "synchronize", "ready_for_review"].includes(action)
  )
    return make("pr", pr.number, pr.head.sha);
  if (scope.role === "pr-follow") return followHint();
  return null;

  function followHint() {
    if (action === "completed" && check)
      return make("check", check.pull_requests[0].number, check.head_sha, check.id);
    if (pr && review && action === "submitted" && review.commit_id === pr.head.sha)
      return make("review", pr.number, pr.head.sha, review.id);
    if (pr && comment && action === "created" && comment.commit_id === pr.head.sha)
      return make("comment", pr.number, pr.head.sha, comment.id);
    return null;
  }
  function issueHint() {
    if (!issue || pr || check) return null;
    if (
      scope.role === "issue-triage" &&
      (["opened", "edited", "reopened"].includes(action) ||
        (comment && ["created", "edited"].includes(action)))
    )
      return make("issue", issue.number, issue.updated_at, comment?.id, comment?.updated_at);
    const mine = (user: { login: string }) =>
      user.login.toLowerCase() === scope.login.toLowerCase();
    if (
      scope.role === "issue-fix" &&
      issue.labels.some((item) => item.name === "agent-fix") &&
      issue.assignees.some(mine) &&
      ((action === "assigned" && assignee && mine(assignee)) ||
        (action === "labeled" && label?.name === "agent-fix"))
    )
      return make("assignment", issue.number, issue.updated_at);
    return null;
  }
}

export function selectedNumber(scope: PersonalCode, text: string) {
  const path = scope.role.startsWith("pr-") ? "pull" : "issues";
  const numbers = new Set<number>();
  for (const match of text.matchAll(
    /https?:\/\/github\.com\/([^\s/]+\/[^\s/]+)\/(pull|issues)\/(\d+)\b|(?:^|[\s，。:：])(?:#|(?:PR|Issue)\s*#?)(\d+)\b/gi,
  )) {
    if (
      match[1] &&
      (match[1].toLowerCase() !== scope.repository.toLowerCase() || match[2] !== path)
    )
      return;
    const value = itemNumber.safeParse(Number(match[3] ?? match[4]));
    if (!value.success) return;
    numbers.add(value.data);
  }
  return numbers.size === 1 ? [...numbers][0] : undefined;
}
