import { mkdtemp, mkdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SkillLibrary } from "../server/skill-library";
import { displayPrivatePrompt, expandPrivateCommand } from "../shared/prompt";

const draft = { name: "Release checklist", description: "Review planned release notes", content: "# Review\n\nCheck the summary.\n" };
let home: string;
let pluginData: string;
let library: SkillLibrary;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "dovspace-skill-test-"));
  pluginData = join(home, "plugin-data", "dovspace-bots");
  library = new SkillLibrary(pluginData);
});
afterEach(async () => { await rm(home, { recursive: true, force: true }); });

describe("shared skill review", () => {
  it("keeps drafts out of runtime and rejects stale review after changing the exact content", async () => {
    const original = (await library.manage({ action: "create", draft }))!;
    const { id } = original;
    expect(await library.assigned([id])).toEqual([]);
    expect(await library.readAssigned([id], id)).toBeNull();
    const enabled = (await library.manage({ action: "enable", id, revision: original.revision, sha: original.sha }))!;
    const reopened = new SkillLibrary(pluginData);
    expect(await reopened.readAssigned([id], id)).toMatchObject({ content: draft.content });
    expect(await reopened.readAssigned(["release"], id)).toBeNull();
    expect(await reopened.readAssigned([id], "../../MEMORY.md")).toBeNull();
    expect(await reopened.assigned(["release"])).toEqual([]);

    const updated = (await library.manage({ action: "edit", id, revision: enabled.revision, draft: { ...draft, content: draft.content + "\n" } }))!;
    expect(await reopened.readAssigned([id], id)).toBeNull();
    expect(await reopened.assigned([id])).toEqual([]);
    await expect(library.manage({ action: "enable", id, revision: enabled.revision, sha: enabled.sha })).rejects.toThrow("Skills changed");
    await expect(library.manage({ action: "enable", id, revision: updated.revision, sha: enabled.sha })).rejects.toThrow("current skill SHA");
    const approved = (await library.manage({ action: "enable", id, revision: updated.revision, sha: updated.sha }))!;
    expect(await reopened.readAssigned([id], id)).toMatchObject({ content: draft.content + "\n" });
    const disabled = (await library.manage({ action: "disable", id, revision: approved.revision }))!;
    expect(await reopened.readAssigned([id], id)).toBeNull();
    await library.manage({ action: "delete", id, revision: disabled.revision });
    expect(await reopened.list()).toEqual([]);
    expect(await reopened.readAssigned([id], id)).toBeNull();
  });

  it("keeps GitHub identity on refresh while requiring review for a changed version", async () => {
    const firstCommit = "a".repeat(40);
    let commit = firstCommit;
    const source = { kind: "github", repo: "owner/repo", path: "skill/SKILL.md", ref: "main", blob: "b".repeat(40) } as const;
    const linked = new SkillLibrary(pluginData, async ({ repo, path, ref }) => {
      expect({ repo, path, ref }).toEqual({ repo: source.repo, path: source.path, ref: source.ref });
      return { source: { ...source, commit }, draft };
    });
    const initial = (await linked.manage({ action: "import", source: { repo: source.repo, path: source.path, ref: source.ref } }))!;
    const { id } = initial;
    const approved = (await linked.manage({ action: "enable", id, revision: initial.revision, sha: initial.sha }))!;
    await linked.manage({ action: "refresh", id, revision: approved.revision });
    expect(await linked.readAssigned([id], id)).toMatchObject({ source: { commit: firstCommit } });
    commit = "c".repeat(40);
    await linked.manage({ action: "refresh", id, revision: approved.revision });
    expect(await linked.readAssigned([id], id)).toBeNull();
    expect(await linked.read(id)).toMatchObject({ id, enabled: false, reviewedSha: null, source: { ...source, commit } });
  });

  it("rejects edited bytes or a symlink in place of an approved record", async () => {
    const initial = (await library.manage({ action: "create", draft }))!;
    const { id } = initial;
    await library.manage({ action: "enable", id, revision: initial.revision, sha: initial.sha });
    const path = join(pluginData, "skill-library-v1", `${id.slice("shared:".length)}.json`);
    const approved = await readFile(path, "utf8");
    await writeFile(path, approved.replace("Check the summary.", "Unreviewed instructions."));
    await expect(library.readAssigned([id], id)).rejects.toThrow("does not match its SHA");
    await writeFile(path, approved);
    const external = join(home, "outside.json");
    await rename(path, external);
    await symlink(external, path);
    await expect(library.readAssigned([id], id)).rejects.toThrow("not a valid regular file");
  });

  it("does not create files through a symlinked plugin data directory", async () => {
    const outside = join(home, "outside");
    await mkdir(outside);
    await symlink(outside, join(home, "plugin-data"), "dir");
    await expect(library.manage({ action: "create", draft })).rejects.toThrow("Expected a folder");
    await expect(readFile(join(outside, "dovspace-bots"))).rejects.toMatchObject({ code: "ENOENT" });
  });
});

describe("skill learning", () => {
  it("binds the draft to its bot and chat, checks the SHA, and never approves or recreates a deleted skill", async () => {
    const proposal = await library.propose("bot-1", "chat-1", draft);
    const id = proposal.proposalId;
    expect(await library.list()).toEqual([]);
    expect(await library.readAssigned([id], id)).toBeNull();
    const reopened = new SkillLibrary(pluginData);
    const pending = await reopened.learning({ action: "read", proposal });
    if (pending.status !== "pending") throw new Error("Expected a stored proposal");
    expect(pending.draft).toEqual(draft);
    expect(await reopened.learning({ action: "save", proposal: { ...proposal, botId: "bot-2" }, sha: pending.sha })).toEqual({ status: "missing" });
    expect(await reopened.learning({ action: "read", proposal: { ...proposal, agentId: "chat-2" } })).toEqual({ status: "missing" });
    await expect(reopened.learning({ action: "save", proposal, sha: "0".repeat(64) })).rejects.toThrow("Review the exact proposal");
    const save = { action: "save", proposal, sha: pending.sha } as const;
    expect(await reopened.learning(save)).toEqual({ status: "saved" });
    expect(await reopened.readAssigned([id], id)).toBeNull();
    const skill = (await library.read(id))!;
    expect(skill).toMatchObject({ id, enabled: false, sha: pending.sha, source: { kind: "learned", botId: "bot-1", agentId: "chat-1" } });
    await reopened.manage({ action: "delete", id, revision: skill.revision });
    expect(await reopened.learning(save)).toEqual({ status: "missing" });
  });

  it("preserves memory learning and treats a bare skill command as a reviewable workflow request", () => {
    const skill = expandPrivateCommand("/learn skill");
    expect(skill).toContain("using propose_skill");
    expect(displayPrivatePrompt(skill)).toBe("/learn skill");
    expect(displayPrivatePrompt(expandPrivateCommand("/learn skill Review notes"))).toBe("/learn skill Review notes");
    expect(expandPrivateCommand("/learn skillful editing is useful")).toContain("Remember the following");
  });
});
