import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DEFAULT_MAX_IMAGE_BYTES, DEFAULT_MAX_IMAGES } from "../config.js";
import { REPLACE_REASONS } from "../client/session-handoff.js";
import { MAX_REQUEST_ID_CHARS, MAX_SPAWN_CWD_BYTES, PROTOCOL_VERSION } from "./protocol.js";

const contract = JSON.parse(
	readFileSync(new URL("../../../protocol-contract.json", import.meta.url), "utf8"),
) as {
	protocolVersion: number;
	replaceReasons: string[];
	maxRequestIdLen: number;
	maxSpawnCwdBytes: number;
	defaultMaxMessageBytes: number;
	defaultMaxImageBytes: number;
	defaultMaxImages: number;
};

describe("protocol contract", () => {
	it("matches the shared Go/TS fixture", () => {
		expect(PROTOCOL_VERSION).toBe(contract.protocolVersion);
		expect(REPLACE_REASONS).toEqual(contract.replaceReasons);
		expect(MAX_REQUEST_ID_CHARS).toBe(contract.maxRequestIdLen);
		expect(MAX_SPAWN_CWD_BYTES).toBe(contract.maxSpawnCwdBytes);
		expect(DEFAULT_MAX_IMAGE_BYTES).toBe(contract.defaultMaxImageBytes);
		expect(DEFAULT_MAX_IMAGES).toBe(contract.defaultMaxImages);
	});

	it("keeps maximum image attachments under the relay message limit", () => {
		const encodedPerImage = Math.ceil(contract.defaultMaxImageBytes / 3) * 4;
		expect(encodedPerImage * contract.defaultMaxImages + 4096).toBeLessThanOrEqual(contract.defaultMaxMessageBytes);
	});
});
