// Shared onkostennota helpers: identifiers, formatting, kost rows, media and boekhoudposten.
// The PDF builder lives in onkosten-pdf.ts.
import type { KostenI, OnkostenNotaWideI } from '$lib/models/onkosten/onkostennota';

// ---- Identifier / formatting helpers --------------------------------------------------------
export function nameSlug(s: string): string {
	return s
		.normalize('NFD')
		.replace(/[̀-ͯ]/g, '')
		.trim()
		.replace(/\s+/g, '-')
		.replace(/[^A-Za-z-]/g, '')
		.replace(/-+/g, '-')
		.replace(/^-|-$/g, '');
}

/** 12 -> "O0012" */
export function formatVolgnummer(volgnummer: number): string {
	return `O${String(volgnummer).padStart(4, '0')}`;
}

/** O0012_Onkostennota_Jan_Janssens: key for uploads and the PDF file name (without extension). */
export function onkostenIdentifier(
	volgnummer: number,
	givenName: string,
	familyName: string
): string {
	return `${formatVolgnummer(volgnummer)}_Onkostennota_${nameSlug(givenName)}_${nameSlug(familyName)}`;
}

/** What is printed behind the pre-printed "Volgnummer: 0" on the template: 12 -> "012". */
export function pdfVolgnummer(volgnummer: number): string {
	return String(volgnummer).padStart(3, '0');
}

/** "be68539007547034" -> "BE68 5390 0754 7034" */
export function formatIban(iban: string): string {
	return iban
		.replace(/\s+/g, '')
		.toUpperCase()
		.replace(/(.{4})/g, '$1 ')
		.trim();
}

export const formatEuro = (n: number) => `€ ${n.toFixed(2).replace('.', ',')}`;

/** '2026-10-01T00:00:00' -> '01/10/2026'; empty when there is no date. */
export function isoToBE(iso: string | null | undefined): string {
	if (!iso) return '';
	const [yyyy, mm, dd] = iso.slice(0, 10).split('-');
	return `${dd}/${mm}/${yyyy}`;
}

// ---- Boekhoudposten -------------------------------------------------------------------------
// Keep in sync with the backend BoekhoudpostEnum (int enum: unknown codes are rejected).
export const GEEN_BOEKHOUDPOST = 0;

export const BOEKHOUDPOSTEN: ReadonlyArray<{ code: number; label: string }> = [
	{ code: 600100, label: 'Activiteiten kosten' },
	{ code: 600200, label: 'Cultuur kosten' },
	{ code: 600300, label: 'Praesidium kosten' },
	{ code: 600400, label: 'Sport kosten' },
	{ code: 600500, label: 'Merchandise kosten' },
	{ code: 604000, label: 'Bedrijvenrelaties kosten' },
	{ code: 610000, label: 'Huur terreinen en gebouwen' },
	{ code: 610100, label: 'Huur installaties, machines, inrichting' },
	{ code: 613000, label: 'Kantoorkosten (printer, papier, schrijfgerei,...)' },
	{ code: 613010, label: 'Website (hosting, online diensten)' },
	{ code: 613025, label: 'Documentatie & Lidgelden (kranten, artikelen, boeken,...)' },
	{ code: 613040, label: 'Promotie (Facebook, Instagram, ...)' },
	{ code: 613050, label: 'Klein materiaal (sleutels, handdoeken, opbergdozen, ed.)' },
	{ code: 613070, label: 'Erelonen, honoraria en prestaties (boekhoudster, architect, ...)' },
	{ code: 613090, label: 'Vergoeding artiesten' },
	{ code: 614000, label: 'Verzekeringen' },
	{ code: 615000, label: 'Vervoersonkosten (leden km-vergoeding, bus, trein, tram)' }
];

/** Euro per km, as printed on the PDF and shown on the submit page. */
export const DEFAULT_KM_VERGOEDING = '0.44';

/** onkostenIdentifier() for a nota. */
export function notaIdentifier(nota: OnkostenNotaWideI): string {
	const { given_name, family_name } = nota.billing_information;
	return onkostenIdentifier(nota.volgnummer, given_name, family_name);
}

export function describeError(err: unknown): string {
	if (typeof err === 'string' && err) return err;
	if (err instanceof Error && err.message) return err.message;
	return 'Er ging iets mis. Probeer het opnieuw.';
}

// ---- Kost rows in an edit form --------------------------------------------------------------
/** A KostenI being edited: id is null until saved, the price may still be empty. */
export type KostenRow = Pick<KostenI, 'description' | 'boekhoudpost'> & {
	key: number;
	id: number | null;
	price_eu: number | null;
};

let rowKey = 0;

export function newRow(): KostenRow {
	return {
		key: rowKey++,
		id: null,
		description: '',
		price_eu: null,
		boekhoudpost: GEEN_BOEKHOUDPOST
	};
}

export function toRows(nota: OnkostenNotaWideI): KostenRow[] {
	return (nota.kosten ?? []).map((k) => ({
		key: rowKey++,
		id: k.id,
		description: k.description ?? '',
		price_eu: Number(k.price_eu), // Decimal: may arrive as a string
		boekhoudpost: k.boekhoudpost ?? GEEN_BOEKHOUDPOST
	}));
}

/** The `kosten` of a PUT. New rows are sent without an id. */
export function rowsToKosten(rows: KostenRow[], volgnummer: number): KostenI[] {
	return rows.map((r) => ({
		...(r.id !== null ? { id: r.id } : {}),
		onkostennota_volgnummer: volgnummer,
		description: r.description.trim(),
		price_eu: Number((r.price_eu ?? 0).toFixed(2)),
		boekhoudpost: r.boekhoudpost
	})) as KostenI[]; // cast: KostenI requires an id, new rows have none
}

export function totalOf(rows: ReadonlyArray<{ price_eu: number | null }>): number {
	return rows.reduce((sum, r) => sum + (r.price_eu ?? 0), 0);
}

export function validateRows(rows: KostenRow[]): string[] {
	const out: string[] = [];
	if (rows.length === 0) out.push('Er is minstens één aankoop nodig.');
	rows.forEach((r, i) => {
		if (!r.description.trim()) out.push(`Aankoop ${i + 1}: beschrijving ontbreekt.`);
		if (r.price_eu === null || !(r.price_eu > 0))
			out.push(`Aankoop ${i + 1}: prijs moet groter dan 0 zijn.`);
	});
	return out;
}

// ---- Media ----------------------------------------------------------------------------------
/** media_url_list entries may be plain filenames or objects with a `name`. */
export function mediaName(entry: unknown): string {
	return typeof entry === 'string' ? entry : String((entry as { name: string }).name);
}

/** Converts any image the browser can read to a JPEG on white, which the PDF builder accepts. */
export async function imageToJpeg(file: Blob): Promise<Blob> {
	const source = URL.createObjectURL(file);
	try {
		const img = new Image();
		img.src = source;
		await img.decode();

		const canvas = document.createElement('canvas');
		canvas.width = img.width;
		canvas.height = img.height;
		const ctx = canvas.getContext('2d');
		if (!ctx) throw new Error('Canvas wordt niet ondersteund.');
		ctx.fillStyle = '#FFFFFF';
		ctx.fillRect(0, 0, canvas.width, canvas.height);
		ctx.drawImage(img, 0, 0);

		const blob = await new Promise<Blob | null>((resolve) =>
			canvas.toBlob(resolve, 'image/jpeg', 0.9)
		);
		if (!blob) throw new Error('De afbeelding kon niet omgezet worden.');
		return blob;
	} finally {
		URL.revokeObjectURL(source);
	}
}
