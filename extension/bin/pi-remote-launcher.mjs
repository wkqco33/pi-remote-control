#!/usr/bin/env node
// Entry point only: the launcher itself is compiled to dist/ by `npm run build`.
let main;
try {
	({ main } = await import("../dist/launcher/main.js"));
} catch (error) {
	if (error && error.code === "ERR_MODULE_NOT_FOUND") {
		process.stderr.write("pi-remote-launcher: dist/ is missing; run `npm run build` in the package first\n");
		process.exit(1);
	}
	throw error;
}
process.exitCode = await main(process.argv.slice(2));
