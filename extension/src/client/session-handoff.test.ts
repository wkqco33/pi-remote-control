import { describe, expect, it } from "vitest";
import { HANDOFF_KEY, storeHandoff, takeHandoff } from "./session-handoff.js";

describe("session handoff", () => {
	it("returns the stored data once", () => {
		const store = {};
		storeHandoff(store, { previousSessionId: "a", trustedClients: ["web-1"] }, 1000);
		expect(takeHandoff(store, 2000)).toEqual({ previousSessionId: "a", trustedClients: ["web-1"], expiresAt: 61_000 });
		expect(takeHandoff(store, 2000)).toBeUndefined();
	});

	it("drops an expired handoff", () => {
		const store = {};
		storeHandoff(store, { previousSessionId: "a", trustedClients: [] }, 1000, 500);
		expect(takeHandoff(store, 1500)).toBeUndefined();
		expect(HANDOFF_KEY in store).toBe(false);
	});

	it("ignores malformed entries and consumes them", () => {
		const store = { [HANDOFF_KEY]: { previousSessionId: "a", trustedClients: [1], expiresAt: 9e9 } };
		expect(takeHandoff(store, 0)).toBeUndefined();
		expect(HANDOFF_KEY in store).toBe(false);
		expect(takeHandoff({ [HANDOFF_KEY]: "x" }, 0)).toBeUndefined();
		expect(takeHandoff({}, 0)).toBeUndefined();
	});
});
