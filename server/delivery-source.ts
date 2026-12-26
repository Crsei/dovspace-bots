import { z } from "zod";
import { CandidateSchema, type DeliveryProof, type MeasurementSchema } from "../shared/delivery";
import { WorkScopeSchema, type WorkScope } from "../shared/work-scope";

export interface ProductionEvidence {
  scope: WorkScope; deployment: DeliveryProof; check: DeliveryProof; checkedDeploymentRef: string;
  baseline: { measurement: z.infer<typeof MeasurementSchema>; evidenceTaskRef: string; at: string };
  approval: { candidate: string; recordRef: string; approverId: string; implementerId: string;
    implementerRef: string; approverName: string; role: "release-approver"; approvedAt: string };
}

/** Server-only trust boundary. Neither a receipt for a PM write nor a host-entered name is an approval. */
export interface ReleaseAuthority {
  availability(scope: WorkScope): { staging: boolean; production: boolean };
  staging(scope: WorkScope, recordRef: string): Promise<DeliveryProof>;
  production?(scope: WorkScope, recordRef: string, implementerRef: string): Promise<ProductionEvidence>;
}

const binding = z.object({ scope: WorkScopeSchema,
  repository: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_-][A-Za-z0-9_.-]{0,99}$/),
  stagingEnvironment: z.string().trim().min(1).max(200),
  // Only statuses from this configured GitHub App, not any collaborator, attest a staging check.
  appId: z.number().int().positive(),
});
export function sameDeliveryScope(a: WorkScope, b: WorkScope): boolean {
  return a.teamId === b.teamId && a.workspaceId === b.workspaceId && a.projectId === b.projectId;
}
const App = z.object({ id: z.number().int().positive() });
const Deployment = z.object({ id: z.number().int().positive(), sha: CandidateSchema, environment: z.string(),
  production_environment: z.literal(false), performed_via_github_app: App });
const Status = z.object({ state: z.literal("success"), environment: z.string(), created_at: z.iso.datetime(), log_url: z.string(), performed_via_github_app: App });
const Workflow = z.object({ id: z.number().int().positive(), head_sha: CandidateSchema, status: z.literal("completed"),
  conclusion: z.literal("success"), run_attempt: z.number().int().positive() });

/** Read-only GitHub Deployments API, pinned host and routes. Refuse redirects, arbitrary log URLs and response output. */
export class GithubStagingAuthority implements ReleaseAuthority {
  private readonly bindings: z.infer<typeof binding>[];
  constructor(config = process.env.DOVSPACE_DELIVERY_GITHUB_BINDINGS, private readonly token = process.env.DOVSPACE_DELIVERY_GITHUB_TOKEN) {
    try { this.bindings = z.array(binding).max(256).parse(config ? JSON.parse(config) : []); }
    catch { this.bindings = []; console.warn("dovspace-bots: staging evidence configuration is invalid"); }
  }
  private forScope(scope: WorkScope) {
    const bindings = this.bindings.filter(row => sameDeliveryScope(row.scope, scope));
    return this.token && bindings.length === 1 ? bindings[0] : undefined;
  }
  availability(scope: WorkScope) { return { staging: !!this.forScope(scope), production: false }; }
  async staging(scope: WorkScope, recordRef: string): Promise<DeliveryProof> {
    const config = this.forScope(scope);
    if (!config || !/^[1-9][0-9]{0,15}$/.test(recordRef)) throw new Error("Staging evidence is unavailable.");
    const url = `https://api.github.com/repos/${config.repository}/deployments/${recordRef}`;
    const controller = new AbortController();
    const deadline = setTimeout(() => controller.abort(),7000);
    const get = async (endpoint: string) => {
      const response = await fetch(endpoint, { redirect: "error", signal: controller.signal, headers: {
        Accept: "application/vnd.github+json", Authorization: `Bearer ${this.token}`, "X-GitHub-Api-Version": "2022-11-28",
      } });
      if (!response.ok || !response.body) throw new Error("Staging evidence is unavailable.");
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let bytes = 0, body = "";
      try {
        for (;;) {
          const {done,value} = await reader.read();
          if (done) break;
          if ((bytes += value.byteLength) > 512 * 1024) {
            await reader.cancel();
            throw new Error("Staging report exceeds the size limit.");
          }
          body += decoder.decode(value,{stream:true});
        }
      } finally { reader.releaseLock(); }
      return JSON.parse(body + decoder.decode()) as unknown;
    };
    try {
      const [deployment, [status]] = await Promise.all([get(url).then(row => Deployment.parse(row)),
        get(`${url}/statuses?per_page=1`).then(rows => z.tuple([Status]).parse(rows))]);
      if (String(deployment.id) !== recordRef || deployment.environment !== config.stagingEnvironment ||
          status.environment !== config.stagingEnvironment || deployment.performed_via_github_app.id !== config.appId ||
          status.performed_via_github_app.id !== config.appId) throw new Error();
      // A raw deployment payload or arbitrary target_url is not a product report. Follow only the
      // run identifier in this repository's trusted status, and read it via the pinned API origin.
      const runPrefix = `https://github.com/${config.repository}/actions/runs/`;
      if (!status.log_url.startsWith(runPrefix)) throw new Error();
      const match = /^([1-9]\d{0,15})(?:\/job\/[1-9]\d{0,15}|\/attempts\/([1-9]\d{0,5}))?\/?$/.exec(status.log_url.slice(runPrefix.length));
      if (!match) throw new Error();
      const attempt = match[2] ? `/attempts/${match[2]}` : "";
      const run = Workflow.parse(await get(`https://api.github.com/repos/${config.repository}/actions/runs/${match[1]}${attempt}`));
      if (String(run.id) !== match[1] || run.head_sha !== deployment.sha || (match[2] && String(run.run_attempt) !== match[2])) throw new Error();
      return { recordRef, candidate: deployment.sha, at: status.created_at, title: config.stagingEnvironment,
        url: `${runPrefix}${run.id}/attempts/${run.run_attempt}` };
    } catch { throw new Error("A successful staging check for this project could not be verified."); }
    finally { clearTimeout(deadline); controller.abort(); }
  }
}
