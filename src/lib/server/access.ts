import { and, asc, eq, inArray, isNull, ne, sql, type SQL } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { instance, item, passcodeItem, project } from '#lib/server/db/schema.js';
import {
	FILES_KEY,
	groupName,
	itemOrder,
	MODELS_KEY,
	studyKey,
	type CatalogItem,
	type CatalogProject,
	type MissingThumbnail,
	type ThumbnailRef
} from '#lib/catalog.js';
import type { DownloadRow } from '#lib/server/download.js';

function viewerItemIds(passcodeId: string) {
	return db
		.select({ id: passcodeItem.itemId })
		.from(passcodeItem)
		.where(eq(passcodeItem.passcodeId, passcodeId));
}

function accessFilter(locals: App.Locals): SQL | undefined {
	if (locals.admin) return undefined;
	if (locals.viewer) return inArray(item.id, viewerItemIds(locals.viewer.passcodeId));
	return inArray(item.id, []);
}

export async function canAccessItem(locals: App.Locals, itemId: string): Promise<boolean> {
	const [row] = await db
		.select({ id: item.id })
		.from(item)
		.where(and(eq(item.id, itemId), accessFilter(locals)));
	return Boolean(row);
}

/** Admins may always download; viewers only when their passcode allows it. */
export function canDownload(locals: App.Locals): boolean {
	return Boolean(locals.admin || locals.viewer?.allowDownload);
}

export type DownloadFilter = { itemId: string } | { projectId: string; study?: string };

/**
 * Stored files the caller may download, in item and slice order. `study: 'stl'` selects 3D models
 * and `study: 'files'` the uploaded photos and PDF files.
 */
export async function downloadRows(
	locals: App.Locals,
	filter: DownloadFilter
): Promise<DownloadRow[]> {
	if (!canDownload(locals)) return [];
	let scope: SQL | undefined;
	if ('itemId' in filter) {
		scope = eq(item.id, filter.itemId);
	} else if (filter.study === MODELS_KEY) {
		scope = and(eq(item.projectId, filter.projectId), eq(item.kind, 'stl'));
	} else if (filter.study === FILES_KEY) {
		scope = and(
			eq(item.projectId, filter.projectId),
			isNull(item.studyInstanceUid),
			inArray(item.kind, ['photo', 'pdf'])
		);
	} else if (filter.study !== undefined) {
		scope = and(
			eq(item.projectId, filter.projectId),
			eq(item.studyInstanceUid, filter.study),
			ne(item.kind, 'stl')
		);
	} else {
		scope = eq(item.projectId, filter.projectId);
	}
	return db
		.select({
			projectName: project.name,
			itemId: item.id,
			kind: item.kind,
			label: item.label,
			seriesNumber: item.seriesNumber,
			studyInstanceUid: item.studyInstanceUid,
			studyDate: item.studyDate,
			studyDescription: item.studyDescription,
			createdAt: item.createdAt,
			path: instance.path,
			size: instance.size
		})
		.from(instance)
		.innerJoin(item, eq(item.id, instance.itemId))
		.innerJoin(project, eq(project.id, item.projectId))
		.where(and(scope, accessFilter(locals)))
		.orderBy(
			asc(item.studyDate),
			asc(item.seriesNumber),
			asc(item.label),
			asc(item.id),
			asc(instance.sortKey)
		);
}

type CatalogRow = Omit<CatalogItem, 'thumbnail'> & {
	projectId: string;
	projectName: string;
	studyInstanceUid: string | null;
	studyDate: string | null;
	studyDescription: string | null;
};

/**
 * Groups items by project and study; STL items form a "3D models" group, and uploaded photos and
 * PDF files a "Photos & documents" group. Studies are newest first, and projects are ordered by
 * their newest study.
 */
export function groupCatalog(
	rows: CatalogRow[],
	thumbnails: Map<string, ThumbnailRef> = new Map()
): CatalogProject[] {
	const projects = new Map<string, CatalogProject>();
	for (const row of rows) {
		let p = projects.get(row.projectId);
		if (!p) {
			p = { id: row.projectId, name: row.projectName, studies: [] };
			projects.set(row.projectId, p);
		}
		const key = studyKey(row);
		let study = p.studies.find((s) => s.key === key);
		if (!study) {
			const group = groupName(key);
			study = {
				key,
				date: group ? null : row.studyDate,
				description: group ?? row.studyDescription,
				items: []
			};
			p.studies.push(study);
		}
		study.items.push({
			id: row.id,
			kind: row.kind,
			label: row.label,
			modality: row.modality,
			sopClassUid: row.sopClassUid,
			instanceCount: row.instanceCount,
			volume: row.volume,
			seriesNumber: row.seriesNumber,
			thumbnail: thumbnails.get(row.id) ?? null
		});
	}

	const latest = (p: CatalogProject) =>
		p.studies.reduce((max, s) => ((s.date ?? '') > max ? (s.date ?? '') : max), '');
	for (const p of projects.values()) {
		p.studies.sort((a, b) => (b.date ?? '').localeCompare(a.date ?? ''));
		for (const s of p.studies) {
			s.items.sort(
				(a, b) =>
					itemOrder(a) - itemOrder(b) ||
					(a.seriesNumber ?? 0) - (b.seriesNumber ?? 0) ||
					a.label.localeCompare(b.label)
			);
		}
	}
	return [...projects.values()].sort(
		(a, b) => latest(b).localeCompare(latest(a)) || a.name.localeCompare(b.name)
	);
}

/** Middle instance (by slice order) of each item; STL, photo and PDF file items have one instance. */
async function middleInstances(itemIds: string[]): Promise<Map<string, ThumbnailRef>> {
	if (itemIds.length === 0) return new Map();
	const rows = await db.execute<{
		item_id: string;
		id: string;
		frames: number | null;
		thumbnail: boolean;
	}>(sql`
		select item_id, id, frames, thumbnail from (
			select ${instance.itemId} as item_id, ${instance.id} as id, ${instance.thumbnail} as thumbnail,
				(${instance.geometry}->>'frames')::int as frames,
				row_number() over (partition by ${instance.itemId} order by ${instance.sortKey}) as position,
				count(*) over (partition by ${instance.itemId}) as total
			from ${instance}
			where ${inArray(instance.itemId, itemIds)}
		) ranked
		where position = total / 2 + 1
	`);
	return new Map(
		rows.map((r) => [r.item_id, { instanceId: r.id, frames: r.frames ?? 1, stored: r.thumbnail }])
	);
}

/** Thumbnails the project's items other than reports still need; the admin's browser renders them. */
export async function missingThumbnails(projectId: string): Promise<MissingThumbnail[]> {
	const items = await db
		.select({ id: item.id, kind: item.kind })
		.from(item)
		.where(and(eq(item.projectId, projectId), ne(item.kind, 'sr')));
	const middles = await middleInstances(items.map((i) => i.id));
	return items.flatMap(({ id, kind }) => {
		const middle = middles.get(id);
		return middle && !middle.stored && kind !== 'sr'
			? [{ instanceId: middle.instanceId, frames: middle.frames, kind }]
			: [];
	});
}

/** All items visible to the current admin or viewer, grouped for display. */
export async function listCatalog(locals: App.Locals): Promise<CatalogProject[]> {
	const rows = await db
		.select({
			id: item.id,
			kind: item.kind,
			label: item.label,
			modality: item.modality,
			sopClassUid: item.sopClassUid,
			instanceCount: item.instanceCount,
			volume: item.volume,
			seriesNumber: item.seriesNumber,
			projectId: project.id,
			projectName: project.name,
			studyInstanceUid: item.studyInstanceUid,
			studyDate: item.studyDate,
			studyDescription: item.studyDescription
		})
		.from(item)
		.innerJoin(project, eq(project.id, item.projectId))
		.where(accessFilter(locals));
	const thumbnails = await middleInstances(rows.filter((r) => r.kind !== 'sr').map((r) => r.id));
	return groupCatalog(rows, thumbnails);
}
