import { error } from '@sveltejs/kit';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '#lib/server/db/index.js';
import { project } from '#lib/server/db/schema.js';
import { ingestFile } from '#lib/server/ingest.js';
import {
	readStoredFile,
	removeStored,
	uploadPartPath,
	writeUploadChunk
} from '#lib/server/storage.js';
import { idSchema } from '#lib/server/validation.js';
import type { RequestHandler } from './$types';

/** Node's readFile refuses larger files, and assembled uploads are read back whole. */
const MAX_FILE_SIZE = 2 * 1024 ** 3 - 1;

const querySchema = z.object({
	name: z.string(),
	upload: idSchema,
	offset: z.coerce.number().int().min(0),
	size: z.coerce.number().int().min(0)
});

/**
 * Receives one file in chunks sent in order as raw bodies; `name` is its path relative to the
 * upload, `upload` identifies the file, and `offset` and `size` place the chunk. The last chunk
 * answers with the ingest result, the others with `partial`.
 */
export const PUT: RequestHandler = async ({ params, request, url }) => {
	if (!idSchema.safeParse(params.id).success) error(404, 'Project not found');
	const [row] = await db.select({ id: project.id }).from(project).where(eq(project.id, params.id));
	if (!row) error(404, 'Project not found');

	// SvelteKit drops request bodies that carry no Content-Type.
	if (!request.headers.get('content-type')) {
		error(415, 'Send the file with Content-Type: application/octet-stream');
	}
	const query = querySchema.safeParse(Object.fromEntries(url.searchParams));
	if (!query.success) error(400, 'Invalid upload parameters');
	const { name, upload, offset, size } = query.data;
	if (size > MAX_FILE_SIZE) error(413, 'File is too large');

	const bytes = new Uint8Array(await request.arrayBuffer());
	const end = offset + bytes.length;
	if (end > size) error(400, 'Chunk extends past the file size');
	if (offset === 0 && end === size) return Response.json(await ingestFile(row.id, name, bytes));

	const part = uploadPartPath(row.id, upload);
	const written = await writeUploadChunk(part, offset, bytes);
	if (written === null) error(409, 'Chunks must be sent in order');
	if (end < size) return Response.json({ status: 'partial' });
	try {
		if (written !== size) error(409, 'The upload is incomplete');
		return Response.json(await ingestFile(row.id, name, await readStoredFile(part)));
	} finally {
		await removeStored(part);
	}
};
