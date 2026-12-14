/**
 * Server-internal proof that the A2A permission gate already approved one
 * forward. It carries no data: its object identity is the credential, so it
 * cannot be rebuilt from message content, metadata or anything a client (or a
 * peer Hub) can send — only code holding the exact reference can present it.
 */
export interface A2APreApproval {
  readonly __a2aPreApproval: true;
}

export interface A2APreApprovalScope {
  conversationId: string;
  toAgentId: string;
}

/**
 * Issues and redeems pre-approvals. A pre-approval is valid for one gate check
 * in the scope it was issued for: redeeming consumes it whether or not the
 * scope matched, and the issuer revokes it once its forward ends.
 */
export class A2APreApprovals {
  private readonly issued = new Map<A2APreApproval, A2APreApprovalScope>();

  issue(scope: A2APreApprovalScope): A2APreApproval {
    const token: A2APreApproval = Object.freeze({ __a2aPreApproval: true as const });
    this.issued.set(token, { ...scope });
    return token;
  }

  /** True only for a live token issued here, used for the first time, in its own scope. */
  redeem(token: A2APreApproval, request: A2APreApprovalScope): boolean {
    const scope = this.issued.get(token);
    if (!scope) return false;
    // Single use: a mismatched presentation burns it too (fail closed).
    this.issued.delete(token);
    return scope.conversationId === request.conversationId && scope.toAgentId === request.toAgentId;
  }

  revoke(token: A2APreApproval): void {
    this.issued.delete(token);
  }

  get size(): number {
    return this.issued.size;
  }
}
