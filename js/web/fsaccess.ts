// SPDX-License-Identifier: MIT
// Copyright (C) 2026 the unkernel contributors
// fsAccessFs(): a directory handle of the File System Access API as an Fs
// (core/fs.ts), for vm.mount(): a folder the user picked in Chromium
// (showDirectoryPicker()), or any FileSystemDirectoryHandle, such as the
// origin private file system's (navigator.storage.getDirectory()).
//
//   const dir = await showDirectoryPicker({ mode: readOnly ? "read" : "readwrite" });
//   await vm.mount("/mnt/folder", fsAccessFs(dir, { readOnly }), { readOnly });
//
// Paths are walked one name at a time from `dir`, and directory handles are
// kept by path (dropped for a path and below it on remove and rename). The
// API has no symlinks, hard links, permission bits, owners or inode
// numbers: every file shows 0o644 and every directory 0o755, owned by
// FS_DEFAULT_OWNER, inode numbers come from the path (the 9p server's
// hash), chmod, chown and utimes are accepted and ignored, and symlink and
// link are missing (EOPNOTSUPP, EPERM). Sizes and mtimes are File.size and
// File.lastModified; directories have no times.
//
// Read-only with { readOnly: true }: no change method is defined, so the
// server answers EROFS, and a file opened for writing gets EACCES. Without
// it the change methods are there, and answer EROFS (open for writing,
// EACCES) while the handle's queryPermission({ mode: "readwrite" }) is not
// "granted" (asked again at each change until it is).
//
// Writes go through one FileSystemWritableFileStream per open file, opened
// at its first write or truncation with keepExistingData. The browser
// writes them to a copy of the file (a swap file) and puts it in place only
// when the stream is closed, which happens at the guest's fsync and close
// (and before a read through the same open file, so it reads what it
// wrote). So written data reaches the real file at fsync(2) or close(2),
// not at each write(2): until then other open files and the host see the
// old content, and a stop() or a closed tab loses it. Two files open for
// writing at once commit in turn, the last close wins. Each commit copies
// the whole file, so a program that writes and reads one big file in turn
// (a database) is slow here.
//
// A rename moves a file with FileSystemHandle.move(), which replaces a file
// at the new name (Chromium's does); the file there is never removed first,
// so a move that fails leaves it as it was (EBUSY while the host writes it).
// Directories cannot be moved, and a browser without move(), or whose move()
// will not replace a file, moves nothing: those answer EXDEV, and the
// guest's mv copies and removes instead. A file open in the guest
// follows its rename (they share the moved handle), but not its removal:
// reads of an open file removed meanwhile fail with ENOENT. statfs reports
// no sizes (the API has none).

import { FS_DEFAULT_OWNER, FsError, type Fs, type FsAttr, type FsDirEntry, type FsFile, type FsOpenFlags, type FsSetAttr, type FsStatFs } from "../core/fs.ts";

// The subset of the File System Access API used here, typed apart from
// lib.dom (whose versions differ in what they declare: queryPermission,
// move and entries are missing from some).
type Permission = "granted" | "denied" | "prompt";
type WriteChunk = { type: "write"; position: number; data: Uint8Array } | { type: "truncate"; size: number };
interface WritableStream {
	write(chunk: WriteChunk): Promise<void>;
	close(): Promise<void>;
	abort?(): Promise<void>;
}
interface FsaHandle {
	readonly kind: "file" | "directory";
	readonly name: string;
	move?(...args: [string] | [FsaDirectoryHandle, string]): Promise<void>;
	queryPermission?(d: { mode: "read" | "readwrite" }): Promise<Permission>;
	requestPermission?(d: { mode: "read" | "readwrite" }): Promise<Permission>;
}
/** A FileSystemFileHandle, as far as fsAccessFs uses it. */
export interface FsaFileHandle extends FsaHandle {
	readonly kind: "file";
	getFile(): Promise<File>;
	createWritable(o?: { keepExistingData?: boolean }): Promise<WritableStream>;
}
/** A FileSystemDirectoryHandle, as far as fsAccessFs uses it (a real one is one). */
export interface FsaDirectoryHandle extends FsaHandle {
	readonly kind: "directory";
	getDirectoryHandle(name: string, o?: { create?: boolean }): Promise<FsaDirectoryHandle>;
	getFileHandle(name: string, o?: { create?: boolean }): Promise<FsaFileHandle>;
	removeEntry(name: string, o?: { recursive?: boolean }): Promise<void>;
	entries(): AsyncIterable<[string, FsaFileHandle | FsaDirectoryHandle]>;
}

export interface FsAccessFsOptions {
	/** Define no change methods (EROFS; open for writing EACCES), whatever the handle's permission. */
	readOnly?: boolean;
}

/** Whether this browser can pick a folder (showDirectoryPicker()); fsAccessFs itself takes any handle anywhere. */
export function fsAccessAvailable(): boolean {
	return typeof (globalThis as { showDirectoryPicker?: unknown }).showDirectoryPicker === "function";
}

/** The errno for a DOMException of the File System API (TypeMismatchError: `mismatch`), or the error itself. */
function errnoOf(e: unknown, p: string, mismatch: "ENOTDIR" | "EISDIR" = "ENOTDIR"): unknown {
	if (e instanceof FsError) return e;
	const name = (e as Error)?.name;
	const code = name === "NotFoundError" ? "ENOENT"
		: name === "TypeMismatchError" ? mismatch
		: name === "NotAllowedError" || name === "SecurityError" ? "EACCES"
		: name === "InvalidModificationError" ? "ENOTEMPTY"
		: name === "NoModificationAllowedError" ? "EBUSY"
		: name === "QuotaExceededError" ? "ENOSPC"
		: name === "TypeError" ? "EINVAL" // a name the browser refuses (getFileHandle's "Name is not allowed.")
		: undefined;
	return code ? new FsError(code, `${p}: ${(e as Error).message || name}`) : e;
}

/** Run `fn`, its DOMExceptions answered as errnos. */
async function mapped<T>(p: string, fn: () => Promise<T>, mismatch?: "ENOTDIR" | "EISDIR"): Promise<T> {
	try {
		return await fn();
	} catch (e) {
		throw errnoOf(e, p, mismatch);
	}
}

const parentOf = (p: string) => p.slice(0, p.lastIndexOf("/")) || "/";
const nameOf = (p: string) => p.slice(p.lastIndexOf("/") + 1);
const below = (p: string, root: string) => p === root || p.startsWith(root === "/" ? "/" : root + "/");

const DIR_ATTR: FsAttr = { type: "dir", mode: 0o755, uid: FS_DEFAULT_OWNER, gid: FS_DEFAULT_OWNER };
const fileAttr = (f: File): FsAttr => ({ type: "file", mode: 0o644, uid: FS_DEFAULT_OWNER, gid: FS_DEFAULT_OWNER, size: f.size, mtimeMs: f.lastModified, ctimeMs: f.lastModified, atimeMs: f.lastModified });

/** A file open in the guest, as its path's other opens and the change methods see it. */
interface OpenRec {
	/** Put its writes in place (closes its stream). */
	commit(): Promise<void>;
	getattr(): Promise<FsAttr>;
	/** It was renamed to `to`. */
	moved(to: string): void;
}

/** A path's files open in the guest: one handle they share (so they follow its move), and the files. */
interface OpenEntry {
	h: FsaFileHandle;
	files: Set<OpenRec>;
}

/** Views of shared memory (worker mode's) are refused by the stream: copy those. */
const unshared = (b: Uint8Array): Uint8Array => (typeof SharedArrayBuffer === "function" && b.buffer instanceof SharedArrayBuffer ? b.slice() : b);

/** A directory handle as an Fs (see the top of this file). Mount it with { readOnly } too to refuse changes before they reach it. */
export function fsAccessFs(dir: FsaDirectoryHandle | FileSystemDirectoryHandle, opts: FsAccessFsOptions = {}): Fs {
	const root = dir as unknown as FsaDirectoryHandle;
	const readOnly = !!opts.readOnly;
	const dirs = new Map<string, FsaDirectoryHandle>([["/", root]]);
	const open = new Map<string, OpenEntry>();
	let granted = false;

	/** The handle may be changed (queryPermission() asked until it says "granted"; a handle without it, as OPFS's in some engines, may). */
	const mayWrite = async (): Promise<boolean> => {
		if (readOnly) return false;
		if (granted || typeof root.queryPermission !== "function") return true;
		granted = (await root.queryPermission({ mode: "readwrite" }).catch(() => "denied")) === "granted";
		return granted;
	};
	const needWrite = async (p: string) => {
		if (!(await mayWrite())) throw new FsError("EROFS", `${p}: no permission to change this folder`);
	};

	const check = (p: string) => {
		if (!p.startsWith("/") || p.includes("\0") || p.split("/").some((c) => c === ".." || c === ".")) throw new FsError("EINVAL", `bad path ${JSON.stringify(p)}`);
	};

	/** Forget directory handles at `p` and below. */
	const forget = (p: string) => {
		for (const k of dirs.keys()) if (k !== "/" && below(k, p)) dirs.delete(k);
	};

	/** The directory at `p`, walked a name at a time from the nearest one known. */
	const dirAt = async (p: string): Promise<FsaDirectoryHandle> => {
		check(p);
		let h = dirs.get(p);
		if (h) return h;
		let at = p;
		while (!(h = dirs.get(at))) at = parentOf(at);
		for (const name of p.slice(at.length).split("/").filter(Boolean)) {
			const next = at === "/" ? `/${name}` : `${at}/${name}`;
			h = await mapped(next, () => h!.getDirectoryHandle(name));
			dirs.set((at = next), h);
		}
		return h;
	};

	/** The file at `p` (EISDIR for a directory): the one its open files share, if any. */
	const fileAt = async (p: string): Promise<FsaFileHandle> => {
		const o = open.get(p);
		if (o) return o.h;
		const parent = await dirAt(parentOf(p));
		return mapped(p, () => parent.getFileHandle(nameOf(p)), "EISDIR");
	};

	/**
	 * What is at `p`: a file handle, or a directory handle (cached). With
	 * `fresh` the last name is looked up again, not taken from the cache, so
	 * that a directory the host removed or replaced is seen.
	 */
	const entryAt = async (p: string, fresh = false): Promise<FsaFileHandle | FsaDirectoryHandle> => {
		check(p);
		const d = dirs.get(p);
		if (d && (!fresh || p === "/")) return d;
		const o = open.get(p);
		if (o) return o.h;
		const parent = await dirAt(parentOf(p));
		const name = nameOf(p);
		try {
			const f = await parent.getFileHandle(name);
			forget(p);
			return f;
		} catch (e) {
			if ((e as Error)?.name !== "TypeMismatchError") {
				forget(p);
				throw errnoOf(e, p);
			}
		}
		const h = await mapped(p, () => parent.getDirectoryHandle(name));
		forget(p);
		dirs.set(p, h);
		return h;
	};

	const exists = async (p: string) => {
		try {
			await entryAt(p);
			return true;
		} catch (e) {
			if (e instanceof FsError && e.code === "ENOENT") return false;
			throw e;
		}
	};

	/** Commit the writes of every open file at `p`. */
	const commitOpen = async (p: string) => {
		const o = open.get(p);
		if (o) for (const f of [...o.files]) await f.commit();
	};

	/** An open file at `p` for the guest: reads from getFile(), writes through one lazily opened writable stream. */
	const openFile = async (p: string, handle: FsaFileHandle, writable: boolean, truncate: boolean): Promise<FsFile> => {
		let path = p;
		let entry = open.get(path);
		if (!entry) open.set(path, (entry = { h: handle, files: new Set() }));
		const h = entry.h;
		let stream: WritableStream | undefined;
		/** The size and mtime with the writes not yet committed (valid while `stream`). */
		let size = 0, dirtyAt = 0;
		let closed = false;
		// Stream operations one at a time: the server runs reads concurrently with a fid's ordered writes.
		let chain: Promise<unknown> = Promise.resolve();
		const serial = <T>(fn: () => Promise<T>): Promise<T> => {
			const r = chain.then(fn);
			chain = r.catch(() => {});
			return r;
		};
		const streamOf = async (keep = true): Promise<WritableStream> => {
			if (stream) return stream;
			size = keep ? (await mapped(path, () => h.getFile())).size : 0;
			stream = await mapped(path, () => h.createWritable({ keepExistingData: keep }));
			dirtyAt = Date.now();
			return stream;
		};
		const rec: OpenRec = {
			commit: () => serial(async () => {
				const s = stream;
				if (!s) return;
				stream = undefined;
				await mapped(path, () => s.close());
			}),
			async getattr() {
				const a = fileAttr(await mapped(path, () => h.getFile()));
				return stream ? { ...a, size, mtimeMs: dirtyAt, ctimeMs: dirtyAt } : a;
			},
			moved(to) {
				path = to;
			},
		};
		entry.files.add(rec);
		const file: FsFile = {
			async read(offset, length) {
				if (stream) await rec.commit();
				const f = await mapped(path, () => h.getFile());
				return new Uint8Array(await f.slice(offset, offset + length).arrayBuffer());
			},
			write: writable ? (offset, data) => serial(async () => {
				const s = await streamOf();
				await mapped(path, () => s.write({ type: "write", position: offset, data: unshared(data) }));
				size = Math.max(size, offset + data.length);
				dirtyAt = Date.now();
				return data.length;
			}) : undefined,
			getattr: rec.getattr,
			setattr: (attr: FsSetAttr) => serial(async () => {
				if (attr.size === undefined) return; // chmod, chown, utimes: ignored
				if (!writable) throw new FsError("EBADF");
				const s = await streamOf();
				await mapped(path, () => s.write({ type: "truncate", size: attr.size! }));
				size = attr.size!;
				dirtyAt = Date.now();
			}),
			fsync: rec.commit,
			async close() {
				if (closed) return;
				closed = true;
				try {
					await rec.commit();
				} finally {
					const e = open.get(path);
					if (e?.files.delete(rec) && !e.files.size) open.delete(path);
				}
			},
		};
		// O_TRUNC: a stream that keeps nothing, put in place at the first commit.
		if (truncate) {
			try {
				await serial(() => streamOf(false));
			} catch (e) {
				await Promise.resolve(file.close!()).catch(() => {});
				throw e;
			}
		}
		return file;
	};

	const fs: Fs = {
		async getattr(p) {
			const h = await entryAt(p, true);
			if (h.kind === "directory") return { ...DIR_ATTR };
			// A file with writes not yet committed: the largest size its open files know.
			const o = open.get(p);
			if (o?.files.size) {
				const all = await Promise.all([...o.files].map((f) => f.getattr()));
				return all.reduce((a, b) => ((b.size ?? 0) > (a.size ?? 0) ? b : a));
			}
			return fileAttr(await mapped(p, () => (h as FsaFileHandle).getFile()));
		},
		async readdir(p) {
			const d = await dirAt(p);
			const out: FsDirEntry[] = [];
			await mapped(p, async () => {
				for await (const [name, h] of d.entries()) {
					if (h.kind === "directory") dirs.set(p === "/" ? `/${name}` : `${p}/${name}`, h);
					out.push({ name, type: h.kind === "directory" ? "dir" : "file" });
				}
			});
			return out;
		},
		async open(p, flags: FsOpenFlags) {
			const h = await fileAt(p);
			if ((flags.write || flags.truncate) && !(await mayWrite())) throw new FsError("EACCES", `${p}: read-only`);
			return openFile(p, h, flags.write, flags.truncate);
		},
		async statfs(): Promise<FsStatFs> {
			return { bsize: 4096, namelen: 255 };
		},
	};
	if (readOnly) return fs;

	return Object.assign(fs, {
		async create(p: string) {
			await needWrite(p);
			const parent = await dirAt(parentOf(p));
			if (await exists(p)) throw new FsError("EEXIST", p);
			const h = await mapped(p, () => parent.getFileHandle(nameOf(p), { create: true }));
			return openFile(p, h, true, false);
		},
		async mkdir(p: string) {
			await needWrite(p);
			const parent = await dirAt(parentOf(p));
			if (await exists(p)) throw new FsError("EEXIST", p);
			dirs.set(p, await mapped(p, () => parent.getDirectoryHandle(nameOf(p), { create: true })));
		},
		async remove(p: string, isDir: boolean) {
			await needWrite(p);
			if (p === "/") throw new FsError("EBUSY", "the mount's root");
			const parent = await dirAt(parentOf(p));
			const name = nameOf(p);
			if (isDir) {
				const it = (await dirAt(p)).entries()[Symbol.asyncIterator]();
				if (!(await mapped(p, () => it.next())).done) throw new FsError("ENOTEMPTY", p);
			} else {
				await mapped(p, () => parent.getFileHandle(name), "EISDIR");
				await commitOpen(p);
			}
			forget(p);
			await mapped(p, () => parent.removeEntry(name));
		},
		async rename(from: string, to: string) {
			await needWrite(from);
			if (from === to) return;
			const h = await entryAt(from);
			if (h.kind === "directory") throw new FsError("EXDEV", `${from}: a directory cannot be moved here`);
			if (typeof h.move !== "function") throw new FsError("EXDEV", "this browser cannot move files");
			const fromDir = parentOf(from), toDir = parentOf(to);
			const target = await dirAt(toDir);
			// The file at `to`, if any, is replaced by move() itself and never removed here: should the move
			// fail, it is still there. Its open files' writes are put in place first (an open stream blocks the move).
			const replacing = await exists(to);
			if (replacing) {
				if ((await entryAt(to)).kind === "directory") throw new FsError("EISDIR", to);
				await commitOpen(to);
			}
			await commitOpen(from);
			try {
				await (fromDir === toDir ? h.move(nameOf(to)) : h.move(target, nameOf(to)));
			} catch (e) {
				// An engine whose move() will not replace a file: EXDEV, so that the guest's mv copies over it instead.
				if (replacing && (e as Error)?.name === "InvalidModificationError") throw new FsError("EXDEV", `${to}: this browser cannot move a file over another`);
				throw errnoOf(e, from);
			}
			const o = open.get(from);
			if (o) {
				open.delete(from);
				open.set(to, o);
				for (const f of o.files) f.moved(to);
			}
		},
		async setattr(p: string, attr: FsSetAttr) {
			if (attr.size === undefined) return; // chmod, chown and utimes: nothing to keep them in
			await needWrite(p);
			const h = await entryAt(p);
			if (h.kind === "directory") throw new FsError("EISDIR", p);
			await commitOpen(p);
			const s = await mapped(p, () => h.createWritable({ keepExistingData: true }));
			try {
				await mapped(p, () => s.write({ type: "truncate", size: attr.size! }));
			} catch (e) {
				await s.abort?.().catch(() => {});
				throw e;
			}
			await mapped(p, () => s.close());
		},
	} satisfies Partial<Fs>);
}
