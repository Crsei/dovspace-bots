import { describe, expect, it } from "vitest";
import { parsePlaybookTriggers, playbookPrompt } from "../shared/playbooks";

const guide = { id: "release", name: "Release", triggers: ["QA", "发布检查"], instructions: "Follow the release checklist." };

describe("playbook process instructions", () => {
  it("matches words and unsegmented Chinese without matching English substrings", () => {
    expect(playbookPrompt("Do a QA pass", [guide])).toContain(guide.instructions);
    expect(playbookPrompt("请做发布检查再回复", [guide])).toContain(guide.instructions);
    expect(playbookPrompt("Check the Qatar date", [guide])).toBeNull();
  });

  it("keeps matched instructions bounded", () => {
    const playbooks = Array.from({ length: 6 }, (_, i) => ({ ...guide, id: String(i), name: `Guide ${i}`, instructions: "x".repeat(12_000) }));
    const prompt = playbookPrompt("QA", playbooks);
    expect(prompt?.match(/x/g)?.length).toBe(24_000);
    expect(prompt).not.toContain("Guide 2");
  });

  it("accepts Chinese comma-separated trigger phrases", () => {
    expect(parsePlaybookTriggers("月份结账，QA\n月份结账")).toEqual(["月份结账", "QA"]);
  });
});
