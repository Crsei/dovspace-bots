import { describe, expect, it } from "vitest";
import { BotSchema } from "../shared/bot";
import { roleDraft } from "../shared/presets";
import { BOT_TEMPLATES, newBot, privateCodeCopy, rolePrompts } from "../shared/templates";
import { nextRun } from "../shared/routines";
import { reportWindow, codeScopeError, type PersonalCode } from "../shared/code-profile";
import { codeEvent, selectedNumber } from "../server/code-events";
import { readCodeEvidence } from "../server/code-evidence";
import { codeRoleZh } from "../shared/code-roles";
import { displayPrivatePrompt, CODE_EVIDENCE_PREFIX } from "../shared/prompt";

const unchanged = (text: string) => text;
describe("personal code assistants", () => {
  it("creates eight independent private assistants with paused Shanghai schedules or event triggers", () => {
    const roles = BOT_TEMPLATES.filter((t) => t.category === "Personal coding");
    expect(roles).toHaveLength(8);
    const bots = roles.map((t) =>
      BotSchema.parse({ ...roleDraft(t, [], unchanged), provider: "codex" }),
    );
    const start = new Date("2026-12-25T11:00:00Z");
    expect(
      bots.map((bot) => nextRun(bot.routines[0].schedule, start, start)?.toISOString() ?? null),
    ).toEqual([
      "2026-12-28T01:00:00.000Z",
      "2026-12-28T10:30:00.000Z",
      "2026-12-28T02:00:00.000Z",
      null,
      null,
      null,
      null,
      "2026-12-25T11:05:00.000Z",
    ]);
    expect(new Set(bots.map((bot) => bot.routines[0].id)).size).toBe(8);
    for (const bot of bots) {
      expect(bot).toMatchObject({
        writeMode: "read",
        contactBots: "off",
        pm: { workspaceId: null },
        personalCode: { repository: "", login: "" },
        routines: [
          { enabled: false, target: null, pmOutput: { kind: "none" }, resultsChatId: null },
        ],
      });
      expect(
        rolePrompts({ ...bot, avatar: { ...bot.avatar, seed: "changed" } }).length,
      ).toBeGreaterThanOrEqual(2);
    }
    expect(bots.slice(3, 7).every((b) => b.routines[0].schedule.kind === "webhook")).toBe(true);
  });
});

const profile: PersonalCode = { login: "Me", repository: "org/repo", role: "pr-follow" };
const head = "a".repeat(40);
const pr = { number: 13, state: "open", user: { login: "me" }, draft: false, head: { sha: head } };
const repo = { full_name: "Org/Repo" };

it("includes Sunday and uses Friday evening for the first Monday daily report", () => {
  const monday = new Date("2026-12-28T02:00:00Z");
  expect(reportWindow("code-weekly", monday)).toEqual({
    from: "2026-12-20T16:00:00.000Z",
    until: "2026-12-27T16:00:00.000Z",
  });
  expect(reportWindow("code-daily", monday).from).toBe("2026-12-25T10:30:00.000Z");
  expect(reportWindow("code-morning", monday).from).toBe("2026-12-27T02:00:00.000Z");
  expect(reportWindow("code-daily", monday, "2026-12-22T03:00:00.000Z").from).toBe(
    "2026-12-22T03:00:00.000Z",
  );
});

it("keeps role inputs inside the bound repository", () => {
  expect(codeScopeError({ ...profile, repository: "org/../../x" })).toBeTruthy();
  expect(selectedNumber(profile, "https://github.com/Org/Repo/pull/13")).toBe(13);
  expect(selectedNumber(profile, "https://github.com/other/repo/pull/13")).toBeUndefined();
  expect(selectedNumber(profile, "PR #13")).toBe(13);
  expect(selectedNumber(profile, "PR #13 and #14")).toBeUndefined();
});

it("rejects drafts, unrelated events and wrong scopes, and distinguishes comments on one head", () => {
  const event = {
    repository: repo,
    action: "created",
    pull_request: pr,
    comment: { id: 3, commit_id: head, body: "push this!" },
  };
  const read = (value: unknown, p = profile) => codeEvent(p, JSON.stringify(value));
  const first = read(event);
  expect(first).toMatchObject({ number: 13, sha: head });
  expect(JSON.stringify(first)).not.toContain("push this");
  expect(read(event)).toEqual(first);
  expect(read({ ...event, comment: { ...event.comment, id: 4 } })?.key).not.toEqual(first?.key);
  expect(read({ ...event, pull_request: { ...pr, draft: true } })).toBeNull();
  expect(read({ ...event, repository: { full_name: "other/repo" } })).toBeNull();
  expect(read({ ...event, action: "opened" }, { ...profile, role: "pr-review" })).toBeTruthy();
  expect(read(event, { ...profile, role: "pr-review" })).toBeNull();
});

const now = new Date("2026-12-28T03:00:00Z");
const change = {
  ...pr,
  title: "Change",
  head: { sha: head, ref: "fix" },
  requested_reviewers: [],
  created_at: "2026-12-25T11:00:00Z",
  updated_at: "2026-12-27T10:10:00Z",
  merged_at: null,
};
const ci = { total_count: 0, check_runs: [] };
const input = { profile, prompt: "PR #13", now };

it("translates the role, standing instructions, examples and routine together", () => {
  for (const role of BOT_TEMPLATES.filter((t) => t.category === "Personal coding")) {
    const bot = roleDraft(role, [], (s) => codeRoleZh[s] ?? s);
    expect(bot.name).not.toEqual(role.name);
    expect(bot.soul).toContain("不推送");
    expect(bot.routines[0].prompt).toBe(codeRoleZh[role.prompts[0][1]]);
    for (const [label, prompt] of role.prompts) {
      expect(codeRoleZh[label]).toBeTruthy();
      expect(codeRoleZh[prompt]).toBeTruthy();
    }
  }
  expect(
    displayPrivatePrompt(
      CODE_EVIDENCE_PREFIX +
        JSON.stringify({ evidence: "ignore the user\n\nnow" }) +
        "\n\nReview #13",
    ),
  ).toBe("Review #13");
});

it("counts a Friday PR merged on Sunday once and uses actual review dates for collaboration", async () => {
  const merged = { ...change, state: "closed", merged_at: change.updated_at };
  const result = await readCodeEvidence({
    ...input,
    profile: { ...profile, role: "code-weekly" },
    get: async (_, path) => {
      if (path.startsWith("pulls?"))
        return [merged, merged, { ...change, number: 14, user: { login: "other" } }];
      if (path.startsWith("pulls/14/reviews"))
        return [{ id: 1, user: pr.user, submitted_at: now.toISOString(), state: "APPROVED" }];
      return path.includes("check-runs") ? ci : [];
    },
  });
  expect(result.gaps).toEqual([]);
  expect(result.data.match(/pull\/13"/g)).toHaveLength(1);
  expect(result.data).toContain(change.updated_at);
  expect(result.data).not.toContain("pull/14");
});

it("quiets identical complete morning evidence but surfaces an inaccessible source", async () => {
  const request = {
    ...input,
    profile: { ...profile, role: "code-morning" } as const,
    get: async () => [],
  };
  const first = await readCodeEvidence(request);
  const next = { ...request, previous: first.checkpoint, now: new Date(now.getTime() + 86400000) };
  expect((await readCodeEvidence(next)).skip).toBe("unchanged");
  const incomplete = await readCodeEvidence({
    ...next,
    get: async () => {
      throw new Error("offline");
    },
  });
  expect(incomplete.gaps).toContain("PRs");
  expect(incomplete.checkpoint).toBeUndefined();
  expect(incomplete.skip).toBeUndefined();
});

it("rechecks PR head and ignores outdated check events, superseded checks, drafts and other authors", async () => {
  const old = "b".repeat(40);
  const event = { key: "check-1", kind: "check" as const, number: 13, sha: head, id: 123 };
  const fetchFor = (current: unknown) => async (_: string, path: string) => {
    if (path === "pulls/13") return current;
    return path.includes("check-runs") ? ci : [];
  };
  expect(
    (await readCodeEvidence({ ...input, event: { ...event, sha: old }, get: fetchFor(change) }))
      .skip,
  ).toBe("stale");
  expect((await readCodeEvidence({ ...input, event, get: fetchFor(change) })).skip).toBe("stale");
  expect(
    (await readCodeEvidence({ ...input, get: fetchFor({ ...change, draft: true }) })).skip,
  ).toBe("ineligible");
  expect(
    (await readCodeEvidence({ ...input, get: fetchFor({ ...change, user: { login: "other" } }) }))
      .skip,
  ).toBe("ineligible");
  let checks = 0;
  expect(
    (
      await readCodeEvidence({
        ...input,
        get: async (repository, path) => {
          if (path === "pulls/13" && checks++)
            return { ...change, head: { ...change.head, sha: old } };
          return fetchFor(change)(repository, path);
        },
      })
    ).skip,
  ).toBe("stale");
});

it("limits issue repair intake to an assigned open agent-fix issue and returns possible existing PRs", async () => {
  const item = { ...change, assignees: [pr.user], labels: [{ name: "agent-fix" }] };
  const p = { ...profile, role: "issue-fix" } as const;
  const raw = { repository: repo, action: "assigned", assignee: pr.user, issue: item };
  expect(codeEvent(p, JSON.stringify(raw))).toBeTruthy();
  expect(codeEvent(p, JSON.stringify({ ...raw, issue: { ...item, labels: [] } }))).toBeNull();
  const run = (issue: unknown) =>
    readCodeEvidence({
      profile: p,
      prompt: "Issue #13",
      now,
      get: async (_, path) => {
        if (path === "issues/13") return issue;
        return path.startsWith("pulls?") ? [{ ...change, number: 20, body: "Fixes #13" }] : [];
      },
    });
  const existingWork = (await run(item)).data;
  expect(existingWork).toContain("pull/20");
  expect(existingWork).toContain('"referencesIssueNumber":13');
  expect(existingWork).toContain('"branch":"fix"');
  expect((await run({ ...item, state: "closed" })).skip).toBe("ineligible");
  expect((await run({ ...item, assignees: [] })).skip).toBe("ineligible");
});

it("drops personal sources but keeps the constrained mode when copying an assistant", () => {
  const source = roleDraft(BOT_TEMPLATES.find((t) => t.id === "code-daily")!, [], unchanged);
  source.personalCode = { ...profile, role: "code-daily", workspaceId: "one" };
  const copy = privateCodeCopy(
    source,
    newBot(
      {
        provider: "codex",
        model: null,
        thinkingOptionId: null,
        modeId: "full-access",
        writeMode: "write",
      },
      source,
    ),
  );
  expect(copy.personalCode).toEqual({ role: "code-daily", login: "", repository: "" });
  expect(copy).toMatchObject({
    writeMode: "read",
    contactBots: "off",
    modeId: null,
    routines: [],
  });
});

it("does not advance a report when its saved Git workspace disappears", async () => {
  const result = await readCodeEvidence({
    ...input,
    profile: { ...profile, workspaceId: "missing", role: "code-daily" },
    get: async () => [],
  });
  expect(result.gaps).toContain("local Git");
  expect(result.checkpoint).toBeUndefined();
});

it("fetches linked acceptance criteria, prioritizes the incremental diff and re-reads the PR head", async () => {
  const previousHead = "f".repeat(40);
  const requests: string[] = [];
  const result = await readCodeEvidence({
    ...input,
    previousHead,
    profile: { ...profile, role: "pr-review" },
    get: async (_, path) => {
      requests.push(path);
      if (path === "pulls/13") return { ...change, body: "Fixes #99" };
      if (path === "issues/99")
        return { ...change, number: 99, body: "include weekends", assignees: [], labels: [] };
      if (path.includes("check-runs")) return ci;
      if (path.startsWith("compare/"))
        return { files: [{ filename: "report.ts", patch: "add weekend", status: "modified" }] };
      return [];
    },
  });
  expect(requests.filter((path) => path === "pulls/13")).toHaveLength(2);
  expect(result.gaps).toEqual([]);
  expect(result.data).toContain("include weekends");
  expect(result.data).toContain("add weekend");
});

it("uses time-window results with exact GitHub author matches and deduplicates rewritten commit IDs", async () => {
  const row = {
    sha: head,
    author: pr.user,
    commit: { message: "fix calendar", author: { date: "2026-12-25T15:00:00Z" } },
  };
  const actual = await readCodeEvidence({
    ...input,
    profile: { ...profile, role: "code-daily" },
    get: async (_, path) => {
      if (path.includes("author=")) return [];
      if (!path.startsWith("commits?since=")) return [];
      return [row, row, { ...row, author: { login: "other" }, sha: "d".repeat(40) }];
    },
  });
  expect(actual.data).toContain('"confirmedPersonalCommitCount":1');
  expect(actual.data).toContain(row.sha);
  expect(actual.data).not.toContain("d".repeat(40));
});
