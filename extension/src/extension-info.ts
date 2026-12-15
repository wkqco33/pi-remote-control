/** Package version read once when the extension loads. */

import { readFileSync } from "node:fs";

export function readExtensionVersion(): string | undefined {
	try {
		const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version?: string };
		return manifest.version;
	} catch {
		return undefined;
	}
}

/** Read at load time, so a reload reports the version that is actually running. */
export const EXTENSION_VERSION = readExtensionVersion();
