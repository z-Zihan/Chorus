import { describe, expect, it } from "vitest";
import { A2APreApprovals, type A2APreApproval } from "./pre-approvals";

const scope = { conversationId: "conversation-1", toAgentId: "hub-1:reviewer" };

describe("A2APreApprovals", () => {
  it("redeems a token once, in the scope it was issued for", () => {
    const approvals = new A2APreApprovals();
    const token = approvals.issue(scope);

    expect(approvals.redeem(token, scope)).toBe(true);
    // Spent: the same token cannot approve a second call.
    expect(approvals.redeem(token, scope)).toBe(false);
    expect(approvals.size).toBe(0);
  });

  it.each([
    ["another target", { ...scope, toAgentId: "hub-1:other" }],
    ["another conversation", { ...scope, conversationId: "conversation-2" }],
  ])("refuses a token presented for %s and burns it", (_label, other) => {
    const approvals = new A2APreApprovals();
    const token = approvals.issue(scope);

    expect(approvals.redeem(token, other)).toBe(false);
    // Fail closed: the mismatched presentation used it up.
    expect(approvals.redeem(token, scope)).toBe(false);
  });

  it("refuses a revoked token", () => {
    const approvals = new A2APreApprovals();
    const token = approvals.issue(scope);
    approvals.revoke(token);

    expect(approvals.redeem(token, scope)).toBe(false);
  });

  it("refuses a look-alike object and a token from another issuer", () => {
    const approvals = new A2APreApprovals();
    approvals.issue(scope);
    const forged = { __a2aPreApproval: true } as A2APreApproval;
    const foreign = new A2APreApprovals().issue(scope);

    expect(approvals.redeem(forged, scope)).toBe(false);
    expect(approvals.redeem(foreign, scope)).toBe(false);
  });

  it("keeps concurrent tokens independent", () => {
    const approvals = new A2APreApprovals();
    const first = approvals.issue(scope);
    const second = approvals.issue(scope);

    expect(approvals.redeem(first, scope)).toBe(true);
    expect(approvals.redeem(first, scope)).toBe(false);
    expect(approvals.redeem(second, scope)).toBe(true);
  });
});
