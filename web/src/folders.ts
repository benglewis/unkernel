// SPDX-License-Identifier: MIT
// Copyright (C) 2026 the unkernel contributors
// Folders from this computer mounted in the guest (Settings > Storage,
// Settings.tsx): a directory the user picks with showDirectoryPicker(),
// served by the SDK's fsAccessFs() (js/web/fsaccess.ts) through vm.mount().
//  - Mount a folder… picks one (read-only unless the box is cleared; the
//    browser asks for write access then) and mounts it at the path given,
//    /mnt/<folder name> by default. The handle is kept in IndexedDB
//    (kw-folders), so the folder is offered again at the next load.
//  - At boot each kept folder whose permission the browser still grants
//    (queryPermission()) is mounted again; the others are listed as needing
//    permission, and a click asks for it (requestPermission() needs a user
//    gesture) and mounts.
//  - Unmount unmounts it in the guest (EBUSY while a guest process uses it)
//    and forgets it.
// A folder mounted read/write lets guest programs change and delete the real
// files. Their writes reach a file when the guest program closes or fsyncs it.
// The machine is not suspended while a folder is mounted (boot.ts): a
// resumed session would need the folder back before it runs.
// Only Chromium-based browsers have showDirectoryPicker(); elsewhere the
// section is hidden.

import { useSyncExternalStore } from "react";
import { KW } from "./kw.ts";
import { fsAccessAvailable, fsAccessFs, type KernelHandle, type Mount } from "./sdk.ts";

/** A folder handle as far as this file uses it (lib.dom's lack queryPermission in some versions). */
interface DirHandle extends FileSystemDirectoryHandle {
	queryPermission?(d: { mode: "read" | "readwrite" }): Promise<PermissionState>;
	requestPermission?(d: { mode: "read" | "readwrite" }): Promise<PermissionState>;
}

interface Kept {
	id: number;
	handle: DirHandle;
	/** The guest path. */
	path: string;
	readOnly: boolean;
}

export interface FolderState {
	id: number;
	/** The folder's name on this computer. */
	name: string;
	path: string;
	readOnly: boolean;
	phase: "mounted" | "mounting" | "needs permission" | "waiting" | "failed";
	error?: string;
}

export interface FoldersView {
	/** showDirectoryPicker() is here. */
	available: boolean;
	/** The machine runs. */
	running: boolean;
	folders: FolderState[];
}

const DB = "kw-folders", STORE = "folders";
const listeners = new Set<() => void>();
const kept = new Map<number, Kept>();
const state = new Map<number, FolderState>();
const mounts = new Map<number, Mount>();
let view: FoldersView = { available: false, running: false, folders: [] };
let vm: KernelHandle | undefined;
let log: (msg: string) => void = (m) => console.warn(m);
let loaded: Promise<void> | undefined;

function publish(): void {
	view = { available: fsAccessAvailable(), running: !!vm, folders: [...state.values()] };
	for (const l of listeners) l();
}

/** The kept folders, for the Settings section. */
export function useFolders(): FoldersView {
	return useSyncExternalStore((l) => {
		listeners.add(l);
		void load();
		return () => listeners.delete(l);
	}, () => view);
}

/** Whether a folder is mounted now (the machine is then not suspended). */
export function foldersMounted(): boolean {
	return [...mounts.values()].some((m) => m.mounted);
}

const req = <T>(r: IDBRequest<T>): Promise<T> => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });

async function db<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => Promise<T>): Promise<T> {
	const open = indexedDB.open(DB, 1);
	open.onupgradeneeded = () => open.result.createObjectStore(STORE, { keyPath: "id", autoIncrement: true });
	const d = await req(open);
	try {
		return await fn(d.transaction(STORE, mode).objectStore(STORE));
	} finally {
		d.close();
	}
}

/** Read the kept folders once (no IndexedDB, or no picker: none). */
function load(): Promise<void> {
	return (loaded ??= (async () => {
		if (!fsAccessAvailable() || typeof indexedDB === "undefined") return publish();
		try {
			const all = await db("readonly", (s) => req(s.getAll() as IDBRequest<Kept[]>));
			for (const k of all) {
				kept.set(k.id, k);
				state.set(k.id, { id: k.id, name: k.handle.name, path: k.path, readOnly: k.readOnly, phase: vm ? "needs permission" : "waiting" });
			}
		} catch (e) {
			log(`[folders] the kept folders could not be read: ${(e as Error)?.message ?? e}`);
		}
		publish();
	})());
}

const mode = (k: Kept): "read" | "readwrite" => (k.readOnly ? "read" : "readwrite");

function set(id: number, s: Partial<FolderState>): void {
	const cur = state.get(id);
	if (cur) state.set(id, { ...cur, ...s });
	publish();
}

/** Mount kept folder `id` (its permission granted). */
async function mountKept(id: number): Promise<void> {
	const k = kept.get(id), machine = vm;
	if (!k || !machine || mounts.get(id)?.mounted) return;
	set(id, { phase: "mounting", error: undefined });
	try {
		const m = await machine.mount(k.path, fsAccessFs(k.handle, { readOnly: k.readOnly }), { readOnly: k.readOnly });
		mounts.set(id, m);
		set(id, { phase: "mounted" });
		log(`[folders] ${k.handle.name} is mounted at ${k.path}${k.readOnly ? " (read-only)" : " (read/write)"}`);
	} catch (e) {
		set(id, { phase: "failed", error: (e as Error)?.message ?? String(e) });
	}
}

/** The machine runs: kept folders the browser still allows are mounted again, the others wait for a click. */
export function attachFolders(machine: KernelHandle, hostLog: (msg: string) => void): void {
	vm = machine;
	log = hostLog;
	void machine.exited.then(() => {
		if (vm !== machine) return;
		vm = undefined;
		mounts.clear();
		for (const id of state.keys()) set(id, { phase: "waiting", error: undefined });
	});
	void load().then(async () => {
		for (const k of kept.values()) {
			const p = await k.handle.queryPermission?.({ mode: mode(k) }).catch(() => "denied" as const);
			if (p === "granted") await mountKept(k.id);
			else set(k.id, { phase: "needs permission" });
		}
	});
}

/** Ask for the browser's permission for kept folder `id` (from a click) and mount it. */
export async function grantFolder(id: number): Promise<void> {
	const k = kept.get(id);
	if (!k) return;
	const p = await k.handle.requestPermission?.({ mode: mode(k) }).catch(() => "denied" as const) ?? "granted";
	if (p !== "granted") return set(id, { phase: "needs permission", error: "the browser did not allow it" });
	await mountKept(id);
}

/** Pick a folder (from a click), keep it and mount it at `path` (default /mnt/<its name>). */
export async function mountFolder(readOnly: boolean, path: string): Promise<void> {
	const pick = (globalThis as { showDirectoryPicker?: (o: { mode: "read" | "readwrite"; id?: string }) => Promise<DirHandle> }).showDirectoryPicker;
	if (!pick || !vm) return;
	let handle: DirHandle;
	try {
		handle = await pick({ mode: readOnly ? "read" : "readwrite", id: "kw-mount" });
	} catch (e) {
		if ((e as Error)?.name !== "AbortError") KW.ui?.toast(`Mount a folder: ${(e as Error)?.message ?? e}`);
		return;
	}
	const at = path.trim() || `/mnt/${handle.name}`;
	if ([...kept.values()].some((k) => k.path === at)) return void KW.ui?.toast(`A folder is kept for ${at} already: unmount it first`);
	await load();
	let id: number;
	try {
		id = await db("readwrite", (s) => req(s.add({ handle, path: at, readOnly }) as IDBRequest<number>));
	} catch (e) {
		return void KW.ui?.toast(`Mount a folder: it could not be kept (${(e as Error)?.message ?? e})`);
	}
	kept.set(id, { id, handle, path: at, readOnly });
	state.set(id, { id, name: handle.name, path: at, readOnly, phase: "mounting" });
	await mountKept(id);
}

/** Unmount kept folder `id` in the guest and forget it. */
export async function unmountFolder(id: number): Promise<void> {
	const m = mounts.get(id);
	if (m?.mounted) {
		try {
			await m.unmount();
		} catch (e) {
			return void KW.ui?.toast(`Unmount ${m.path}: ${(e as Error)?.message ?? e}`);
		}
	}
	mounts.delete(id);
	kept.delete(id);
	state.delete(id);
	publish();
	await db("readwrite", (s) => req(s.delete(id))).catch((e: unknown) => log(`[folders] could not forget folder ${id}: ${(e as Error)?.message ?? e}`));
}
