// SPDX-License-Identifier: GPL-2.0-or-later

// Typed fetch client for the svelte lane — replaces the vanilla
// fetchGet/Post/Put/Delete wrappers. Non-2xx and network failures are
// typed error results, never alerts and never exceptions.

export interface ApiError {
	/** 0 = network failure, no response received. */
	status: number;
	body: string;
}

export type Result<T> =
	| { ok: true; status: number; data: T }
	| { ok: false; error: ApiError };

export type WriteResult = { ok: true; created: boolean } | { ok: false; error: ApiError };

async function errorResult(response: Response): Promise<{ ok: false; error: ApiError }> {
	return {
		ok: false,
		error: { status: response.status, body: await response.text() },
	};
}

function networkError(): { ok: false; error: ApiError } {
	return { ok: false, error: { status: 0, body: "network failure" } };
}

export interface ApiClient {
	get<T>(url: string, opts?: { csrf?: boolean }): Promise<Result<T>>;
	post(url: string, body: unknown): Promise<WriteResult>;
	postJson<T>(url: string, body: unknown): Promise<GetResult<T>>;
	put(url: string, body: unknown): Promise<WriteResult>;
	delete(url: string): Promise<WriteResult>;
}

export function newApiClient(csrfToken: string): ApiClient {
	const jsonHeaders = (csrf: boolean): HeadersInit => {
		const h: Record<string, string> = { "Content-Type": "application/json" };
		if (csrf) h["X-CSRF-TOKEN"] = csrfToken;
		return h;
	};

	return {
		async get<T>(url: string, opts?: { csrf?: boolean }): Promise<Result<T>> {
			let response: Response;
			try {
				response = await fetch(url, {
					method: "get",
					headers: opts?.csrf ? { "X-CSRF-TOKEN": csrfToken } : {},
				});
			} catch {
				return networkError();
			}
			if (response.status !== 200) return errorResult(response);
			return { ok: true, status: 200, data: (await response.json()) as T };
		},

		async postJson<T>(url: string, body: unknown): Promise<GetResult<T>> {
			let response: Response;
			try {
				response = await fetch(url, {
					method: "post",
					body: JSON.stringify(body),
					headers: jsonHeaders(true),
				});
			} catch {
				return networkError();
			}
			if (response.status !== 200) return errorResult(response);
			return { ok: true, status: 200, data: (await response.json()) as T };
		},

		async post(url: string, body: unknown): Promise<WriteResult> {
			let response: Response;
			try {
				response = await fetch(url, {
					method: "post",
					body: JSON.stringify(body),
					headers: jsonHeaders(true),
				});
			} catch {
				return networkError();
			}
			if (response.status !== 200) return errorResult(response);
			return { ok: true, created: false };
		},

		async put(url: string, body: unknown): Promise<WriteResult> {
			let response: Response;
			try {
				response = await fetch(url, {
					method: "put",
					body: JSON.stringify(body),
					headers: jsonHeaders(true),
				});
			} catch {
				return networkError();
			}
			if (response.status !== 200 && response.status !== 201) return errorResult(response);
			return { ok: true, created: response.status === 201 };
		},

		async delete(url: string): Promise<WriteResult> {
			let response: Response;
			try {
				response = await fetch(url, {
					method: "delete",
					headers: { "X-CSRF-TOKEN": csrfToken },
				});
			} catch {
				return networkError();
			}
			if (response.status !== 200) return errorResult(response);
			return { ok: true, created: false };
		},
	};
}
