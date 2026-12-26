import type { ProductProposal } from "../shared/product-proposal";
import { pmEntityUrl, pmProjectUrl, pmWorkspaceUrl } from "../shared/pm-links";

/** Re-proposal returns a new pending row, while consuming the original row's retry privilege. */
export function mergeProposalResult(rows: ProductProposal[], previousId: string, result: ProductProposal): ProductProposal[] {
  let found = false;
  const next = rows.map(row => {
    if (row.id === result.id) { found = true; return result; }
    return row.id === previousId ? { ...row, canRepropose: false } : row;
  });
  if (!found) next.unshift(result);
  return next;
}

/** Only link a target which the server could resolve under the current bot and PM access. */
export function proposalUrl(p: ProductProposal, baseUrl: string | null): string | null {
  if (!baseUrl) return null;
  const { workspaceId, projectId, objectRef } = p.target;
  if (p.objectName && objectRef) return pmEntityUrl(baseUrl, workspaceId, projectId, objectRef);
  if (p.projectName && projectId) return pmProjectUrl(baseUrl, workspaceId, projectId);
  return p.workspaceName ? pmWorkspaceUrl(baseUrl, workspaceId) : null;
}
