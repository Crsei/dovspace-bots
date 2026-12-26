import { z } from "zod";
import type { PersonalCode } from "../shared/code-profile";
import { codeEvent, sha, type CodeEvent } from "./code-events";
import { github } from "./code-evidence";

export const WATCH_INTERVAL = 15 * 60_000;
const numberId = z.number().int().positive();
const actor = z.object({ login: z.string() });
const pr = z.object({
  number: numberId,
  state: z.string(),
  draft: z.boolean(),
  head: z.object({ sha }),
  user: actor.nullable(),
});
const issue = z.object({
  number: numberId,
  state: z.string(),
  updated_at: z.string(),
  pull_request: z.unknown().optional(),
  assignees: z.array(actor),
  labels: z.array(z.object({ name: z.string() })),
});
const checks = z.object({
  total_count: z.number(),
  check_runs: z.array(
    z.object({
      id: numberId,
      head_sha: sha,
      conclusion: z.string().nullable(),
    }),
  ),
});
const review = z.object({ id: numberId, commit_id: sha.nullish(), state: z.string() });
const comment = z.object({ id: numberId, commit_id: sha.nullish() });
type Pull = z.infer<typeof pr>;
export interface WatchResult {
  events: CodeEvent[];
  limited: boolean;
}

// One set of anonymous reads per repository per scheduler tick. A poll produces the
// same compact identifiers as a webhook, never an instruction or a write permission.
export function githubWatch(now: Date, get = github) {
  const cache = new Map<string, Promise<unknown>>();
  function read(repository: string, path: string) {
    const key = repository.toLowerCase() + "/" + path;
    const previous = cache.get(key);
    if (previous) return previous;
    const abort = new AbortController();
    const timeout = setTimeout(() => abort.abort(), 8000);
    timeout.unref();
    const pending = get(repository, path, abort.signal).finally(() => clearTimeout(timeout));
    cache.set(key, pending);
    return pending;
  }
  return async (scope: PersonalCode): Promise<WatchResult> => {
    const { repository, role, login } = scope;
    const result: WatchResult = { events: [], limited: false };
    const add = (input: Record<string, unknown>) => {
      const hint = codeEvent(
        scope,
        JSON.stringify({ repository: { full_name: repository }, ...input }),
      );
      if (hint) result.events.push(hint);
    };
    if (role.startsWith("issue-")) {
      const items = z
        .array(issue)
        .parse(await read(repository, "issues?state=open&sort=updated&direction=desc&per_page=50"));
      result.limited = items.length === 50;
      for (const row of items) {
        if (row.pull_request) continue;
        if (role === "issue-fix") add({ action: "assigned", issue: row, assignee: { login } });
        else add({ action: "edited", issue: row });
      }
      return result;
    }
    const pulls = z
      .array(pr)
      .parse(await read(repository, "pulls?state=open&sort=updated&direction=desc&per_page=50"));
    result.limited = pulls.length === 50;
    if (role === "pr-review") {
      for (const row of pulls) add({ action: "synchronize", pull_request: row });
      return result;
    }
    const own = pulls.filter(
      (p) => !p.draft && p.user?.login.toLowerCase() === login.toLowerCase(),
    );
    // Rotate through my open branches, bounding the public API cost even on a busy project.
    if (own.length) await feedback(own[Math.floor(now.getTime() / WATCH_INTERVAL) % own.length]);
    return result;

    async function feedback(p: Pull) {
      const base = "pulls/" + p.number;
      const ci = checks.parse(
        await read(repository, "commits/" + p.head.sha + "/check-runs?per_page=100"),
      );
      const reviews = z.array(review).parse(await read(repository, base + "/reviews?per_page=100"));
      const comments = z
        .array(comment)
        .parse(await read(repository, base + "/comments?per_page=100&sort=created&direction=desc"));
      if (
        ci.total_count > ci.check_runs.length ||
        reviews.length === 100 ||
        comments.length === 100
      )
        result.limited = true;
      for (const c of ci.check_runs)
        if (c.head_sha === p.head.sha)
          add({ action: "completed", check_run: { ...c, pull_requests: [{ number: p.number }] } });
      for (const r of reviews)
        if (r.state === "CHANGES_REQUESTED")
          add({
            action: "submitted",
            pull_request: p,
            review: { ...r, state: "changes_requested" },
          });
      for (const c of comments) add({ action: "created", pull_request: p, comment: c });
    }
  };
}
