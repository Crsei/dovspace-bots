import { callTool, discoverProjects, listTools } from "../server/pm/client";
import { listWorkspaces, readConnection } from "../server/pm/connection";

const connection = readConnection("http://127.0.0.1:3225");
if (!connection.socketPath) throw new Error("Start the local PM development stack before running this smoke check.");
const workspaces = await listWorkspaces(connection);
if (!workspaces.length) throw new Error("No PM workspace is available.");
const tools = await listTools(connection, null);
if (!tools.some((tool) => tool.name === "pm_query" && tool.available)) {
  throw new Error("pm_query is missing from the local PM tool catalog.");
}
for (const workspace of workspaces) {
  const projects = await discoverProjects(connection, workspace);
  const projectId = projects[0]?.id ?? null;
  const record = await callTool(connection, {
    name: "pm_query",
    target: { workspaceId: workspace.id, projectId },
    arguments: { entity: null, projectId, query: null, after: null, limit: 1 },
  });
  if (record.status !== "succeeded") throw new Error(`PM query failed for ${workspace.name}: ${record.error?.message ?? record.status}`);
  console.log(JSON.stringify({ workspace: workspace.name, projects: projects.length, queried: projectId ?? "workspace" }));
}
