import { mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';

const dataDir = await mkdtemp(path.join(tmpdir(), 'storage-spec-'));
vi.mock('$app/env/private', () => ({ DATA_DIR: dataDir }));

const { removeStaleUploadParts, resolveStoredPath, uploadPartPath, writeUploadChunk } =
	await import('./storage');

const projectId = '00000000-0000-4000-8000-000000000001';

afterAll(() => rm(dataDir, { recursive: true, force: true }));

describe('writeUploadChunk', () => {
	it('assembles chunks in order and accepts a retried chunk', async () => {
		const part = uploadPartPath(projectId, '00000000-0000-4000-8000-000000000002');
		expect(await writeUploadChunk(part, 0, new Uint8Array([1, 2, 3]))).toBe(3);
		expect(await writeUploadChunk(part, 3, new Uint8Array([4, 5]))).toBe(5);
		expect(await writeUploadChunk(part, 3, new Uint8Array([4, 5]))).toBe(5);
		expect([...(await readFile(resolveStoredPath(part)))]).toEqual([1, 2, 3, 4, 5]);
	});

	it('refuses chunks that leave a gap', async () => {
		const part = uploadPartPath(projectId, '00000000-0000-4000-8000-000000000003');
		expect(await writeUploadChunk(part, 4, new Uint8Array([1]))).toBeNull();
		expect(await writeUploadChunk(part, 0, new Uint8Array([1, 2]))).toBe(2);
		expect(await writeUploadChunk(part, 3, new Uint8Array([4]))).toBeNull();
	});
});

describe('removeStaleUploadParts', () => {
	it('removes only parts untouched for more than an hour', async () => {
		const stale = resolveStoredPath(uploadPartPath(projectId, 'stale'));
		const fresh = resolveStoredPath(uploadPartPath(projectId, 'fresh'));
		await writeFile(stale, '');
		await writeFile(fresh, '');
		const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
		await utimes(stale, twoHoursAgo, twoHoursAgo);

		await removeStaleUploadParts(projectId);
		await expect(readFile(stale)).rejects.toThrow();
		await expect(readFile(fresh)).resolves.toBeDefined();
	});

	it('ignores projects without uploads', async () => {
		await expect(
			removeStaleUploadParts('00000000-0000-4000-8000-000000000009')
		).resolves.toBeUndefined();
	});
});
