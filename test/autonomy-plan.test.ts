import { describe, expect, it } from "vitest";
import { parsePlan, parseResult } from "../server/autonomy-plan";
import { BotSchema } from "../shared/bot";

const members = ["dev", "qa", "docs"].map(id => BotSchema.parse({
  id, name: id, provider: "local", createdAt: "", updatedAt: "",
  execution: { mode: "local", directory: "/work/export" },
}));
const build = {
  id: "filter", kind: "implement", title: "Add date range", botRef: "dev", reason: "Owns exporter",
  instruction: "Filter exported rows by date", output: "Include both endpoints", dependsOn: [],
};
const design = {
  id: "cases", kind: "research", title: "Design cases", botRef: "qa", reason: "Test specialist",
  instruction: "Derive boundary cases from task", output: "Expected rows per case", dependsOn: [],
};
const check = {
  id: "test", kind: "verify", title: "Test export", botRef: "qa", reason: "Independent reviewer",
  instruction: "Run boundary cases", output: "Actual rows vs expected", dependsOn: [build.id, design.id],
};
const plan = (...steps: unknown[]) => parsePlan(JSON.stringify({ kind: "plan", summary: "Date range", steps }), members);

describe("autonomous assignments", () => {
  it("rejects a model's whitespace-prefixed step key before dispatch", () => {
    const { id, ...step } = build;
    expect(() => plan({ ...step, " id": id }, design, check)).toThrow();
  });

  it("allows parallel test design and implementation before independent verification, regardless of list order", () => {
    expect(plan(check, build, design)).toMatchObject({ steps: [check, build, design] });
    expect(plan(design)).toMatchObject({ steps: [design] });
  });

  it("does not turn answers or clarification into work", () => {
    const answer = { kind: "answer", text: "Exports cover one week." };
    expect(parsePlan(`\`\`\`json\n${JSON.stringify(answer)}\n\`\`\``, members)).toEqual(answer);
    const question = { kind: "question", text: "What timezone?" };
    expect(parsePlan(JSON.stringify(question), members)).toEqual(question);
  });

  it("rejects unknown members, invalid identifiers, internal roles and invalid graphs", () => {
    expect(() => plan({ ...design, botRef: "absent" })).toThrow(/member/);
    expect(() => plan({ ...design, id: "_plan" })).toThrow();
    expect(() => plan({ ...design, kind: "report" })).toThrow();
    expect(() => plan(design, design)).toThrow(/Duplicate/);
    expect(() => plan({ ...design, dependsOn: ["absent"] })).toThrow(/dependency/);
    expect(() => plan(build, check, { ...design, dependsOn: [check.id] })).toThrow(/cycle/);
    expect(() => plan(...Array.from({ length: 13 }, (_, i) => ({ ...design, id: `case${i}` })))).toThrow();
  });

  it("requires exactly one direct verification per implementation and prevents bypass", () => {
    expect(() => plan(build)).toThrow(/Missing verification/);
    expect(() => plan(design, { ...check, dependsOn: [design.id] })).toThrow(/direct/);
    expect(() => plan(build, design, check, { ...check, id: "again" })).toThrow(/one verification/);
    expect(() => plan(build, { ...build, id: "extra" }, { ...check, dependsOn: [build.id, "extra"] })).toThrow(/one verification/);
    expect(() => plan(build, { ...design, dependsOn: [build.id] }, check)).toThrow(/not its implementation/);
  });

  it("excludes both direct and transitive authors from review", () => {
    expect(() => plan(build, design, { ...check, botRef: "dev" })).toThrow(/independent/);
    const manual = { ...build, id: "manual", botRef: "docs", dependsOn: [check.id] };
    const review = { ...check, id: "review", botRef: "dev", dependsOn: [manual.id] };
    expect(() => plan(build, design, check, manual, review)).toThrow(/independent/);
  });
});

describe("work replies", () => {
  it("preserves actionable help requests and observed failures", () => {
    const request = { kind: "blocked", text: "Which timezone does the exporter use?", helperRef: "dev" };
    expect(parseResult(JSON.stringify(request))).toEqual(request);
    const failure = { kind: "failed", text: "Last day: expected 2 rows, received 0" };
    expect(parseResult(JSON.stringify(failure))).toEqual(failure);
  });

  it("never extracts a verdict from commentary or accepts unsafe or ambiguous outputs", () => {
    expect(() => parseResult('Maybe {"kind":"passed","text":"OK"}')).toThrow();
    expect(() => parseResult('{"kind":"passed","text":"OK","helperRef":"dev"}')).toThrow();
    expect(() => parseResult('{"kind":"done","text":"Changed","files":["../secret"]}')).toThrow();
    expect(() => parseResult('{"kind":"done","text":"Changed","files":["export.ts"],"documentId":"doc"}')).toThrow();
  });
});
