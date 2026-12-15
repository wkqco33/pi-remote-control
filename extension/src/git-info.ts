/** Small git helpers used for branch display and the work digest. */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { parseGitBranch } from "./core/digest.js";

export async function runGit(
	pi: Pick<ExtensionAPI, "exec">,
	cwd: string,
	args: readonly string[],
): Promise<string | null> {
	try {
		const res = await pi.exec("git", ["-C", cwd, ...args], { timeout: 5_000 });
		return res.code === 0 ? res.stdout : null;
	} catch {
		return null;
	}
}

export async function readGitBranch(pi: Pick<ExtensionAPI, "exec">, cwd: string): Promise<string | undefined> {
	const out = await runGit(pi, cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
	return out ? parseGitBranch(out) : undefined;
}
