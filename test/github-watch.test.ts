import { expect, it } from "vitest";
import { githubWatch } from "../server/github-watch";
import { codeEvent } from "../server/code-events";
const me = { login: "operator" };
const scope = { ...me, repository: "owner/project" };
const head = "a".repeat(40);
const pr = { number: 3, state: "open", draft: false, head: { sha: head }, user: me };
const issue = {
  number: 8,
  state: "open",
  updated_at: "2026-12-02T00:00:00Z",
  labels: [{ name: "agent-fix" }],
  assignees: [me],
};
it("shares reads between four watchers and normalizes GitHub and webhook events identically", async () => {
  const requests: string[] = [];
  const scan = githubWatch(new Date(), async (_, path) => {
    requests.push(path);
    if (path.startsWith("issues?"))
      return [issue, { ...issue, number: 9, assignees: [] }, { ...issue, pull_request: {} }];
    if (path.startsWith("pulls?")) return [pr, { ...pr, draft: true, number: 4 }];
    if (path.includes("check-runs"))
      return {
        total_count: 2,
        check_runs: [
          { id: 11, head_sha: head, conclusion: "failure" },
          { id: 12, head_sha: head, conclusion: "success" },
        ],
      };
    if (path.includes("comments"))
      return [
        { id: 13, commit_id: head },
        { id: 14, commit_id: "b".repeat(40) },
      ];
    return [{ id: 6, state: "CHANGES_REQUESTED", commit_id: head }];
  });
  const review = { ...scope, role: "pr-review" as const };
  const expected = codeEvent(
    review,
    JSON.stringify({
      repository: { full_name: scope.repository },
      action: "opened",
      pull_request: pr,
    }),
  );
  expect((await scan(review)).events).toEqual([expected]);
  expect((await scan({ ...scope, role: "pr-follow" })).events.map((x) => x.id)).toEqual([
    11, 6, 13,
  ]);
  expect((await scan({ ...scope, role: "issue-triage" })).events.map((x) => x.number)).toEqual([
    8, 9,
  ]);
  expect((await scan({ ...scope, role: "issue-fix" })).events.map((x) => x.number)).toEqual([8]);
  expect(requests).toHaveLength(5);
});
it("surfaces missing access instead of returning an empty queue", async () => {
  const scan = githubWatch(new Date(), async () => {
    throw new Error("offline");
  });
  await expect(scan({ ...scope, role: "pr-review" })).rejects.toThrow("offline");
});
