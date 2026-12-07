import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { isInside, validateCwd } from "./paths.js";

let base = "";
let root = "";
let outside = "";

beforeAll(async () => {
	base = await realpath(await mkdtemp(join(tmpdir(), "launcher-paths-")));
	root = join(base, "root");
	outside = join(base, "outside");
	await mkdir(join(root, "proj", "sub"), { recursive: true });
	await mkdir(join(outside, "secret"), { recursive: true });
	await mkdir(join(root, "..evil"), { recursive: true });
	await writeFile(join(root, "file.txt"), "x");
	await symlink(join(outside, "secret"), join(root, "escape"));
	await symlink(join(root, "proj"), join(root, "inside-link"));
	await symlink(root, join(base, "root-link"));
});

afterAll(async () => {
	await rm(base, { recursive: true, force: true });
});

describe("isInside", () => {
	it("handles equality, children, siblings and prefixes", () => {
		expect(isInside("/a/b", "/a/b")).toBe(true);
		expect(isInside("/a/b", "/a/b/c")).toBe(true);
		expect(isInside("/a/b", "/a/bc")).toBe(false);
		expect(isInside("/a/b", "/a")).toBe(false);
		expect(isInside("/a/b", "/x")).toBe(false);
	});
});

describe("validateCwd", () => {
	it("accepts a directory and the root itself", async () => {
		expect(await validateCwd(join(root, "proj", "sub"), [root])).toEqual({ ok: true, path: join(root, "proj", "sub") });
		expect(await validateCwd(root, [root])).toEqual({ ok: true, path: root });
		expect(await validateCwd(`${root}/`, [root])).toEqual({ ok: true, path: root });
	});

	it("accepts a directory literally named ..evil inside the root", async () => {
		expect(await validateCwd(join(root, "..evil"), [root])).toMatchObject({ ok: true });
	});

	it("resolves symlinks that stay inside, and a symlinked root", async () => {
		expect(await validateCwd(join(root, "inside-link"), [root])).toEqual({ ok: true, path: join(root, "proj") });
		expect(await validateCwd(join(root, "proj"), [join(base, "root-link")])).toMatchObject({ ok: true });
	});

	it("rejects symlinks escaping the root", async () => {
		expect(await validateCwd(join(root, "escape"), [root])).toMatchObject({ ok: false, code: "outside_roots" });
	});

	it("rejects .. traversal out of the root", async () => {
		expect(await validateCwd(`${root}/proj/../../outside/secret`, [root])).toMatchObject({ ok: false, code: "outside_roots" });
		expect(await validateCwd(outside, [root])).toMatchObject({ ok: false, code: "outside_roots" });
		expect(await validateCwd(base, [root])).toMatchObject({ ok: false, code: "outside_roots" });
	});

	it("rejects a sibling that only shares a name prefix", async () => {
		await mkdir(`${root}-two`, { recursive: true });
		expect(await validateCwd(`${root}-two`, [root])).toMatchObject({ ok: false, code: "outside_roots" });
	});

	it("rejects relative, missing, non-directory and malformed paths as invalid_cwd", async () => {
		for (const cwd of ["proj", "./proj", "", "..", join(root, "nope"), join(root, "file.txt"), `${root}\0/proj`, "/".padEnd(2000, "a")]) {
			expect(await validateCwd(cwd, [root]), cwd).toMatchObject({ ok: false, code: "invalid_cwd" });
		}
	});

	it("rejects cwd above the UTF-8 byte limit before resolving it", async () => {
		const cwd = `/${"가".repeat(341)}a`;
		expect(await validateCwd(cwd, [root])).toMatchObject({
			ok: false,
			code: "invalid_cwd",
			message: "cwd is not a valid path",
		});
	});

	it("expands ~ using the given home and still enforces roots", async () => {
		expect(await validateCwd("~/proj", [root], root)).toEqual({ ok: true, path: join(root, "proj") });
		expect(await validateCwd("~/secret", [root], outside)).toMatchObject({ ok: false, code: "outside_roots" });
	});

	it("allows nothing when no root exists", async () => {
		expect(await validateCwd(root, [join(base, "missing")])).toMatchObject({ ok: false, code: "outside_roots" });
		expect(await validateCwd(root, [])).toMatchObject({ ok: false, code: "outside_roots" });
	});

	it("accepts any matching root among several", async () => {
		expect(await validateCwd(join(outside, "secret"), [root, outside])).toMatchObject({ ok: true });
	});
});
