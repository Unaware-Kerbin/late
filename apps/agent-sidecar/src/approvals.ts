import { randomUUID } from "node:crypto";
import type { ApprovalDecision, ApprovalKind, PendingApproval } from "./types.js";

type Waiter = {
  pending: PendingApproval;
  conversationId: string;
  resolve: (d: ApprovalDecision) => void;
  reject: (e: Error) => void;
};

const waiters = new Map<string, Waiter>();
const alwaysAllow = new Map<string, Set<string>>();

function key(kind: ApprovalKind, fingerprint: string): string {
  return `${kind}:${fingerprint}`;
}

export function isAlwaysAllowed(
  conversationId: string,
  kind: ApprovalKind,
  fingerprint: string,
  linux: boolean,
): boolean {
  if (linux) return false;
  return alwaysAllow.get(conversationId)?.has(key(kind, fingerprint)) ?? false;
}

export function rememberAlways(
  conversationId: string,
  kind: ApprovalKind,
  fingerprint: string,
  linux: boolean,
): void {
  if (linux) return;
  const set = alwaysAllow.get(conversationId) ?? new Set();
  set.add(key(kind, fingerprint));
  alwaysAllow.set(conversationId, set);
}

export function requestApproval(
  pending: Omit<PendingApproval, "proposalId">,
  conversationId = "",
): {
  proposal: PendingApproval;
  promise: Promise<ApprovalDecision>;
} {
  const proposalId = randomUUID();
  const full: PendingApproval = { ...pending, proposalId };
  const promise = new Promise<ApprovalDecision>((resolve, reject) => {
    waiters.set(proposalId, { pending: full, conversationId, resolve, reject });
  });
  return { proposal: full, promise };
}

export function getPending(proposalId: string): PendingApproval | undefined {
  return waiters.get(proposalId)?.pending;
}

export function listPending(): PendingApproval[] {
  return [...waiters.values()].map((w) => w.pending);
}

export function parseApprovalDecision(value: unknown): ApprovalDecision | null {
  if (!value || typeof value !== "object") return null;
  const { proposalId, allow, alwaysAllow, answer } = value as Record<string, unknown>;
  if (typeof proposalId !== "string" || !proposalId.trim() || typeof allow !== "boolean") return null;
  if (alwaysAllow !== undefined && typeof alwaysAllow !== "boolean") return null;
  if (answer !== undefined && typeof answer !== "string") return null;
  return { proposalId, allow, alwaysAllow: allow && alwaysAllow === true, answer };
}

export function decide(decision: ApprovalDecision): boolean {
  const w = waiters.get(decision.proposalId);
  if (!w) return false;
  waiters.delete(decision.proposalId);
  w.resolve(decision);
  return true;
}

/** Cancel pending Approves for one chat turn only — other conversationIds stay gated. */
export function cancelConversation(conversationId: string, reason: string): void {
  if (!conversationId) return;
  for (const [id, w] of waiters) {
    if (w.conversationId !== conversationId) continue;
    w.reject(new Error(reason));
    waiters.delete(id);
  }
}

export function cancelAll(reason: string): void {
  for (const [id, w] of waiters) {
    w.reject(new Error(reason));
    waiters.delete(id);
  }
}
