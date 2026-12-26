/** PM's web app accepts the workspace UUID as its route slug. */
export function pmWorkspaceUrl(baseUrl: string, workspaceId: string): string {
  return `${baseUrl.replace(/\/+$/, "")}/pm/${encodeURIComponent(workspaceId)}/dashboard`;
}

export function pmProjectUrl(baseUrl: string, workspaceId: string, projectId: string): string {
  return `${baseUrl.replace(/\/+$/, "")}/pm/${encodeURIComponent(workspaceId)}/projects/${encodeURIComponent(projectId)}`;
}

export function pmEntityUrl(
  baseUrl: string,
  workspaceId: string,
  projectId: string | null,
  entityId: string,
): string {
  const root = `${baseUrl.replace(/\/+$/, "")}/pm/${encodeURIComponent(workspaceId)}`;
  return projectId
    ? `${root}/projects/${encodeURIComponent(projectId)}/entities/${encodeURIComponent(entityId)}`
    : `${root}/entities/${encodeURIComponent(entityId)}`;
}

export function pmTaskDisplayUrl(baseUrl: string, workspaceId: string, projectId: string, taskId: string): string {
  return `${pmProjectUrl(baseUrl, workspaceId, projectId)}/displays?view=display&focus=${encodeURIComponent(taskId)}`;
}

export function pmNotificationsUrl(baseUrl: string, workspaceId: string): string {
  return `${baseUrl.replace(/\/+$/, "")}/pm/${encodeURIComponent(workspaceId)}/notifications`;
}
