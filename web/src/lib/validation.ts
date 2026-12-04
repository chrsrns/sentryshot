// SPDX-License-Identifier: GPL-2.0-or-later

// Field validation rules — inline as-you-type for built-in fields.
// A rule returns an error message or undefined when valid.

export type Rule = (value: string) => string | undefined;

export function required(msg = "required"): Rule {
	return (v) => (v.trim() === "" ? msg : undefined);
}

export function maxLen(n: number): Rule {
	return (v) => (v.length > n ? `max ${n} characters` : undefined);
}

// Monitor/account id charset: alphanumeric only, matching the server.
export function idCharset(): Rule {
	return (v) => (/^[\p{L}\p{N}]*$/u.test(v) ? undefined : "alphanumeric characters only");
}

export function numberInRange(min: number, max: number): Rule {
	return (v) => {
		const n = Number(v);
		if (Number.isNaN(n)) return "must be a number";
		return n < min || n > max ? `must be ${min}–${max}` : undefined;
	};
}

export function rtspUrl(): Rule {
	return (v) => {
		if (v === "") return; // emptiness is `required`'s job
		try {
			const u = new URL(v);
			return u.protocol === "rtsp:" ? undefined : "must be an rtsp:// url";
		} catch {
			return "invalid url";
		}
	};
}

export function combine(...rules: Rule[]): Rule {
	return (v) => {
		for (const rule of rules) {
			const err = rule(v);
			if (err !== undefined) return err;
		}
		
	};
}

// Server MonitorName charset: unicode alphanumeric plus dash and
// underscore — spaces and other punctuation are 422-rejected at
// deserialization. Mirror it so the error surfaces inline, not as a
// bare save failure.
export function monitorNameChars(): Rule {
	return (v) =>
		/^[\p{L}\p{N}_-]+$/u.test(v) ? undefined : "letters, digits, dash, underscore only — no spaces";
}
