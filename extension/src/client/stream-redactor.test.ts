import { describe, expect, it } from "vitest";
import { StreamRedactor } from "./stream-redactor.js";

function collected(redactor: StreamRedactor, final = false) {
	return redactor.flush(final).map((event) => event.delta).join("");
}

describe("StreamRedactor", () => {
	it("redacts a secret split across flush boundaries", () => {
		const redactor = new StreamRedactor();
		redactor.push("text", "start sk-ant-api03-12345678");
		const first = redactor.flush(false).map((event) => event.delta).join("");
		redactor.push("text", "90abcdef " + "tail ".repeat(30));
		const second = redactor.flush(false).map((event) => event.delta).join("");
		const rest = collected(redactor, true);
		const all = first + second + rest;
		expect(all).not.toContain("1234567890abcdef");
		expect(all).not.toContain("sk-ant-api03");
		expect(all).toContain("[redacted:anthropic-key]");
	});

	it("redacts a secret split across a text/thinking kind switch", () => {
		const redactor = new StreamRedactor();
		const events = redactor.push("text", "before sk-ant-api03-12345678");
		events.push(...redactor.push("thinking", "90abcdef after"));
		events.push(...redactor.flush(true));
		const text = events.map((event) => event.delta).join("");
		expect(text).not.toContain("1234567890abcdef");
		expect(text).toContain("[redacted:anthropic-key]");
		expect(redactor.flush(true)).toEqual([]);
	});

	it("withholds a private key until its END marker arrives", () => {
		const redactor = new StreamRedactor();
		const head = collected(redactor) + (redactor.push("text", "-----BEGIN RSA PRIVATE KEY-----\nAAAA"), redactor.flush(false).map((e) => e.delta).join(""));
		redactor.push("text", "\n-----END RSA PRIVATE KEY----- done");
		const all = head + collected(redactor, true);
		expect(all).not.toContain("AAAA");
		expect(all).toContain("[redacted:private-key]");
	});

	it("moves the hold-back boundary before a secret split by the 64-char window", () => {
		const redactor = new StreamRedactor();
		const secret = "sk-ant-api03-1234567890abcdef";
		// Length 91 puts the 64-char hold boundary inside the completed secret token.
		const raw = `before ${secret}.${"z".repeat(54)}`;
		const first = (redactor.push("text", raw), redactor.flush(false).map((event) => event.delta).join(""));
		const second = collected(redactor, true);
		const all = first + second;
		expect(first).toBe("before ");
		expect(all).not.toContain("sk-ant-api03");
		expect(all).toContain("[redacted:anthropic-key]");
		expect(all).toContain("z".repeat(54));
	});
});
