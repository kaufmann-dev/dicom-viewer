import { randomUUID } from 'node:crypto';
import { mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DATA_DIR } from '$app/env/private';

function dataDir(): string {
	if (!DATA_DIR) throw new Error('DATA_DIR is not set');
	return path.resolve(DATA_DIR);
}

/** Resolves a stored relative path, refusing anything outside DATA_DIR. */
export function resolveStoredPath(relativePath: string): string {
	const root = dataDir();
	const absolute = path.resolve(root, relativePath);
	if (!absolute.startsWith(root + path.sep)) throw new Error('Path escapes DATA_DIR');
	return absolute;
}

export function projectDir(projectId: string): string {
	return `projects/${projectId}`;
}

export function itemDir(projectId: string, itemId: string): string {
	return `${projectDir(projectId)}/${itemId}`;
}

export async function writeStoredFile(relativePath: string, bytes: Uint8Array): Promise<void> {
	const target = resolveStoredPath(relativePath);
	await mkdir(path.dirname(target), { recursive: true });
	const temp = `${target}.${randomUUID()}.tmp`;
	await writeFile(temp, bytes);
	await rename(temp, target);
}

export async function removeStored(relativePath: string): Promise<void> {
	await rm(resolveStoredPath(relativePath), { recursive: true, force: true });
}

/** Part file of a chunked upload; it lives in the project directory, so deleting the project removes it. */
export function uploadPartPath(projectId: string, uploadId: string): string {
	return `${projectDir(projectId)}/.uploads/${uploadId}.part`;
}

/**
 * Writes one chunk of a chunked upload at `offset` and returns the part's size. Writing a chunk
 * again overwrites it, so retries are harmless; returns null when the chunk would leave a gap.
 */
export async function writeUploadChunk(
	relativePath: string,
	offset: number,
	bytes: Uint8Array
): Promise<number | null> {
	const target = resolveStoredPath(relativePath);
	await mkdir(path.dirname(target), { recursive: true });
	let handle;
	try {
		handle = await open(target, offset === 0 ? 'w' : 'r+');
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
		throw error;
	}
	try {
		const { size } = await handle.stat();
		if (size < offset) return null;
		await handle.write(bytes, 0, bytes.length, offset);
		return Math.max(size, offset + bytes.length);
	} finally {
		await handle.close();
	}
}

export async function readStoredFile(relativePath: string): Promise<Uint8Array> {
	return readFile(resolveStoredPath(relativePath));
}

const STALE_UPLOAD_MS = 60 * 60 * 1000;

/** Removes part files of chunked uploads that were abandoned more than an hour ago. */
export async function removeStaleUploadParts(projectId: string, now = Date.now()): Promise<void> {
	const dir = resolveStoredPath(`${projectDir(projectId)}/.uploads`);
	const names = await readdir(dir).catch(() => [] as string[]);
	for (const name of names) {
		const file = path.join(dir, name);
		const info = await stat(file).catch(() => null);
		if (info && now - info.mtimeMs > STALE_UPLOAD_MS) await rm(file, { force: true });
	}
}
