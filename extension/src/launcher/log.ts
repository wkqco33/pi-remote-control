/** Structured key=value logging to stderr. Callers must never pass secrets. */

export type LogFields = Readonly<Record<string, string | number | boolean | undefined>>;

export interface LauncherLogger {
	info(message: string, fields?: LogFields): void;
	warn(message: string, fields?: LogFields): void;
	error(message: string, fields?: LogFields): void;
}

function formatValue(value: string | number | boolean): string {
	const text = String(value);
	return /^[\w./:@-]+$/.test(text) ? text : JSON.stringify(text);
}

export function formatLine(level: string, message: string, fields: LogFields = {}): string {
	const parts = [`level=${level}`, `msg=${JSON.stringify(message)}`];
	for (const [key, value] of Object.entries(fields)) {
		if (value !== undefined) parts.push(`${key}=${formatValue(value)}`);
	}
	return parts.join(" ");
}

export function createStderrLogger(write: (line: string) => void = (line) => process.stderr.write(`${line}\n`)): LauncherLogger {
	const emit = (level: string) => (message: string, fields?: LogFields) => write(formatLine(level, message, fields));
	return { info: emit("info"), warn: emit("warn"), error: emit("error") };
}

export const silentLogger: LauncherLogger = { info() {}, warn() {}, error() {} };
