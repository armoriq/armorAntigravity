import { toAuditRow as upstreamAuditRow, snapshotAuditContext, type AuditInput as UpstreamInput } from "./core/audit.ts";
import type { ProductConfig } from "./product.ts";
import type { AuditRow } from "./types.ts";

export { clientRowId, DECISION_CODES, fallbackAuditRow, snapshotAuditContext, type AuditSnapshot } from "./core/audit.ts";
export type AuditProduct = Pick<ProductConfig, "slug" | "agentId" | "childSessionKey">;
export type AuditInput = Omit<UpstreamInput, "userId" | "userEmail" | "capability"> & {
  userId?: string | undefined;
  userEmail?: string | undefined;
  capability?: UpstreamInput["capability"] | undefined;
  // The call ran because the signed-in workspace is in Monitor (Quiet or Show in chat).
  orgMonitor?: boolean | undefined;
};

export function toAuditRow(input: AuditInput, product: AuditProduct): AuditRow {
  const snapshot = input.snapshot ?? snapshotAuditContext(input.session!, input.root!, input.decision);
  const { userId, userEmail, capability, orgMonitor, ...captured } = input;
  const row = upstreamAuditRow({ ...captured, ...(userId === undefined ? {} : { userId }), ...(userEmail === undefined ? {} : { userEmail }), ...(capability === undefined ? {} : { capability }) });
  row.agent_id = product.agentId;
  row.client_id = product.slug;
  // A subagent's rows carry the root session id; the child id rides along so the run stays traceable.
  if (snapshot.sessionId !== snapshot.rootSessionId) {
    delete row.input._opencode_session;
    row.input[product.childSessionKey] = snapshot.sessionId;
  }
  // Outside workspace Monitor a stop decision on a call that ran means it was approved, so there is no would_be.
  if (orgMonitor !== true) {
    delete row.would_be;
    delete row.would_be_code;
    delete row.would_be_reason;
  }
  return row;
}
