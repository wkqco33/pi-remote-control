/**
 * Secret redaction for outbound text leaving the local machine.
 */

export interface RedactionRule {
	readonly name: string;
	readonly pattern: RegExp;
	readonly replacement: string;
}

export const DEFAULT_REDACTION_RULES: readonly RedactionRule[] = [
	{
		name: "private-key",
		pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
		replacement: "[redacted:private-key]",
	},
	{ name: "anthropic-key", pattern: /\bsk-ant-[A-Za-z0-9_-]{16,}\b/g, replacement: "[redacted:anthropic-key]" },
	{ name: "openai-key", pattern: /\bsk-[A-Za-z0-9]{20,}\b/g, replacement: "[redacted:openai-key]" },
	{ name: "github-token", pattern: /\bgh[pousr]_[A-Za-z0-9]{16,}\b/g, replacement: "[redacted:github-token]" },
	{ name: "slack-bot-token", pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, replacement: "[redacted:slack-token]" },
	{ name: "npm-token", pattern: /\bnpm_[A-Za-z0-9]{36}\b/g, replacement: "[redacted:npm-token]" },
	{
		name: "jwt",
		pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
		replacement: "[redacted:jwt]",
	},
	{ name: "aws-access-key", pattern: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, replacement: "[redacted:aws-key]" },
	{ name: "google-api-key", pattern: /\bAIza[A-Za-z0-9_-]{35}\b/g, replacement: "[redacted:google-key]" },
	{
		name: "auth-header",
		pattern: /\b(Authorization|X-Api-Key|X-Auth-Token|X-Access-Token)\s*:\s*(?!\s*Bearer\b)[^\n]*/gi,
		replacement: "$1: [redacted]",
	},
	{
		name: "bearer-header",
		pattern: /\bBearer\s+[A-Za-z0-9._~+/-]{20,}=*/gi,
		replacement: "Bearer [redacted]",
	},
	{
		name: "env-secret-assignment",
		pattern:
			/\b([A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|APIKEY|PRIVATE_KEY|ACCESS_KEY)[A-Z0-9_]*)\s*=\s*(?:"[^"\n]+"|'[^'\n]+'|[^\s"'\n]+)/g,
		replacement: "$1=[redacted]",
	},
];

export interface SecretSpan {
	readonly start: number;
	readonly end: number;
}

export function redactSecrets(input: string, rules: readonly RedactionRule[] = DEFAULT_REDACTION_RULES): string {
	let text = input;
	for (const rule of rules) {
		rule.pattern.lastIndex = 0;
		if (rule.pattern.test(text)) {
			rule.pattern.lastIndex = 0;
			text = text.replace(rule.pattern, rule.replacement);
		}
	}
	return text;
}

/** Returns every secret match in the input so streaming boundaries can avoid splitting one. */
export function secretSpans(input: string, rules: readonly RedactionRule[] = DEFAULT_REDACTION_RULES): SecretSpan[] {
	const spans: SecretSpan[] = [];
	for (const rule of rules) {
		const pattern = rule.pattern.global
			? rule.pattern
			: new RegExp(rule.pattern.source, `${rule.pattern.flags}g`);
		pattern.lastIndex = 0;
		let match: RegExpExecArray | null;
		while ((match = pattern.exec(input)) !== null) {
			if (match[0].length === 0) {
				pattern.lastIndex += 1;
				continue;
			}
			spans.push({ start: match.index, end: match.index + match[0].length });
		}
		pattern.lastIndex = 0;
	}
	return spans;
}

const MAX_BASH_COMMAND_CHARS = 4000;

export function redactBashCommand(toolName: string, args: unknown): string | undefined {
	if (toolName !== "bash" || typeof args !== "object" || args === null || !("command" in args)) return undefined;
	if (typeof args.command !== "string" || !args.command.trim()) return undefined;
	const command = redactSecrets(args.command);
	return command.length > MAX_BASH_COMMAND_CHARS ? `${command.slice(0, MAX_BASH_COMMAND_CHARS - 1)}…` : command;
}


/**
 * Streaming redaction keeps this many trailing characters unsent so a secret
 * whose prefix arrived in an earlier delta is still complete when it is redacted.
 */
export const STREAM_HOLD_CHARS = 64;

const INCOMPLETE_SECRET_PATTERNS: readonly RegExp[] = [
	/\bsk-ant-[A-Za-z0-9_-]*$/,
	/\bsk-[A-Za-z0-9]*$/,
	/\bgh[pousr]_[A-Za-z0-9]*$/,
	/\bxox[baprs]-[A-Za-z0-9-]*$/,
	/\bnpm_[A-Za-z0-9]*$/,
	/\beyJ[A-Za-z0-9_.-]*$/,
	/\b(?:AKIA|ASIA)[A-Z0-9]*$/,
	/\bAIza[A-Za-z0-9_-]*$/,
	/\bBearer\s+[A-Za-z0-9._~+/-]*=*$/i,
	/\b(?:Authorization|X-Api-Key|X-Auth-Token|X-Access-Token)\s*:\s*[^\n]*$/i,
	/\b[A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|APIKEY|PRIVATE_KEY|ACCESS_KEY)[A-Z0-9_]*\s*=\s*(?:"[^"\n]*|'[^'\n]*|[^\s"'\n]*)$/,
];

const SECRET_MARKERS = ["-----BEGIN ", "sk-ant-", "sk-", "gh", "xox", "npm_", "eyJ", "AKIA", "ASIA", "AIza", "Bearer "];

function isMarkerBoundary(raw: string, index: number): boolean {
	if (index === 0) return true;
	const c = raw[index - 1] ?? "";
	return !/[A-Za-z0-9_-]/.test(c);
}

function partialMarkerStart(raw: string): number | undefined {
	let earliest: number | undefined;
	for (const marker of SECRET_MARKERS) {
		const max = Math.min(marker.length - 1, raw.length);
		for (let len = max; len > 0; len--) {
			if (!raw.endsWith(marker.slice(0, len))) continue;
			const start = raw.length - len;
			if (isMarkerBoundary(raw, start)) {
				earliest = earliest === undefined ? start : Math.min(earliest, start);
			}
			break;
		}
	}
	return earliest;
}

/**
 * Returns the start of an incomplete secret-like suffix that must not be
 * streamed until more text arrives, or undefined when the tail is safe.
 */
export function incompleteSecretStart(raw: string): number | undefined {
	let earliest: number | undefined;
	const begin = raw.lastIndexOf("-----BEGIN ");
	if (begin > raw.lastIndexOf("-----END ") && /^-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(raw.slice(begin))) {
		earliest = begin;
	}
	for (const pattern of INCOMPLETE_SECRET_PATTERNS) {
		const match = pattern.exec(raw);
		if (match && match[0].length > 0) {
			earliest = earliest === undefined ? match.index : Math.min(earliest, match.index);
		}
	}
	const partial = partialMarkerStart(raw);
	if (partial !== undefined) earliest = earliest === undefined ? partial : Math.min(earliest, partial);
	return earliest;
}
