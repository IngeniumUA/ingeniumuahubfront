<script lang="ts">
	import { onMount } from 'svelte';
	import { CoreOnkostenNotaAPI } from '$lib/core_api/onkostennota_api';
	import Header from '$lib/components/layout/header.svelte';
	import {
		buildOnkostenPdf,
		downloadPdf,
		getTemplateBytes,
		MAX_TABLE_ROWS,
		RECEIPTS_PER_PAGE
	} from '$lib/utilities/onkosten-pdf';
	import {
		describeError,
		formatEuro,
		imageToJpeg,
		nameSlug,
		notaIdentifier,
		totalOf,
		DEFAULT_KM_VERGOEDING
	} from '$lib/utilities/onkosten-utils';
	import type {
		BillingInformation,
		KostenInI,
		OnkostenNotaWideI,
		OnkostenNotaWideInI
	} from '$lib/models/onkosten/onkostennota';
	import { auth } from '$lib/states/auth.svelte';

	// --- Formulierstatus (enkel wat niet in de modellen zit) ---
	/** Een KostenInI in opbouw: de prijs mag nog leeg zijn. */
	type Row = Omit<KostenInI, 'price_eu'> & { key: number; price_eu: number | null };
	/** Een bon die nog lokaal staat: de JPEG zelf en een object-URL voor de preview. */
	type Receipt = { blob: Blob; url: string };

	let { data }: { data: { billing: Partial<BillingInformation> } } = $props();

	// Enkel de beginwaarden uit `data` zijn nodig, dus de "state_referenced_locally"-waarschuwing is hier ok.
	// svelte-ignore state_referenced_locally
	let billing = $state<BillingInformation>({
		given_name: data.billing.given_name ?? '',
		family_name: data.billing.family_name ?? '',
		iban: data.billing.iban ?? ''
	});
	let datum = $state(todayLocalISO());

	let nextRowKey = 0;
	let rows = $state<Row[]>([]);
	let receipts = $state.raw<Receipt[]>([]);

	// Backend-status
	let busy = $state(false);
	let busyLabel = $state('');
	let createdNota = $state.raw<OnkostenNotaWideI | null>(null);
	let pendingUploads = $state<number[]>([]); // indexen van bonnen die nog niet geüpload zijn

	/** bv. O0012_Onkostennota_Jan_Janssens */
	const createdIdentifier = $derived(createdNota ? notaIdentifier(createdNota) : '');
	// Na het aanmaken van de nota (of tijdens het indienen) mag het formulier niet meer wijzigen.
	const locked = $derived(busy || createdNota !== null);
	const total = $derived(totalOf(rows));
	const pagesCount = $derived(Math.max(1, Math.ceil(receipts.length / RECEIPTS_PER_PAGE)));

	onMount(() => {
		for (let i = 0; i < 3; i++) addExpenseRow();
		// Alvast ophalen; een fout wordt pas bij het indienen gemeld.
		getTemplateBytes().catch((err) => console.error(err));
		return () => receipts.forEach((r) => URL.revokeObjectURL(r.url));
	});

	function todayLocalISO(): string {
		const d = new Date();
		const mm = String(d.getMonth() + 1).padStart(2, '0');
		const dd = String(d.getDate()).padStart(2, '0');
		return `${d.getFullYear()}-${mm}-${dd}`;
	}

	// --- 2. ONKOSTENRIJEN ---
	function addExpenseRow() {
		rows.push({ key: nextRowKey++, description: '', price_eu: null });
	}

	function removeExpenseRow(key: number) {
		rows = rows.filter((r) => r.key !== key);
	}

	// --- 3. BONNEN UPLOADEN ---
	async function fileToReceipt(file: File): Promise<Receipt> {
		const blob = await imageToJpeg(file);
		return { blob, url: URL.createObjectURL(blob) };
	}

	async function addReceipts(files: File[]) {
		try {
			const converted = await Promise.all(files.map(fileToReceipt));
			if (locked) {
				converted.forEach((r) => URL.revokeObjectURL(r.url));
				return;
			}
			receipts = [...receipts, ...converted];
		} catch (err) {
			console.error(err);
			alert('Een van de afbeeldingen kon niet gelezen worden.');
		}
	}

	async function handleReceiptsUpload(event: Event & { currentTarget: HTMLInputElement }) {
		const input = event.currentTarget;
		const files = Array.from(input.files ?? []);
		input.value = '';
		await addReceipts(files);
	}

	async function handlePaste(event: ClipboardEvent) {
		const clipboard = event.clipboardData;
		if (!clipboard || locked) return;

		// Tekst plakken in een invoerveld moet gewoon blijven werken.
		if (event.target instanceof HTMLInputElement && clipboard.types.includes('text/plain')) return;

		const images = Array.from(clipboard.files).filter((f) => f.type.startsWith('image/'));
		if (!images.length) return;

		event.preventDefault();
		await addReceipts(images);
	}

	function removeReceipt(index: number) {
		URL.revokeObjectURL(receipts[index].url);
		receipts = receipts.filter((_, i) => i !== index);
	}

	// <backend>
	// --- 4. BACKEND ---
	// Authenticatie (bearer token) gebeurt in CoreOnkostenNotaAPI via getAuthorizationHeaders.
	// De API-klasse gooit strings (bv. "Failed to post onkostennota: <antwoord van de server>").
	// Zelfde controles als de backend (BillingInformationIn); de backend blijft beslissen.
	const normalizeIban = (s: string): string => s.replace(/\s+/g, '').toUpperCase();

	function isValidIban(s: string): boolean {
		const normalized = normalizeIban(s);
		if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(normalized)) return false;
		const digits = (normalized.slice(4) + normalized.slice(0, 4))
			.split('')
			.map((c) => parseInt(c, 36))
			.join('');
		let rem = 0;
		for (const d of digits) rem = (rem * 10 + Number(d)) % 97;
		return rem === 1;
	}

	/** De body van de POST, opgebouwd uit het formulier. */
	function buildNota(): OnkostenNotaWideInI {
		return {
			user_email: auth.user!.email,
			datum_gemaakte_kosten: `${datum}T00:00:00`,
			billing_information: {
				given_name: billing.given_name.trim(),
				family_name: billing.family_name.trim(),
				iban: normalizeIban(billing.iban)
			},
			// Lege rijen vallen weg.
			kosten: rows
				.filter((r) => r.description.trim() || r.price_eu !== null)
				.map((r) => ({ description: r.description.trim(), price_eu: Number((r.price_eu ?? 0).toFixed(2)) }))
		};
	}

	// Geeft de indexen terug die mislukt zijn, zodat enkel die opnieuw gaan.
	async function uploadReceipts(volgnummer: number, indexes: number[]): Promise<number[]> {
		const results = await Promise.allSettled(
			indexes.map((i) =>
				CoreOnkostenNotaAPI.uploadMedia(
					null,
					volgnummer,
					receipts[i].blob,
					`bon-${String(i + 1).padStart(2, '0')}.jpg`
				)
			)
		);
		return indexes.filter((_, n) => results[n].status === 'rejected');
	}
	// </backend>

	function resetForm() {
		receipts.forEach((r) => URL.revokeObjectURL(r.url));
		receipts = [];
		createdNota = null;
		pendingUploads = [];
		datum = todayLocalISO();
		rows = [];
		for (let i = 0; i < 3; i++) addExpenseRow();
	}

	/** De eerste fout in het formulier, of null. */
	function validate(nota: OnkostenNotaWideInI): string | null {
		const { given_name, family_name, iban } = nota.billing_information;
		if (!given_name || !family_name || !iban || !datum) return 'Vul alle persoonsgegevens en de datum in.';
		if (nota.kosten.length === 0) return 'Voeg minstens één aankoop toe.';
		if (nota.kosten.length > MAX_TABLE_ROWS) {
			return `Er passen maximaal ${MAX_TABLE_ROWS} aankopen op de onkostennota.`;
		}
		if (!isValidIban(iban)) return 'Dit is geen geldig IBAN. Controleer het rekeningnummer.';
		if (!nameSlug(given_name) || !nameSlug(family_name)) {
			return 'Voornaam en naam moeten minstens één letter (a-z) bevatten.';
		}
		return null;
	}

	// --- 5. INDIENEN: eerst de gegevens, dan de bonnen ---
	// Opnieuw aanroepen na het aanmaken uploadt enkel de mislukte bonnen.
	async function submitNota() {
		if (busy) return;

		const input = createdNota ? null : buildNota();
		const problem = input && validate(input);
		if (problem) {
			alert(problem);
			return;
		}

		busy = true;
		try {
			// 1. De gegevens. Pas hierna bestaat het volgnummer.
			if (input) {
				busyLabel = 'Onkostennota aanmaken…';
				createdNota = await CoreOnkostenNotaAPI.postOnkostennota(null, input, true);
				pendingUploads = receipts.map((_, i) => i);
			}

			// 2. Alle bonnen, onder dat volgnummer.
			if (pendingUploads.length) {
				busyLabel = 'Bonnen uploaden…';
				pendingUploads = await uploadReceipts(createdNota!.volgnummer, pendingUploads);
				if (pendingUploads.length) {
					alert(`${pendingUploads.length} bon(nen) konden niet geüpload worden. Probeer het opnieuw.`);
				}
			}
		} catch (err) {
			console.error(err);
			alert(describeError(err));
		} finally {
			busy = false;
			busyLabel = '';
		}
	}

	// --- 6. PDF: enkel op vraag, van de nota zoals de backend ze bewaard heeft ---
	async function downloadNotaPdf() {
		if (busy || !createdNota) return;
		busy = true;
		busyLabel = 'PDF genereren…';
		try {
			const bytes = await buildOnkostenPdf(
				createdNota,
				receipts.map((r) => r.blob)
			);
			downloadPdf(bytes, `${notaIdentifier(createdNota)}.pdf`);
		} catch (err) {
			console.error(err);
			alert(describeError(err));
		} finally {
			busy = false;
			busyLabel = '';
		}
	}
</script>

<svelte:head>
	<title>Onkostennota Indienen | Ingenium UA</title>
	<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&display=swap" rel="stylesheet" />
</svelte:head>

<svelte:window onpaste={handlePaste} />

<header>
	<Header whiteTheme={true} />
</header>

<div class="page">
	<main class="container">
		<!-- Na het aanmaken van de nota is het formulier vergrendeld: nota en PDF moeten overeenkomen
		     en opnieuw proberen mag nooit een tweede nota (volgnummer) aanmaken. -->
		<fieldset class="lock" disabled={locked}>
			<!-- 1. PERSOONSGEGEVENS -->
			<section class="card">
				<div class="card-title"><span>1. Persoonsgegevens</span></div>

				<div class="grid-2">
					<div class="form-group">
						<label for="voornaam">Voornaam *</label>
						<input type="text" id="voornaam" placeholder="Bijv. Jan" required bind:value={billing.given_name} />
					</div>
					<div class="form-group">
						<label for="achternaam">Naam *</label>
						<input type="text" id="achternaam" placeholder="Bijv. Janssens" required bind:value={billing.family_name} />
					</div>
					<div class="form-group">
						<label for="iban">Rekeningnummer (IBAN) *</label>
						<input type="text" id="iban" placeholder="BE00 0000 0000 0000" required bind:value={billing.iban} />
					</div>
				</div>
			</section>

			<!-- 2. GEMAAKTE ONKOSTEN -->
			<section class="card">
				<div class="card-title">
					<span>2. Gemaakte Onkosten</span>
					<button type="button" class="btn btn-outline" onclick={addExpenseRow}>+ Aankoop toevoegen</button>
				</div>

				<div class="form-group date-group">
					<label for="datum">Datum van gemaakte kosten *</label>
					<input type="date" id="datum" required bind:value={datum} />
				</div>

				<p class="km-info">Vervoersonkosten worden voor {DEFAULT_KM_VERGOEDING.replace('.', ',')} euro/km vergoed.</p>

				<div>
					{#each rows as row (row.key)}
						<div class="expense-row">
							<input
								type="text"
								placeholder="Beschrijving van aankoop"
								bind:value={row.description}
							/>
							<input
								type="number"
								placeholder="Prijs (€)"
								step="0.01"
								min="0"
								bind:value={row.price_eu}
							/>
							<button
								type="button"
								class="btn btn-danger"
								onclick={() => removeExpenseRow(row.key)}
								title="Verwijder rij">✕</button
							>
						</div>
					{/each}
				</div>

				<div class="total-bar">
					<span>Totaalbedrag:</span>
					<span>{formatEuro(total)}</span>
				</div>
			</section>

			<!-- 3. BONNEN & FOTO'S UPLOADEN -->
			<section class="card">
				<div class="card-title">
					<span>3. Bonnen &amp; Foto's Uploaden</span>
					<span class="badge">
						{receipts.length} bon(nen) ({pagesCount} bijlagepagina{pagesCount === 1 ? '' : "'s"})
					</span>
				</div>
				<p class="upload-help">
					Upload hier de foto's van je kasticketjes of facturen. Ze worden automatisch op de witte
					bijlagepagina van de onkostennota geplaatst (<strong>maximaal 4 bonnen per pagina</strong>, bij
					meer bonnen komt er automatisch een pagina bij).
				</p>

				<input
					type="file"
					id="receiptInput"
					accept="image/*"
					multiple
					hidden
					onchange={handleReceiptsUpload}
				/>
				<button
					type="button"
					class="upload-zone"
					onclick={() => document.getElementById('receiptInput')?.click()}
				>
					<strong>Klik hier om bonnen of foto's toe te voegen, of plak een screenshot (Ctrl+V / ⌘V)</strong>
					<span class="upload-sub">Ondersteunt JPG, PNG, WEBP (meerdere foto's tegelijk mogelijk)</span>
				</button>

				<div class="receipt-preview-grid">
					{#each receipts as rec, index (rec)}
						<div class="receipt-thumb">
							<img src={rec.url} alt="Bon {index + 1}" />
							<button type="button" onclick={() => removeReceipt(index)} title="Verwijder bon">✕</button>
						</div>
					{/each}
				</div>
			</section>

		</fieldset>

		{#if createdNota}
			<div class="template-status-bar" class:ok={!pendingUploads.length} class:error={pendingUploads.length}>
				<span>
					Onkostennota {createdIdentifier} is ingediend{pendingUploads.length
					? `, maar ${pendingUploads.length} bon(nen) zijn nog niet geüpload`
					: ''}.
				</span>
			</div>
		{/if}

		<!-- ACTIEKNOPPEN -->
		<div class="actions">
			{#if createdNota}
				<button type="button" class="btn btn-outline btn-large" disabled={busy} onclick={resetForm}>
					Nieuwe onkostennota
				</button>
				{#if pendingUploads.length}
					<button type="button" class="btn btn-outline btn-large" disabled={busy} onclick={submitNota}>
						Bonnen opnieuw uploaden
					</button>
				{/if}
				<button type="button" class="btn btn-primary btn-large" disabled={busy} onclick={downloadNotaPdf}>
					{busy ? busyLabel : 'PDF downloaden'}
				</button>
			{:else}
				<button type="button" class="btn btn-primary btn-large" disabled={busy} onclick={submitNota}>
					{busy ? busyLabel : 'Onkostennota indienen'}
				</button>
			{/if}
		</div>
	</main>
</div>

<style>
    :root {
        --ing-dark: #0a1931;
        --ing-blue: #1c2b78;
        --ing-accent: #3b4ba8;
        --ing-light: #e2e8f0;
        --ing-bg: #f8fafc;
        --text-main: #1e293b;
        --text-muted: #64748b;
        --danger: #ef4444;
        --success: #10b981;
        --radius: 10px;
    }

    .page {
        font-family: 'Inter', sans-serif;
        background-color: var(--ing-bg);
        color: var(--text-main);
        line-height: 1.5;
        min-height: 100vh;
    }

    .page :global(*),
    .page :global(*::before),
    .page :global(*::after) {
        box-sizing: border-box;
    }

    /* --- CONTAINER & CARDS --- */
    .container {
        max-width: 850px;
        margin: 2rem auto;
        padding: 0 1rem;
    }

    .card {
        background: white;
        border-radius: var(--radius);
        padding: 2rem;
        margin-bottom: 1.5rem;
        box-shadow: 0 2px 8px rgba(0, 0, 0, 0.05);
        border: 1px solid var(--ing-light);
    }

    .card-title {
        font-size: 1.15rem;
        font-weight: 700;
        color: var(--ing-blue);
        margin-bottom: 1.25rem;
        padding-bottom: 0.5rem;
        border-bottom: 2px solid var(--ing-light);
        display: flex;
        justify-content: space-between;
        align-items: center;
    }

    .grid-2 {
        display: grid;
        grid-template-columns: 1fr 1fr;
        gap: 1rem;
    }

    @media (max-width: 640px) {
        .grid-2 {
            grid-template-columns: 1fr;
        }
    }

    .form-group {
        margin-bottom: 1rem;
    }

    .date-group {
        max-width: 320px;
        margin-bottom: 1.25rem;
    }

    label {
        display: block;
        font-size: 0.875rem;
        font-weight: 600;
        margin-bottom: 0.4rem;
        color: var(--text-main);
    }

    input[type='text'],
    input[type='email'],
    input[type='date'],
    input[type='number'] {
        width: 100%;
        padding: 0.65rem 0.85rem;
        border: 1px solid #cbd5e1;
        border-radius: 6px;
        font-size: 0.95rem;
        font-family: inherit;
        transition:
                border-color 0.2s,
                box-shadow 0.2s;
    }

    input:focus {
        outline: none;
        border-color: var(--ing-blue);
        box-shadow: 0 0 0 3px rgba(28, 43, 120, 0.15);
    }

    /* --- KNOPPEN --- */
    .btn {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 0.5rem;
        padding: 0.65rem 1.2rem;
        border-radius: 6px;
        font-weight: 600;
        font-size: 0.9rem;
        font-family: inherit;
        cursor: pointer;
        border: none;
        transition: all 0.2s;
    }

    .btn-large {
        font-size: 1.05rem;
        padding: 0.85rem 2rem;
    }

    .btn-primary {
        background-color: var(--ing-blue);
        color: white;
    }

    .btn-primary:hover {
        background-color: var(--ing-dark);
    }

    .btn-outline {
        background-color: transparent;
        border: 1px solid var(--ing-blue);
        color: var(--ing-blue);
    }

    .btn-outline:hover {
        background-color: rgba(28, 43, 120, 0.05);
    }

    .btn-danger {
        background-color: #fee2e2;
        color: var(--danger);
        padding: 0.5rem 0.8rem;
    }

    .btn-danger:hover {
        background-color: #fecaca;
    }

    .btn:disabled {
        opacity: 0.5;
        cursor: not-allowed;
    }

    /* --- ONKOSTEN RIJEN --- */
    .expense-row {
        display: grid;
        grid-template-columns: 3.5fr 1.2fr auto;
        gap: 0.75rem;
        align-items: center;
        margin-bottom: 0.75rem;
    }

    @media (max-width: 640px) {
        .expense-row {
            grid-template-columns: 1fr;
            background: #f8fafc;
            padding: 0.75rem;
            border-radius: 6px;
            border: 1px solid var(--ing-light);
        }
    }

    .total-bar {
        display: flex;
        justify-content: flex-end;
        align-items: center;
        gap: 1.5rem;
        margin-top: 1.25rem;
        padding-top: 1rem;
        border-top: 2px solid var(--ing-light);
        font-size: 1.2rem;
        font-weight: 700;
        color: var(--ing-dark);
    }

    .km-info {
        font-size: 0.85rem;
        color: var(--text-muted);
        margin-bottom: 1rem;
        font-style: italic;
    }

    /* --- BONNEN UPLOAD --- */
    .badge {
        font-size: 0.85rem;
        font-weight: 500;
        color: var(--text-muted);
    }

    .upload-help {
        font-size: 0.9rem;
        color: var(--text-muted);
        margin-bottom: 1rem;
    }

    .upload-sub {
        display: block;
        font-size: 0.85rem;
        color: var(--text-muted);
        margin-top: 0.25rem;
    }

    .upload-zone {
        display: block;
        width: 100%;
        background: none;
        font: inherit;
        color: inherit;
        border: 2px dashed #94a3b8;
        border-radius: 8px;
        padding: 2rem;
        text-align: center;
        cursor: pointer;
        transition:
                border-color 0.2s,
                background 0.2s;
    }

    .upload-zone:hover,
    .upload-zone:focus-visible {
        border-color: var(--ing-blue);
        background: #f1f5f9;
    }

    .receipt-preview-grid {
        display: grid;
        grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
        gap: 1rem;
        margin-top: 1.25rem;
    }

    .receipt-thumb {
        position: relative;
        border: 1px solid var(--ing-light);
        border-radius: 6px;
        overflow: hidden;
        background: #fff;
        aspect-ratio: 3/4;
        display: flex;
        align-items: center;
        justify-content: center;
    }

    .receipt-thumb img {
        max-width: 100%;
        max-height: 100%;
        object-fit: contain;
    }

    .receipt-thumb button {
        position: absolute;
        top: 5px;
        right: 5px;
        background: rgba(239, 68, 68, 0.9);
        color: white;
        border: none;
        border-radius: 50%;
        width: 26px;
        height: 26px;
        cursor: pointer;
        font-weight: bold;
    }

    /* --- STATUS BALK --- */
    .template-status-bar {
        background: #eef2ff;
        border: 1px solid #c7d2fe;
        color: var(--ing-blue);
        padding: 0.75rem 1rem;
        border-radius: 8px;
        margin-bottom: 1.5rem;
        display: flex;
        justify-content: space-between;
        align-items: center;
        font-size: 0.88rem;
        flex-wrap: wrap;
        gap: 0.5rem;
    }

    .template-status-bar.ok {
        background: #ecfdf5;
        border-color: #a7f3d0;
        color: #065f46;
    }

    .template-status-bar.error {
        background: #fef2f2;
        border-color: #fecaca;
        color: #991b1b;
    }

    .lock {
        border: 0;
        padding: 0;
        margin: 0;
        min-width: 0;
    }

    /* --- ACTIEKNOPPEN --- */
    .actions {
        display: flex;
        flex-wrap: wrap;
        justify-content: flex-end;
        gap: 1rem;
        margin-bottom: 4rem;
    }
</style>