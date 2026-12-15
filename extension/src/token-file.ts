/**
 * Reads a relay token from a token file, warning when its permissions are
 * looser than 0600 or when its JSON content is malformed. Shared by the
 * extension and the launcher so both enforce the same file rules.
 */

import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { expandHomePath, parseTokenFileContent } from "./config.js";

export interface LoadTokenFileOptions {
	readonly warnings?: string[];
	readonly platform?: NodeJS.Platform;
	readonly homeDir?: string;
}

/** Returns the token from tokenFile, or "" when missing, unreadable, or malformed. */
export async function loadTokenFile(tokenFile: string, options: LoadTokenFileOptions = {}): Promise<string> {
	const warnings = options.warnings;
	const resolvedPath = expandHomePath(tokenFile, options.homeDir ?? homedir());
	try {
		if ((options.platform ?? process.platform) !== "win32") {
			const info = await stat(resolvedPath);
			if ((info.mode & 0o077) !== 0) {
				warnings?.push(`tokenFile (${resolvedPath}) should have 0600 permissions`);
			}
		}
		const raw = await readFile(resolvedPath, "utf8");
		return parseTokenFileContent(raw, warnings);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code !== "ENOENT") {
			warnings?.push(`tokenFile error (${resolvedPath}): ${error instanceof Error ? error.message : String(error)}`);
		}
		return "";
	}
}
