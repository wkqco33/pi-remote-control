/**
 * Lightweight in-memory ring-buffer diagnostic logger with secret redaction.
 */

import { redactSecrets } from "./redact.js";

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface LogEntry {
	readonly ts: number;
	readonly level: LogLevel;
	readonly message: string;
	readonly detail?: string;
}

export interface DiagnosticLogger {
	debug(message: string, detail?: string): void;
	info(message: string, detail?: string): void;
	warn(message: string, detail?: string): void;
	error(message: string, detail?: string): void;
}

export class RingLogger implements DiagnosticLogger {
	private readonly capacity: number;
	private readonly now: () => number;
	private readonly entries: LogEntry[] = [];

	constructor(options: { capacity?: number; now?: () => number } = {}) {
		this.capacity = Math.max(1, options.capacity ?? 200);
		this.now = options.now ?? (() => Date.now());
	}

	log(level: LogLevel, message: string, detail?: string): void {
		const entry: LogEntry = {
			ts: this.now(),
			level,
			message: redactSecrets(message),
			...(detail !== undefined && detail !== "" ? { detail: redactSecrets(detail) } : {}),
		};
		if (this.entries.length >= this.capacity) {
			this.entries.shift();
		}
		this.entries.push(entry);
	}

	debug(message: string, detail?: string): void {
		this.log("debug", message, detail);
	}

	info(message: string, detail?: string): void {
		this.log("info", message, detail);
	}

	warn(message: string, detail?: string): void {
		this.log("warn", message, detail);
	}

	error(message: string, detail?: string): void {
		this.log("error", message, detail);
	}

	recent(limit = 30): LogEntry[] {
		if (limit <= 0) return [];
		return this.entries.slice(-limit);
	}

	get size(): number {
		return this.entries.length;
	}
}

export function formatError(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export function formatLogEntries(entries: readonly LogEntry[]): string {
	if (entries.length === 0) {
		return "remote-control: no diagnostic logs recorded.";
	}
	return entries
		.map((entry) => {
			const iso = new Date(entry.ts).toISOString().slice(11, 23);
			const base = `${iso} [${entry.level.toUpperCase()}] ${entry.message}`;
			return entry.detail ? `${base} (${entry.detail})` : base;
		})
		.join("\n");
}
