// SPDX-License-Identifier: GPL-2.0-or-later

// Toast notifications — save pipeline and error surfaces post here.

export interface Toast {
	id: number;
	kind: "info" | "success" | "error";
	text: string;
}

let nextId = 0;

export const toastStore = $state<{ toasts: Toast[] }>({ toasts: [] });

export function pushToast(kind: Toast["kind"], text: string): number {
	const id = nextId++;
	toastStore.toasts.push({ id, kind, text });
	return id;
}

export function dismissToast(id: number): void {
	const i = toastStore.toasts.findIndex((t) => t.id === id);
	if (i >= 0) toastStore.toasts.splice(i, 1);
}
