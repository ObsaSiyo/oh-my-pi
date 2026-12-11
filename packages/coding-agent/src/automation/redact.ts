/**
 * Redaction for everything the automation endpoint exports (journal events, trace, logs).
 * Reuses the provider credential redaction, forced on: exported data is redacted even when
 * the session's own outbound redaction is off. Values under credential-like keys are replaced
 * whole, whatever they look like.
 */
import { redactSensitiveInObject, withCredentialRedaction } from "@oh-my-pi/pi-ai/providers/transform-messages";

const SECRET_KEY =
	/^(authorization|proxy-authorization|cookie|set-cookie|x-api-key|api[-_]?key|apikey|token|access[-_]?token|refresh[-_]?token|id[-_]?token|secret|client[-_]?secret|password|passwd|bearer)$/i;

export const REDACTED = "[redacted]";

function redactKeys(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(redactKeys);
	if (value === null || typeof value !== "object") return value;
	const out: Record<string, unknown> = {};
	for (const [key, entry] of Object.entries(value)) {
		out[key] = SECRET_KEY.test(key) && entry !== null && entry !== undefined ? REDACTED : redactKeys(entry);
	}
	return out;
}

/** A copy of `value` with credential-named fields and credential-shaped strings replaced. */
export function redactPayload<T>(value: T): T {
	const keyed = redactKeys(value);
	return withCredentialRedaction(true, () => redactSensitiveInObject(keyed).result) as T;
}
