import { describe, expect, it } from "vitest";
import { pmEntityUrl, pmNotificationsUrl, pmProjectUrl, pmTaskDisplayUrl, pmWorkspaceUrl } from "../shared/pm-links";

describe("PM deep links", () => {
  it("opens the selected task's Display scope without injecting other filters", () => {
    expect(pmTaskDisplayUrl("https://pm.test/site/", "ws/1", "PRJ #2", "TASK-1&batch=other")).toBe(
      "https://pm.test/site/pm/ws%2F1/projects/PRJ%20%232/displays?view=display&focus=TASK-1%26batch%3Dother",
    );
  });
  it("uses the workspace id as the route slug", () => {
    expect(pmWorkspaceUrl("http://pm.test/", "ws-1")).toBe("http://pm.test/pm/ws-1/dashboard");
    expect(pmProjectUrl("http://pm.test", "ws-1", "PRJ-1")).toBe("http://pm.test/pm/ws-1/projects/PRJ-1");
    expect(pmEntityUrl("http://pm.test", "ws-1", "PRJ-1", "TASK-1")).toBe(
      "http://pm.test/pm/ws-1/projects/PRJ-1/entities/TASK-1",
    );
    expect(pmEntityUrl("http://pm.test", "ws-1", null, "TASK-1")).toBe("http://pm.test/pm/ws-1/entities/TASK-1");
    expect(pmNotificationsUrl("http://pm.test", "ws-1")).toContain("/notifications");
  });
});
