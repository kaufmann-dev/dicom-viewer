import dcmjs from 'dcmjs';
import { isPdf } from '#lib/server/file-types.js';
import type { SrDocument } from '#lib/sr.js';
import { framesAreRegular, type InstanceGeometry } from './geometry';
import { asString, extractSrDocument } from './sr';

export type ParsedDicom = {
	kind: 'image' | 'sr' | 'pdf';
	sopInstanceUid: string;
	sopClassUid: string;
	seriesInstanceUid: string;
	studyInstanceUid: string | null;
	studyDate: string | null;
	studyDescription: string | null;
	seriesDescription: string | null;
	seriesNumber: number | null;
	modality: string | null;
	geometry: InstanceGeometry;
	sr: SrDocument | null;
	/** The document of an Encapsulated PDF instance. */
	pdf: Uint8Array | null;
	documentTitle: string | null;
};

export type ParseResult = { ok: true; dicom: ParsedDicom } | { ok: false; reason: string };

const SR_SOP_CLASS_PREFIX = '1.2.840.10008.5.1.4.1.1.88.';
const ENCAPSULATED_PDF_SOP_CLASS = '1.2.840.10008.5.1.4.1.1.104.1';
const PIXEL_DATA_TAG = '7FE00010';

export function isDicomPart10(bytes: Uint8Array): boolean {
	return (
		bytes.length > 132 &&
		bytes[128] === 0x44 &&
		bytes[129] === 0x49 &&
		bytes[130] === 0x43 &&
		bytes[131] === 0x4d
	);
}

function numbers(value: unknown): number[] | undefined {
	const list = (Array.isArray(value) ? value : [value]).map(Number);
	return value !== undefined && list.every(Number.isFinite) ? list : undefined;
}

function integer(value: unknown): number | undefined {
	const n = Number(Array.isArray(value) ? value[0] : value);
	return value !== undefined && value !== '' && Number.isFinite(n) ? n : undefined;
}

/** The first item of a naturalized sequence, which dcmjs may give as an array or an object. */
function first(value: unknown): Record<string, unknown> | undefined {
	const item = Array.isArray(value) ? value[0] : value;
	return item && typeof item === 'object' ? (item as Record<string, unknown>) : undefined;
}

function sameVector(a: number[], b: number[]): boolean {
	return a.length === b.length && a.every((v, i) => Math.abs(v - b[i]) < 1e-3);
}

/**
 * Geometry of an image instance. Multi-frame instances (e.g. Enhanced CT) keep their slice
 * positions and orientation in the per-frame and shared functional groups.
 */
function imageGeometry(dataset: Record<string, unknown>): InstanceGeometry {
	const frames = integer(dataset.NumberOfFrames) ?? 1;
	const geometry: InstanceGeometry = {
		position: numbers(dataset.ImagePositionPatient),
		orientation: numbers(dataset.ImageOrientationPatient),
		rows: integer(dataset.Rows),
		columns: integer(dataset.Columns),
		frames,
		instanceNumber: integer(dataset.InstanceNumber)
	};
	if (frames <= 1) return geometry;

	const perFrame = Array.isArray(dataset.PerFrameFunctionalGroupsSequence)
		? (dataset.PerFrameFunctionalGroupsSequence as unknown[]).map(first)
		: [];
	const shared = first(dataset.SharedFunctionalGroupsSequence);
	const orientationOf = (group: Record<string, unknown> | undefined) =>
		numbers(first(group?.PlaneOrientationSequence)?.ImageOrientationPatient);
	const orientation = geometry.orientation ?? orientationOf(perFrame[0]) ?? orientationOf(shared);
	const positions = perFrame.map((group) =>
		numbers(first(group?.PlanePositionSequence)?.ImagePositionPatient)
	);
	geometry.orientation = orientation;
	geometry.position ??= positions[0];
	geometry.regularFrames =
		orientation?.length === 6 &&
		positions.length === frames &&
		positions.every((p) => p?.length === 3) &&
		perFrame.every((group) => {
			const own = orientationOf(group);
			return !own || sameVector(own, orientation);
		}) &&
		framesAreRegular(positions as number[][], orientation);
	return geometry;
}

/** Joins the bytes of an OB value, which dcmjs gives as one or more buffers. */
function bytesOf(value: unknown): Uint8Array | null {
	const parts = (Array.isArray(value) ? value : [value]).filter(
		(part): part is ArrayBuffer | ArrayBufferView =>
			part instanceof ArrayBuffer || ArrayBuffer.isView(part)
	);
	if (parts.length === 0) return null;
	const views = parts.map((part) =>
		part instanceof ArrayBuffer
			? new Uint8Array(part)
			: new Uint8Array(part.buffer, part.byteOffset, part.byteLength)
	);
	const bytes = new Uint8Array(views.reduce((sum, view) => sum + view.length, 0));
	let offset = 0;
	for (const view of views) {
		bytes.set(view, offset);
		offset += view.length;
	}
	return bytes;
}

/** Parses a DICOM Part 10 file header (everything before the pixel data). */
export function parseDicom(bytes: Uint8Array): ParseResult {
	if (!isDicomPart10(bytes)) return { ok: false, reason: 'not a DICOM file' };

	let dataset: Record<string, unknown>;
	try {
		// Large uploads arrive in a buffer of their own, which needs no copy.
		const buffer =
			bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
				? bytes.buffer
				: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
		const file = dcmjs.data.DicomMessage.readFile(buffer as ArrayBuffer, {
			ignoreErrors: true,
			untilTag: PIXEL_DATA_TAG,
			includeUntilTagValue: false
		});
		dataset = dcmjs.data.DicomMetaDictionary.naturalizeDataset(file.dict);
	} catch {
		return { ok: false, reason: 'unreadable DICOM file' };
	}

	const sopInstanceUid = asString(dataset.SOPInstanceUID);
	const sopClassUid = asString(dataset.SOPClassUID);
	const seriesInstanceUid = asString(dataset.SeriesInstanceUID);
	if (!sopInstanceUid || !sopClassUid || !seriesInstanceUid) {
		return { ok: false, reason: 'missing SOP or series identifiers' };
	}

	const isSr = sopClassUid.startsWith(SR_SOP_CLASS_PREFIX);
	let pdf: Uint8Array | null = null;
	if (sopClassUid === ENCAPSULATED_PDF_SOP_CLASS) {
		if (asString(dataset.MIMETypeOfEncapsulatedDocument)?.trim() !== 'application/pdf') {
			return { ok: false, reason: 'encapsulated document is not a PDF' };
		}
		pdf = bytesOf(dataset.EncapsulatedDocument);
		if (!pdf || !isPdf(pdf)) return { ok: false, reason: 'empty encapsulated document' };
	}
	const rows = integer(dataset.Rows);
	const columns = integer(dataset.Columns);
	if (!isSr && !pdf && (!rows || !columns)) {
		return { ok: false, reason: 'no image or report content' };
	}

	return {
		ok: true,
		dicom: {
			kind: isSr ? 'sr' : pdf ? 'pdf' : 'image',
			sopInstanceUid,
			sopClassUid,
			seriesInstanceUid,
			studyInstanceUid: asString(dataset.StudyInstanceUID) ?? null,
			studyDate: asString(dataset.StudyDate) ?? null,
			studyDescription: asString(dataset.StudyDescription) ?? null,
			seriesDescription: asString(dataset.SeriesDescription) ?? null,
			seriesNumber: integer(dataset.SeriesNumber) ?? null,
			modality: asString(dataset.Modality) ?? null,
			geometry: imageGeometry(dataset),
			sr: isSr ? extractSrDocument(dataset) : null,
			pdf,
			documentTitle: asString(dataset.DocumentTitle) ?? null
		}
	};
}
