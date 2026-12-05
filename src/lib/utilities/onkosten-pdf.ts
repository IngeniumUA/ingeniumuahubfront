import { PDFDocument, PDFName, PDFArray, PDFDict, StandardFonts, rgb, type PDFFont } from 'pdf-lib';
import type { OnkostenNotaWideI } from '$lib/models/onkosten/onkostennota';
import {
	formatEuro,
	formatIban,
	isoToBE,
	pdfVolgnummer,
	DEFAULT_KM_VERGOEDING,
	GEEN_BOEKHOUDPOST
} from './onkosten-utils';

export const TEMPLATE_URL =
	'https://ingeniumuapublic.blob.core.windows.net/ingeniumuaimages/onkostennota/IngeniumUA-VZW_Template_2026-2027.pdf';

/** The template table has room for this many rows. */
export const MAX_TABLE_ROWS = 15;
export const RECEIPTS_PER_PAGE = 4;

// EXACTE GEKALIBREERDE COÖRDINATEN
const PDF_COORDS = {
	volgnummer: { x: 525, y: 746 }, // komt achter het voorgedrukte "Volgnummer: 0"
	voornaam: { x: 140, y: 672 },
	achternaam: { x: 140, y: 657 },
	email: { x: 140, y: 642 },
	iban: { x: 140, y: 627 },
	datum: { x: 105, y: 599 },
	kmVergoeding: { x: 205, y: 584 },
	tableStartY: 512,
	tableRowStep: 16.0,
	colPostX: 60, // kolom Boekhoudpost
	colDescX: 122,
	colPriceX: 518,
	totalY: 264,
	voldaanOp: { x: 145, y: 175 },
	signature: { x: 80, y: 100, w: 165, h: 60 }
};

// Bonnen (max. 4 per pagina)
const GRID_BOXES = [
	{ x: 45, y: 430, w: 235, h: 350 },
	{ x: 315, y: 430, w: 235, h: 350 },
	{ x: 45, y: 50, w: 235, h: 350 },
	{ x: 315, y: 50, w: 235, h: 350 }
];

let templatePdfBytes: ArrayBuffer | null = null;

/** The template, fetched once. Throws when it cannot be loaded. */
export async function getTemplateBytes(): Promise<ArrayBuffer> {
	if (!templatePdfBytes) {
		const res = await fetch(TEMPLATE_URL);
		if (!res.ok) throw new Error(`De PDF-template kon niet geladen worden (HTTP ${res.status}).`);
		templatePdfBytes = await res.arrayBuffer();
	}
	return templatePdfBytes;
}

// Verwijdert alle formulier-widgets (de blauwe vakjes) en het AcroForm-woordenboek,
// zonder pdf-lib's form.removeField() (die kan dangling referenties achterlaten).
function stripFormFields(pdfDoc: PDFDocument) {
	const widget = PDFName.of('Widget');
	for (const page of pdfDoc.getPages()) {
		const annots = page.node.lookupMaybe(PDFName.of('Annots'), PDFArray);
		if (!annots) continue;
		for (let i = annots.size() - 1; i >= 0; i--) {
			const annot = annots.lookupMaybe(i, PDFDict);
			if (annot && annot.get(PDFName.of('Subtype')) === widget) annots.remove(i);
		}
	}
	pdfDoc.catalog.delete(PDFName.of('AcroForm'));
}

// Helvetica (WinAnsi) throws on characters it cannot encode (emoji, newlines, ...).
// A failing PDF after the nota is already finished would be annoying, so replace them.
function safeText(font: PDFFont, text: string): string {
	return Array.from(text.replace(/\s+/g, ' '))
		.map((ch) => {
			try {
				font.encodeText(ch);
				return ch;
			} catch {
				return '?';
			}
		})
		.join('');
}

async function embedImage(pdfDoc: PDFDocument, blob: Blob, label: string) {
	const bytes = new Uint8Array(await blob.arrayBuffer());
	// Sniff the content: the server's content-type is not relied on.
	if (bytes[0] === 0x89 && bytes[1] === 0x50) return pdfDoc.embedPng(bytes);
	if (bytes[0] === 0xff && bytes[1] === 0xd8) return pdfDoc.embedJpg(bytes);
	throw new Error(
		`${label} is geen JPG- of PNG-afbeelding en kan niet in de PDF geplaatst worden.`
	);
}

/**
 * Fills the original Ingenium PDF template.
 * Values that are not there (yet), such as a boekhoudpost, the voldaan date or the signature,
 * are left blank. Throws rather than returning a PDF that silently misses rows or receipts.
 *
 * @param nota      the nota as returned by the backend
 * @param media     the receipts (JPG or PNG), 4 per page, in this order
 * @param signature the quaestor's signature (JPG or PNG), if there is one
 */
export async function buildOnkostenPdf(
	nota: OnkostenNotaWideI,
	media: Blob[] = [],
	signature: Blob | null = null
): Promise<Uint8Array> {
	const kosten = nota.kosten ?? [];
	if (kosten.length > MAX_TABLE_ROWS) {
		throw new Error(`Er passen maximaal ${MAX_TABLE_ROWS} aankopen op de onkostennota.`);
	}

	const pdfDoc = await PDFDocument.load(await getTemplateBytes());
	const fontRegular = await pdfDoc.embedFont(StandardFonts.Helvetica);
	const fontBold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);

	// Verwijder blauwe vakjes (formuliervelden)
	stripFormFields(pdfDoc);

	const page1 = pdfDoc.getPages()[0];
	const color = rgb(0, 0, 0);
	const text = (
		value: string | null | undefined,
		pos: { x: number; y: number },
		size = 10,
		font = fontRegular
	) => {
		if (value) page1.drawText(safeText(font, value), { ...pos, size, font, color });
	};

	const billing = nota.billing_information;

	text(pdfVolgnummer(nota.volgnummer), PDF_COORDS.volgnummer, 12, fontBold);
	text(billing?.given_name, PDF_COORDS.voornaam);
	text(billing?.family_name, PDF_COORDS.achternaam);
	text(nota.user_email, PDF_COORDS.email);
	text(formatIban(billing?.iban ?? ''), PDF_COORDS.iban);
	text(isoToBE(nota.datum_gemaakte_kosten), PDF_COORDS.datum);
	text(DEFAULT_KM_VERGOEDING, PDF_COORDS.kmVergoeding);

	let total = 0;
	kosten.forEach((k, index) => {
		const y = PDF_COORDS.tableStartY - index * PDF_COORDS.tableRowStep;
		if (k.boekhoudpost && k.boekhoudpost !== GEEN_BOEKHOUDPOST) {
			text(String(k.boekhoudpost), { x: PDF_COORDS.colPostX, y }, 9.5);
		}
		text(k.description, { x: PDF_COORDS.colDescX, y }, 9.5);

		// price_eu is a Decimal: the backend may send it as a string.
		const price = Number(k.price_eu ?? NaN);
		if (Number.isFinite(price)) {
			total += price;
			text(formatEuro(price), { x: PDF_COORDS.colPriceX, y }, 9.5);
		}
	});
	text(formatEuro(total), { x: PDF_COORDS.colPriceX, y: PDF_COORDS.totalY }, 10, fontBold);

	text(isoToBE(nota.datum_onkosten_voldaan), PDF_COORDS.voldaanOp, 9.5);

	if (signature?.size) {
		const image = await embedImage(pdfDoc, signature, 'De handtekening');
		const { x, y, w, h } = PDF_COORDS.signature;
		page1.drawImage(image, { x, y, ...image.scaleToFit(w, h) });
	}

	for (let i = 0; i < media.length; i++) {
		const pageIndex = Math.floor(i / RECEIPTS_PER_PAGE) + 1;
		const targetPage =
			pageIndex < pdfDoc.getPageCount()
				? pdfDoc.getPage(pageIndex)
				: pdfDoc.addPage([595.28, 841.89]);
		const slot = GRID_BOXES[i % RECEIPTS_PER_PAGE];
		const image = await embedImage(pdfDoc, media[i], `Bon ${i + 1}`);
		const dims = image.scaleToFit(slot.w, slot.h);

		targetPage.drawImage(image, {
			x: slot.x + (slot.w - dims.width) / 2,
			y: slot.y + (slot.h - dims.height) / 2,
			width: dims.width,
			height: dims.height
		});
	}

	return pdfDoc.save({ updateFieldAppearances: false });
}

export function downloadPdf(pdfBytes: Uint8Array, fileName: string) {
	const blob = new Blob([pdfBytes as BlobPart], { type: 'application/pdf' });
	const url = URL.createObjectURL(blob);
	const link = document.createElement('a');
	link.href = url;
	link.download = fileName;
	document.body.appendChild(link);
	link.click();
	document.body.removeChild(link);
	URL.revokeObjectURL(url);
}
