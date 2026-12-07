/**
 * Remote-turn tool policy and approval rules.
 */

export type RemoteToolPolicy = "unrestricted" | "read-only" | "no-tools";
export type RemoteToolApproval = "off" | "local" | "web" | "both";

export const READ_ONLY_TOOLS: readonly string[] = ["read", "grep", "find", "ls"];

export function decideRemoteToolAccess(policy: RemoteToolPolicy, toolName: string): "allow" | "block" {
	if (policy === "unrestricted") return "allow";
	if (policy === "no-tools") return "block";
	return READ_ONLY_TOOLS.includes(toolName) ? "allow" : "block";
}

export function needsApproval(approval: RemoteToolApproval, toolName: string): boolean {
	if (approval === "off") return false;
	return !READ_ONLY_TOOLS.includes(toolName);
}

export function remoteToolBlockReason(policy: RemoteToolPolicy, toolName: string): string {
	if (policy === "no-tools") {
		return `Tool '${toolName}' is blocked for remote turns (no-tools policy).`;
	}
	return `Tool '${toolName}' is blocked for remote turns (read-only policy).`;
}

export type ApprovalReason = "user" | "auto" | "timeout" | "cancelled";

export function remoteToolDeclinedReason(toolName: string, reason?: ApprovalReason): string {
	if (reason === "user") return `Remote tool '${toolName}' was declined by the user.`;
	if (reason === "timeout") {
		return `Remote tool '${toolName}' was not run: no approval response before the timeout (the command itself did not run).`;
	}
	if (reason === "cancelled") {
		return `Remote tool '${toolName}' was not run: the approval was cancelled (relay disconnected or access revoked).`;
	}
	return `Remote tool '${toolName}' was declined or timed out.`;
}
