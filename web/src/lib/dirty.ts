// SPDX-License-Identifier: GPL-2.0-or-later

// Dirty tracking for the save pipeline. User edits mark leaf paths;
// at save time only those leaves overlay onto the freshly-fetched base
// — a value the user never touched can never clobber a concurrent
// server-side change. Arrays/zone collections are leaves (replace as
// units), per the merge-granularity invariant.

export type Path = string[];

export function getPath(obj: unknown, path: Path): unknown {
	let cur = obj;
	for (const seg of path) {
		if (cur === null || typeof cur !== "object") return undefined;
		cur = (cur as Record<string, unknown>)[seg];
	}
	return cur;
}

export function setPath<T>(obj: T, path: Path, value: unknown): T {
	if (path.length === 0) return value as T;
	const [head, ...rest] = path as [string, ...string[]];
	const root = { ...(obj as Record<string, unknown>) };
	root[head] = setPath(root[head] ?? {}, rest, value);
	return root as T;
}

// Joined with a unit separator — plain dots collide with keys that
// themselves contain dots.
export function pathKey(path: Path): string {
	return path.join("");
}

function keyToPath(key: string): Path {
	return key.split("");
}

function isPrefix(prefix: Path, path: Path): boolean {
	if (prefix.length > path.length) return false;
	return prefix.every((seg, i) => path[i] === seg);
}

export interface DirtyTracker {
	markDirty(path: Path): void;
	isDirty(path: Path): boolean;
	revert(path: Path): void;
	count(): number;
	paths(): Path[];
	clear(): void;
	overlay<T>(formState: unknown, freshBase: T): T;
}

export function newDirtyTracker(): DirtyTracker {
	const dirty = new Set<string>();

	function addPath(path: Path) {
		// Drop any children already marked — the parent subsumes them.
		for (const key of [...dirty]) {
			if (isPrefix(path, keyToPath(key))) dirty.delete(key);
		}
		dirty.add(pathKey(path));
	}

	return {
		markDirty: addPath,

		isDirty(path: Path): boolean {
			for (const key of dirty) {
				const dp = keyToPath(key);
				if (isPrefix(dp, path) || isPrefix(path, dp)) return true;
			}
			return false;
		},

		revert(path: Path) {
			for (const key of [...dirty]) {
				if (isPrefix(path, keyToPath(key))) dirty.delete(key);
			}
		},

		count: () => dirty.size,

		paths: () => [...dirty].map(keyToPath),

		clear: () => dirty.clear(),

		overlay<T>(formState: unknown, freshBase: T): T {
			let out = freshBase;
			// Longest paths first is unnecessary — parents subsume
			// children at mark time, so no two dirty paths overlap.
			for (const key of dirty) {
				const path = keyToPath(key);
				out = setPath(out, path, getPath(formState, path));
			}
			return out;
		},
	};
}
