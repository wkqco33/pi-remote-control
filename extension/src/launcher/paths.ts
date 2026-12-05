/** Validates a requested working directory against the configured roots. Never trusts the caller. */

import { realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, relative, sep } from "node:path";
import { expandHomePath } from "../config.js";
import { MAX_CWD_CHARS } from "../core/protocol.js";

export type CwdResult =
	| { readonly ok: true; readonly path: string }
	| { readonly ok: false; readonly code: "invalid_cwd" | "outside_roots"; readonly message: string };

/** True when `child` is `root` or lies below it. Both must be resolved absolute paths. */
export function isInside(root: string, child: string): boolean {
	const rel = relative(root, child);
	if (rel === "") return true;
	return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

async function realDirectory(path: string): Promise<string | null> {
	try {
		return await realpath(path);
	} catch {
		return null;
	}
}

export async function validateCwd(cwd: string, roots: readonly string[], homeDir: string = homedir()): Promise<CwdResult> {
	if (cwd.length === 0 || cwd.length > MAX_CWD_CHARS || cwd.includes("\0")) {
		return { ok: false, code: "invalid_cwd", message: "cwd is not a valid path" };
	}
	const expanded = expandHomePath(cwd, homeDir);
	if (!isAbsolute(expanded)) {
		return { ok: false, code: "invalid_cwd", message: "cwd must be an absolute path" };
	}
	const real = await realDirectory(expanded);
	if (real === null) return { ok: false, code: "invalid_cwd", message: "cwd does not exist or cannot be resolved" };
	try {
		if (!(await stat(real)).isDirectory()) return { ok: false, code: "invalid_cwd", message: "cwd is not a directory" };
	} catch {
		return { ok: false, code: "invalid_cwd", message: "cwd cannot be read" };
	}
	for (const root of roots) {
		// A root that no longer exists simply allows nothing.
		const realRoot = await realDirectory(root);
		if (realRoot !== null && isInside(realRoot, real)) return { ok: true, path: real };
	}
	return { ok: false, code: "outside_roots", message: "cwd is outside the allowed roots" };
}
