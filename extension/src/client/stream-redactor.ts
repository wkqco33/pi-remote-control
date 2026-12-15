/**
 * Per-turn streaming redaction. Deltas are buffered per kind and only the
 * stable prefix (outside a withheld tail window) is emitted, so a secret split
 * across flush boundaries, or across a text/thinking switch, is redacted whole.
 */

import { incompleteSecretStart, redactSecrets, secretSpans, STREAM_HOLD_CHARS } from "../core/redact.js";

export type StreamKind = "text" | "thinking";

export interface StreamDelta {
	readonly kind: StreamKind;
	readonly delta: string;
}

// Moves the boundary before any secret span that would otherwise be cut in two.
function boundaryBeforeSecrets(raw: string, boundary: number): number {
	const spans = secretSpans(raw);
	let safe = boundary;
	for (;;) {
		const crossing = spans.find((span) => span.start < safe && span.end > safe);
		if (!crossing) return safe;
		safe = crossing.start;
	}
}

interface StreamBuffer {
	raw: string;
	sent: string;
	emittedRawLen: number;
}

export class StreamRedactor {
	private readonly buffers = new Map<StreamKind, StreamBuffer>();
	private current?: StreamKind;

	push(kind: StreamKind, delta: string): StreamDelta[] {
		if (!delta) return [];
		const events: StreamDelta[] = [];
		if (this.current && this.current !== kind) {
			events.push(...this.switchKind(this.current, kind));
		}
		this.current = kind;
		this.buffer(kind).raw += delta;
		return events;
	}

	flush(final = false): StreamDelta[] {
		if (final) {
			const events: StreamDelta[] = [];
			for (const kind of this.orderedKinds()) events.push(...this.emit(kind, true));
			this.buffers.clear();
			this.current = undefined;
			return events;
		}
		return this.current ? this.emit(this.current, false) : [];
	}

	private orderedKinds(): StreamKind[] {
		const kinds: StreamKind[] = [];
		if (this.current) kinds.push(this.current);
		for (const kind of this.buffers.keys()) {
			if (kind !== this.current) kinds.push(kind);
		}
		return kinds;
	}

	private buffer(kind: StreamKind): StreamBuffer {
		let buffer = this.buffers.get(kind);
		if (!buffer) {
			buffer = { raw: "", sent: "", emittedRawLen: 0 };
			this.buffers.set(kind, buffer);
		}
		return buffer;
	}

	private switchKind(from: StreamKind, to: StreamKind): StreamDelta[] {
		const events: StreamDelta[] = [];
		const fromBuffer = this.buffers.get(from);
		if (fromBuffer) {
			const candidate = incompleteSecretStart(fromBuffer.raw);
			// Only a secret-looking suffix crosses a kind switch; ordinary text
			// is flushed with its original kind.
			const split = candidate !== undefined && candidate >= fromBuffer.emittedRawLen
				? candidate
				: fromBuffer.raw.length;
			const carry = fromBuffer.raw.slice(split);
			fromBuffer.raw = fromBuffer.raw.slice(0, split);
			events.push(...this.emit(from, true));
			if (carry) this.buffer(to).raw += carry;
		}
		return events;
	}

	private emit(kind: StreamKind, final: boolean): StreamDelta[] {
		const buffer = this.buffers.get(kind);
		if (!buffer || !buffer.raw) return [];
		let safeLen = final ? buffer.raw.length : Math.max(0, buffer.raw.length - STREAM_HOLD_CHARS);
		if (!final) {
			const candidate = incompleteSecretStart(buffer.raw);
			if (candidate !== undefined && candidate < safeLen) safeLen = candidate;
			safeLen = boundaryBeforeSecrets(buffer.raw, safeLen);
		}
		safeLen = Math.max(buffer.emittedRawLen, safeLen);
		const redacted = redactSecrets(buffer.raw.slice(0, safeLen));
		if (!redacted.startsWith(buffer.sent)) return [];
		const delta = redacted.slice(buffer.sent.length);
		buffer.sent = redacted;
		buffer.emittedRawLen = safeLen;
		return delta ? [{ kind, delta }] : [];
	}
}
