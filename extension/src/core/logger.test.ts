import { describe, expect, it } from "vitest";
import { RingLogger, formatLogEntries } from "./logger.js";

describe("RingLogger", () => {
	it("bounds entries to capacity and redacts secrets", () => {
		let now = 1_700_000_000_000;
		const logger = new RingLogger({ capacity: 2, now: () => now++ });

		logger.info("first", "sk-1234567890abcdefghijklmnop");
		logger.warn("second");
		logger.error("third", "Bearer secret-token-value-1234567890");

		expect(logger.size).toBe(2);
		const recent = logger.recent(10);
		expect(recent.map((e) => e.message)).toEqual(["second", "third"]);
		expect(recent[1]?.detail).toBe("Bearer [redacted]");
	});

	it("formats empty and populated log lists", () => {
		const logger = new RingLogger();
		expect(formatLogEntries(logger.recent())).toContain("no diagnostic logs");

		logger.info("connected", "ws://127.0.0.1:8787");
		const text = formatLogEntries(logger.recent());
		expect(text).toContain("[INFO] connected (ws://127.0.0.1:8787)");
	});
});
