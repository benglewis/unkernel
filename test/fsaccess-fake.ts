// SPDX-License-Identifier: MIT
// Copyright (C) 2026 the unkernel contributors
// An in-memory FileSystemDirectoryHandle for Node, enough of the File System
// Access API for fsAccessFs (js/web/fsaccess.ts) and shaped after
// Chromium's: handles name a path (a handle to a removed entry fails with
// NotFoundError, move() changes its own path), errors are DOMExceptions
// with the browser's names, removeEntry() of a non-empty directory without
// `recursive` is InvalidModificationError, a writable stream writes to a
// copy of the file that close() puts in place (abort() drops it), and
// move() replaces a file at the new name, but fails without touching it
// (NoModificationAllowedError) while either file has a stream open.

import type { FsaDirectoryHandle, FsaFileHandle } from "../js/web/fsaccess.ts";

type Node = { kind: "file"; data: Uint8Array; mtime: number; writers?: number } | { kind: "directory"; children: Map<string, Node> };
type Permission = "granted" | "denied" | "prompt";

const err = (name: string, msg = name) => new DOMException(msg, name);

export interface FakeOptions {
	/** What queryPermission({ mode: "readwrite" }) answers (default "granted"). */
	permission?: Permission;
	/** Leave move() out, as engines without it. */
	noMove?: boolean;
	/** move() refuses a name that holds a file (InvalidModificationError) instead of replacing it. */
	noReplace?: boolean;
}

class Base {
	readonly root: { node: Node & { kind: "directory" }; opts: FakeOptions };
	path: string[];
	constructor(root: Base["root"], path: string[]) {
		this.root = root;
		this.path = path;
	}
	get name(): string {
		return this.path.at(-1) ?? "";
	}
	protected node(): Node {
		let n: Node = this.root.node;
		for (const c of this.path) {
			if (n.kind !== "directory") throw err("NotFoundError");
			const next: Node | undefined = n.children.get(c);
			if (!next) throw err("NotFoundError", `${c}: not found`);
			n = next;
		}
		return n;
	}
	async queryPermission(d: { mode: "read" | "readwrite" }): Promise<Permission> {
		return d.mode === "read" ? "granted" : this.root.opts.permission ?? "granted";
	}
	async requestPermission(d: { mode: "read" | "readwrite" }): Promise<Permission> {
		return this.queryPermission(d);
	}
}

const checkName = (name: string) => {
	if (!name || name === "." || name === ".." || name.includes("/")) throw new TypeError(`Name is not allowed: ${name}`);
};

class FakeFile extends Base implements FsaFileHandle {
	readonly kind = "file" as const;
	declare move?: FsaFileHandle["move"];
	constructor(root: Base["root"], path: string[]) {
		super(root, path);
		if (!root.opts.noMove) this.move = (...a: [string] | [FsaDirectoryHandle, string]) => this.#move(a);
	}
	#file(): Node & { kind: "file" } {
		const n = this.node();
		if (n.kind !== "file") throw err("TypeMismatchError");
		return n;
	}
	async getFile(): Promise<File> {
		const n = this.#file();
		return new File([n.data.slice() as Uint8Array<ArrayBuffer>], this.name, { lastModified: n.mtime });
	}
	async createWritable(o: { keepExistingData?: boolean } = {}) {
		if (this.root.opts.permission && this.root.opts.permission !== "granted") throw err("NotAllowedError");
		const node = this.#file();
		let swap = o.keepExistingData ? node.data.slice() : new Uint8Array(0);
		let done = false;
		node.writers = (node.writers ?? 0) + 1;
		const end = () => {
			done = true;
			node.writers!--;
		};
		const live = () => {
			if (done) throw new TypeError("the stream is closed");
		};
		return {
			write: async (c: { type: "write"; position: number; data: Uint8Array } | { type: "truncate"; size: number }) => {
				live();
				if (c.type === "truncate") {
					const n = new Uint8Array(c.size);
					n.set(swap.subarray(0, c.size));
					swap = n;
					return;
				}
				const end = c.position + c.data.length;
				if (end > swap.length) {
					const n = new Uint8Array(end);
					n.set(swap);
					swap = n;
				}
				swap.set(c.data, c.position);
			},
			close: async () => {
				live();
				end();
				const f = this.#file();
				f.data = swap;
				f.mtime = Date.now();
			},
			abort: async () => {
				if (!done) end();
			},
		};
	}
	async #move(a: [string] | [FsaDirectoryHandle, string]): Promise<void> {
		const [dest, name] = a.length === 1 ? [undefined, a[0]] : a;
		checkName(name);
		const to = dest ? [...(dest as unknown as FakeDir).path, name] : [...this.path.slice(0, -1), name];
		const node = this.#file();
		const parent = new FakeDir(this.root, to.slice(0, -1)).dir();
		const there = parent.children.get(name);
		if (there?.kind === "directory" || (there && this.root.opts.noReplace)) throw err("InvalidModificationError");
		if (node.writers || (there?.kind === "file" && there.writers)) throw err("NoModificationAllowedError");
		(new FakeDir(this.root, this.path.slice(0, -1)).dir()).children.delete(this.name);
		parent.children.set(name, node);
		this.path = to;
	}
}

class FakeDir extends Base implements FsaDirectoryHandle {
	readonly kind = "directory" as const;
	dir(): Node & { kind: "directory" } {
		const n = this.node();
		if (n.kind !== "directory") throw err("TypeMismatchError");
		return n;
	}
	async getDirectoryHandle(name: string, o: { create?: boolean } = {}): Promise<FsaDirectoryHandle> {
		checkName(name);
		const d = this.dir();
		const n = d.children.get(name);
		if (!n) {
			if (!o.create) throw err("NotFoundError");
			d.children.set(name, { kind: "directory", children: new Map() });
		} else if (n.kind !== "directory") throw err("TypeMismatchError");
		return new FakeDir(this.root, [...this.path, name]);
	}
	async getFileHandle(name: string, o: { create?: boolean } = {}): Promise<FsaFileHandle> {
		checkName(name);
		const d = this.dir();
		const n = d.children.get(name);
		if (!n) {
			if (!o.create) throw err("NotFoundError");
			d.children.set(name, { kind: "file", data: new Uint8Array(0), mtime: Date.now() });
		} else if (n.kind !== "file") throw err("TypeMismatchError");
		return new FakeFile(this.root, [...this.path, name]);
	}
	async removeEntry(name: string, o: { recursive?: boolean } = {}): Promise<void> {
		const d = this.dir();
		const n = d.children.get(name);
		if (!n) throw err("NotFoundError");
		if (n.kind === "directory" && n.children.size && !o.recursive) throw err("InvalidModificationError");
		d.children.delete(name);
	}
	async *entries(): AsyncGenerator<[string, FsaFileHandle | FsaDirectoryHandle]> {
		for (const [name, n] of [...this.dir().children]) yield [name, n.kind === "directory" ? new FakeDir(this.root, [...this.path, name]) : new FakeFile(this.root, [...this.path, name])];
	}
}

export interface FakeTree {
	[name: string]: string | FakeTree;
}

function build(t: FakeTree): Node & { kind: "directory" } {
	const children = new Map<string, Node>();
	for (const [k, v] of Object.entries(t)) children.set(k, typeof v === "string" ? { kind: "file", data: new TextEncoder().encode(v), mtime: 1_700_000_000_000 } : build(v));
	return { kind: "directory", children };
}

/** A fake directory handle over `tree`, plus a host-side read of a file's committed content. */
export function fakeDirectory(tree: FakeTree = {}, opts: FakeOptions = {}): { dir: FsaDirectoryHandle; read(path: string): string | undefined; opts: FakeOptions } {
	const root = { node: build(tree), opts };
	return {
		dir: new FakeDir(root, []),
		opts,
		read(path) {
			let n: Node | undefined = root.node;
			for (const c of path.split("/").filter(Boolean)) n = n?.kind === "directory" ? n.children.get(c) : undefined;
			return n?.kind === "file" ? new TextDecoder().decode(n.data) : undefined;
		},
	};
}
