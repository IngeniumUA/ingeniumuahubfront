<script lang="ts">
	import { untrack } from 'svelte';
	import { buildOnkostenPdf, downloadPdf } from '$lib/utilities/onkosten-pdf';
	import {
		formatEuro,
		formatIban,
		formatVolgnummer,
		isoToBE,
		describeError,
		mediaName,
		notaIdentifier,
		rowsToKosten,
		toRows,
		totalOf,
		validateRows,
		BOEKHOUDPOSTEN,
		GEEN_BOEKHOUDPOST,
		type KostenRow
	} from '$lib/utilities/onkosten-utils';
	import { OnkostenNotaEnum, type OnkostenNotaWideI } from '$lib/models/onkosten/onkostennota';
	import { CoreOnkostenNotaAPI } from '$lib/core_api/onkostennota_api';

	let {
		isOpen = $bindable(false),
		nota,
		refresh
	}: {
		isOpen?: boolean;
		nota: OnkostenNotaWideI;
		refresh: () => void;
	} = $props();

	type MediaItem = { filename: string; state: 'loading' | 'ok' | 'error'; blob: Blob | null; url: string | null };

	const KNOWN_CODES = new Set(BOEKHOUDPOSTEN.map((p) => p.code));
	const SIG_WIDTH = 340;
	const SIG_HEIGHT = 110;
	// The drawn signature is remembered in this browser so the quaestor does not redraw it for every nota.
	const SIG_STORAGE_KEY = 'ingenium_quaestor_signature';

	// --- State ---
	let saved = $state.raw<OnkostenNotaWideI | null>(null); // the nota as last returned by a PUT
	const current = $derived(saved ?? nota);
	const identifier = $derived(notaIdentifier(current));
	const readonly = $derived(current.onkostennota_status === OnkostenNotaEnum.afgewerkt);

	let rows = $state<KostenRow[]>([]);
	let voldaan = $state(todayISO());
	let note = $state(''); // the admin's remark / reason for rejection
	let initialSnapshot = $state('');
	const totalEuro = $derived(totalOf(rows));
	const dirty = $derived(!readonly && snapshot() !== initialSnapshot);

	let receipts = $state.raw<MediaItem[]>([]);
	let signatureMedia = $state.raw<MediaItem | null>(null);
	let signatureError = $state(false); // the stored signature could not be fetched
	let hasSignature = $state(false); // the pad holds a signature
	let signatureOnServer = false; // a signature file exists for this nota
	let signatureChanged = false; // the pad changed since it was last uploaded
	const receiptsLoading = $derived(receipts.some((r) => r.state === 'loading'));

	let dialog = $state<HTMLDialogElement>();
	let busy = $state(false);
	let busyLabel = $state('');
	let problems = $state<string[]>([]);
	let info = $state('');

	let sigCanvas: HTMLCanvasElement | null = null;
	let sigCtx = $state.raw<CanvasRenderingContext2D | null>(null);
	let sigDrawing = false;
	let shownSignatureUrl: string | null = null;
	let loadToken = 0; // bumped on every (re)load so late responses of an older nota are dropped

	// --- Opening and closing: the dialog follows `isOpen`; every opening starts from the `nota` prop ---
	$effect(() => {
		const d = dialog;
		if (!d) return;
		if (isOpen) {
			untrack(() => {
				if (d.open) return;
				init(nota);
				d.showModal();
			});
		} else {
			untrack(() => {
				if (d.open) d.close();
				releaseMedia();
			});
		}
	});

	// A signature that is already on the server replaces the remembered one as soon as it has loaded.
	$effect(() => {
		const url = signatureMedia?.url;
		if (sigCtx && url && url !== shownSignatureUrl) {
			shownSignatureUrl = url;
			drawSignatureFrom(url).then(() => (hasSignature = true));
		}
	});

	// Free the object URLs when the component goes away.
	$effect(() => revokeMediaUrls);

	function todayISO() {
		const d = new Date();
		return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
	}

	function snapshot(): string {
		return JSON.stringify([rows, voldaan, note]);
	}

	/** Puts a nota into the form. Called every time the modal opens. */
	function init(n: OnkostenNotaWideI) {
		releaseMedia();
		saved = null;
		rows = toRows(n);
		voldaan = n.datum_onkosten_voldaan?.slice(0, 10) ?? todayISO();
		note = n.note ?? '';
		initialSnapshot = snapshot();
		signatureOnServer = false;
		signatureError = false;
		signatureChanged = false;
		problems = [];
		info = '';
		clearPad();
		loadRememberedSignature();
		loadMedia(n);
	}

	// --- Media: fetched through the API (bearer token), shown as object URLs ---
	function revokeMediaUrls() {
		for (const item of [...receipts, signatureMedia]) if (item?.url) URL.revokeObjectURL(item.url);
	}

	function releaseMedia() {
		loadToken++;
		revokeMediaUrls();
		receipts = [];
		signatureMedia = null;
		shownSignatureUrl = null;
	}

	async function fetchItem(id: string, filename: string): Promise<MediaItem> {
		try {
			const blob = await CoreOnkostenNotaAPI.fetchMedia(null, current.volgnummer, filename);
			return { filename, state: 'ok', blob, url: URL.createObjectURL(blob) };
		} catch (err) {
			console.error(err);
			return { filename, state: 'error', blob: null, url: null };
		}
	}

	// Receipts are listed in media_url_list. The signature is stored separately (its own endpoint), so it
	// is fetched on its own: 404 means "not signed yet".
	async function loadSignature(id = identifier, token = loadToken) {
		signatureError = false;
		try {
			const blob = await CoreOnkostenNotaAPI.fetchSignature(null, current.volgnummer);
			if (token !== loadToken) return;
			if (blob) {
				signatureMedia = { filename: 'signature', state: 'ok', blob, url: URL.createObjectURL(blob) };
				signatureOnServer = true;
			}
		} catch (err) {
			if (token !== loadToken) return;
			console.error(err);
			signatureError = true;
		}
	}

	async function loadMedia(n: OnkostenNotaWideI) {
		const token = ++loadToken;
		const id = notaIdentifier(n);
		const names = (n.media_url_list ?? []).map(mediaName);
		receipts = names.map((filename) => ({ filename, state: 'loading', blob: null, url: null }));
		await Promise.all([
			loadSignature(id, token),
			...names.map(async (filename) => {
				const item = await fetchItem(id, filename);
				if (token !== loadToken) {
					if (item.url) URL.revokeObjectURL(item.url);
					return;
				}
				receipts = receipts.map((r) => (r.filename === filename ? item : r));
			})
		]);
	}

	async function retryItem(item: MediaItem) {
		const token = loadToken;
		receipts = receipts.map((r) => (r.filename === item.filename ? { ...r, state: 'loading' } : r));
		const fresh = await fetchItem(identifier, item.filename);
		if (token !== loadToken) {
			if (fresh.url) URL.revokeObjectURL(fresh.url);
			return;
		}
		receipts = receipts.map((r) => (r.filename === item.filename ? fresh : r));
		// The "not all receipts loaded" message is out of date once nothing has failed any more.
		if (!receipts.some((r) => r.state === 'error')) {
			problems = problems.filter((p) => !p.startsWith('Niet alle bonnen'));
		}
	}

	// --- Signature pad (canvas) ---
	/** Svelte action: runs when the canvas appears (not in the read-only view). */
	function signaturePad(node: HTMLCanvasElement) {
		const ctx = node.getContext('2d')!;
		ctx.strokeStyle = '#0a1931';
		ctx.lineWidth = 2.2;
		ctx.lineCap = 'round';
		ctx.lineJoin = 'round';
		sigCanvas = node;
		sigCtx = ctx;
		loadRememberedSignature();
		return {
			destroy() {
				sigCanvas = null;
				sigCtx = null;
			}
		};
	}

	function loadRememberedSignature() {
		if (!sigCtx || signatureMedia?.url) return;
		try {
			const remembered = localStorage.getItem(SIG_STORAGE_KEY);
			if (remembered) drawSignatureFrom(remembered).then(() => (hasSignature = true));
		} catch {
			// storage can be unavailable (private window): the pad still works
		}
	}

	function clearPad() {
		sigCtx?.clearRect(0, 0, SIG_WIDTH, SIG_HEIGHT);
		hasSignature = false;
	}

	function drawSignatureFrom(url: string): Promise<void> {
		return new Promise((resolve) => {
			const img = new Image();
			img.onload = () => {
				if (sigCtx) {
					const scale = Math.min(SIG_WIDTH / img.width, SIG_HEIGHT / img.height);
					const w = img.width * scale;
					const h = img.height * scale;
					sigCtx.clearRect(0, 0, SIG_WIDTH, SIG_HEIGHT);
					sigCtx.drawImage(img, (SIG_WIDTH - w) / 2, (SIG_HEIGHT - h) / 2, w, h);
				}
				resolve();
			};
			img.onerror = () => resolve();
			img.src = url;
		});
	}

	function rememberSignature() {
		try {
			if (hasSignature && sigCanvas) localStorage.setItem(SIG_STORAGE_KEY, sigCanvas.toDataURL('image/png'));
			else localStorage.removeItem(SIG_STORAGE_KEY);
		} catch {
			// ignore
		}
	}

	function sigPosition(e: PointerEvent) {
		const rect = sigCanvas!.getBoundingClientRect();
		return {
			x: (e.clientX - rect.left) * (SIG_WIDTH / rect.width),
			y: (e.clientY - rect.top) * (SIG_HEIGHT / rect.height)
		};
	}

	function sigDown(e: PointerEvent) {
		if (busy || !sigCtx || !sigCanvas) return;
		e.preventDefault();
		sigCanvas.setPointerCapture(e.pointerId);
		sigDrawing = true;
		const p = sigPosition(e);
		sigCtx.beginPath();
		sigCtx.moveTo(p.x, p.y);
		sigCtx.lineTo(p.x, p.y); // a tap leaves a dot
		sigCtx.stroke();
	}

	function sigMove(e: PointerEvent) {
		if (!sigDrawing || !sigCtx) return;
		e.preventDefault();
		const p = sigPosition(e);
		sigCtx.lineTo(p.x, p.y);
		sigCtx.stroke();
	}

	function sigUp() {
		if (!sigDrawing) return;
		sigDrawing = false;
		hasSignature = true;
		signatureChanged = true;
		rememberSignature();
	}

	function clearSignature() {
		clearPad();
		signatureChanged = true;
		rememberSignature();
	}

	async function onSignatureFile(e: Event) {
		const input = e.currentTarget as HTMLInputElement;
		const file = input.files?.[0];
		input.value = '';
		if (!file) return;
		const url = URL.createObjectURL(file);
		await drawSignatureFrom(url);
		URL.revokeObjectURL(url);
		hasSignature = true;
		signatureChanged = true;
		rememberSignature();
	}

	/** The signature as a PNG, or null when the pad is empty. */
	function signatureToBlob(): Promise<Blob | null> {
		if (!hasSignature || !sigCanvas) return Promise.resolve(null);
		return new Promise((resolve) => sigCanvas!.toBlob((blob) => resolve(blob), 'image/png'));
	}

	// --- Validation ---
	function validate(finalize: boolean): string[] {
		const out = validateRows(rows);
		if (finalize) {
			rows.forEach((r, i) => {
				if (r.boekhoudpost === GEEN_BOEKHOUDPOST) out.push(`Aankoop ${i + 1}: kies een boekhoudpost.`);
			});
		}
		if (finalize) {
			if (!voldaan) out.push('Vul de datum "Onkosten voldaan op" in.');
			if (!hasSignature) out.push('Plaats een handtekening.');
			if (receiptsLoading) out.push('De bonnen worden nog geladen.');
			else if (receipts.some((r) => r.state === 'error')) {
				out.push('Niet alle bonnen konden geladen worden. Laad ze eerst opnieuw: de PDF zou onvolledig zijn.');
			}
		}
		return out;
	}

	/** The body of the PUT: the whole nota with the quaestor's changes applied. */
	function buildNota(finalize: boolean, refuse: boolean): OnkostenNotaWideI {
		const status = finalize ? OnkostenNotaEnum.afgewerkt : refuse ? OnkostenNotaEnum.afgewezen: current.onkostennota_status;
		return {
			...current,
			datum_onkosten_voldaan: voldaan ? `${voldaan}T00:00:00` : null,
			onkostennota_status: status,
			note: note.trim() || null,
			kosten: rowsToKosten(rows, current.volgnummer)
		};
	}

	function applyUpdated(updated: OnkostenNotaWideI) {
		saved = updated;
		rows = toRows(updated);
		voldaan = updated.datum_onkosten_voldaan?.slice(0, 10) ?? voldaan;
		note = updated.note ?? '';
		initialSnapshot = snapshot();
		refresh();
	}

	async function run(label: string, task: () => Promise<void>) {
		problems = [];
		info = '';
		busy = true;
		busyLabel = label;
		try {
			await task();
		} catch (err) {
			console.error(err);
			problems = [describeError(err)];
		} finally {
			busy = false;
			busyLabel = '';
		}
	}

	// --- Actions ---
	async function save() {
		const found = validate(false);
		if (found.length) {
			problems = found;
			return;
		}
		await run('Opslaan…', async () => {
			applyUpdated(await CoreOnkostenNotaAPI.putOnkostennota(null, current.volgnummer, buildNota(false, false)));
			info = 'Wijzigingen opgeslagen.';
		});
	}

	async function afwijzen() {
		const found = validate(false);
		if (found.length) {
			problems = found;
			return;
		}
		await run('Opslaan…', async () => {
			applyUpdated(await CoreOnkostenNotaAPI.putOnkostennota(null, current.volgnummer, buildNota(false, true)));
			info = 'Wijzigingen opgeslagen.';
		});
	}

	/** Builds the PDF from the nota as last saved and downloads it. */
	async function makePdf() {
		const bytes = await buildOnkostenPdf(
			current,
			receipts.flatMap((r) => (r.blob ? [r.blob] : [])),
			signatureMedia?.blob ?? null
		);
		downloadPdf(bytes, `${identifier}.pdf`);
	}

	async function finalize() {
		const found = validate(true);
		if (found.length) {
			problems = found;
			return;
		}
		await run('Afwerken…', async () => {
			// -- Signature first. It is uploaded once: a retry after a failed save does not upload it again.
			const signature = await signatureToBlob();
			if (signature && (!signatureOnServer || signatureChanged)) {
				busyLabel = 'Handtekening uploaden…';
				await CoreOnkostenNotaAPI.uploadSignature(null, identifier, signature);
				signatureOnServer = true;
				signatureChanged = false;
				const url = URL.createObjectURL(signature);
				shownSignatureUrl = url; // already on the pad, no need to draw it again
				signatureMedia = { filename: 'signature.png', state: 'ok', blob: signature, url };
			}

			// -- Then the data, with the finished status. Only now is the nota finished.
			busyLabel = 'Onkostennota afwerken…';
			applyUpdated(await CoreOnkostenNotaAPI.putOnkostennota(null, current.volgnummer, buildNota(true, false)));

			// -- Finally the PDF. If this fails the nota is already finished; the read-only view can download it again.
			busyLabel = "";
			info = 'Onkostennota is afgewerkt.';
		});
	}

	async function downloadAgain() {
		if (signatureError) {
			problems = ['De handtekening kon niet geladen worden: de PDF zou onvolledig zijn. Probeer opnieuw.'];
			return;
		}
		await run('PDF genereren…', async () => {
			await makePdf();
		});
	}

	function requestClose() {
		if (busy) return;
		if (dirty && !confirm('Je hebt niet-opgeslagen wijzigingen. Toch sluiten?')) return;
		isOpen = false; // the effect above closes the dialog
	}
</script>

<dialog
	bind:this={dialog}
	class="onkosten-modal"
	aria-labelledby="onkosten-modal-title"
	oncancel={(e) => {
		e.preventDefault(); // ESC goes through requestClose so unsaved edits are not lost silently
		requestClose();
	}}
	onclose={() => (isOpen = false)}
>
	<header class="modal-head">
		<div>
			<h2 class="text-white">Onkostennota_{formatVolgnummer(current.volgnummer)}_{current.billing_information.given_name}_{current.billing_information.family_name}</h2>
			<p class="text-white sub">
				{current.billing_information.given_name}
				{current.billing_information.family_name}
			</p>
		</div>
		<div class="head-right">
			<span class="badge" class:done={readonly}>{readonly ? 'Afgewerkt' : 'In afwachting'}</span>
			<button type="button" class="btn btn-outline" disabled={busy} onclick={requestClose}>Sluiten</button>
		</div>
	</header>

	<div class="modal-body">
		{#if problems.length}
			<div class="banner error" role="alert">
				{#each problems as p}<div>{p}</div>{/each}
			</div>
		{/if}
		{#if info}
			<div class="banner success" role="status">{info}</div>
		{/if}

		<section>
			<h3>Lid</h3>
			<dl class="facts">
				<div><dt>E-mail</dt><dd>{current.user_email}</dd></div>
				<div><dt>IBAN</dt><dd>{formatIban(current.billing_information.iban)}</dd></div>
				<div><dt>Datum gemaakte kosten</dt><dd>{isoToBE(current.datum_gemaakte_kosten)}</dd></div>
			</dl>
		</section>

		<section>
			<h3>Aankopen &amp; boekhoudposten</h3>
			<div class="rows-head"><span>Boekhoudpost</span><span>Beschrijving</span><span>Prijs (€)</span></div>
			{#each rows as row, i (row.key)}
				<div class="row">
					<select
						aria-label="Boekhoudpost aankoop {i + 1}"
						bind:value={row.boekhoudpost}
						disabled={readonly || busy}
					>
						<option value={GEEN_BOEKHOUDPOST}>-- Kies boekhoudpost --</option>
						{#each BOEKHOUDPOSTEN as p (p.code)}
							<option value={p.code}>{p.code} — {p.label}</option>
						{/each}
						{#if row.boekhoudpost !== GEEN_BOEKHOUDPOST && !KNOWN_CODES.has(row.boekhoudpost)}
							<option value={row.boekhoudpost}>{row.boekhoudpost}</option>
						{/if}
					</select>
					<input
						type="text"
						aria-label="Beschrijving aankoop {i + 1}"
						bind:value={row.description}
						disabled={readonly || busy}
					/>
					<input
						type="number"
						step="0.01"
						min="0"
						aria-label="Prijs aankoop {i + 1}"
						bind:value={row.price_eu}
						disabled={readonly || busy}
					/>
				</div>
			{/each}
			<div class="total"><span>Totaalbedrag:</span><span>{formatEuro(totalEuro)}</span></div>
		</section>

		<section>
			<h3>Bonnen <span class="muted">({receipts.length})</span></h3>
			{#if receipts.length === 0}
				<p class="muted">Geen bonnen geüpload.</p>
			{/if}
			<div class="thumbs">
				{#each receipts as item, i (item.filename)}
					<div class="thumb">
						{#if item.state === 'ok' && item.url}
							<a href={item.url} target="_blank" rel="noopener" title="Open in nieuw tabblad">
								<img src={item.url} alt="Bon {i + 1}" />
							</a>
						{:else if item.state === 'loading'}
							<span class="muted">Laden…</span>
						{:else}
							<div class="thumb-error">
								<span>Kon bon {i + 1} niet laden</span>
								<button type="button" class="btn btn-outline small" onclick={() => retryItem(item)}>
									Opnieuw
								</button>
							</div>
						{/if}
					</div>
				{/each}
			</div>
		</section>

		<section class="finish">
			<h3>Afwerking</h3>
			<div class="finish-grid">
				<div>
					<label for="onkosten-voldaan">Onkosten voldaan op</label>
					<input id="onkosten-voldaan" type="date" bind:value={voldaan} disabled={readonly || busy} />
				</div>
				<div>
					<p class="label">Handtekening Quaestor</p>
					{#if readonly}
						{#if signatureMedia?.url}
							<img class="sig-view" src={signatureMedia.url} alt="Handtekening Quaestor" />
						{:else if signatureError}
							<p class="muted">
								Handtekening kon niet geladen worden.
								<button type="button" class="btn btn-outline small" onclick={() => loadSignature()}>Opnieuw</button>
							</p>
						{:else}
							<p class="muted">Geen handtekening beschikbaar.</p>
						{/if}
					{:else}
						<canvas
							use:signaturePad
							class="sig-canvas"
							class:disabled={busy}
							width={SIG_WIDTH}
							height={SIG_HEIGHT}
							aria-label="Handtekening Quaestor"
							onpointerdown={sigDown}
							onpointermove={sigMove}
							onpointerup={sigUp}
							onpointercancel={sigUp}
						></canvas>
						<div class="sig-actions">
							<button type="button" class="btn btn-outline small" disabled={busy} onclick={clearSignature}>
								Handtekening wissen
							</button>
							<label class="sig-file">
								Of upload een afbeelding (PNG/JPG)
								<input type="file" accept="image/*" disabled={busy} onchange={onSignatureFile} />
							</label>
						</div>
					{/if}
				</div>
			</div>
		</section>
	</div>

	<footer class="modal-foot">
		{#if !readonly || note}
			<textarea
				class="note-input"
				rows="2"
				placeholder="Opmerking of reden van afwijzing…"
				aria-label="Opmerking"
				bind:value={note}
				disabled={readonly || busy}
			></textarea>
		{/if}
		{#if !readonly}
			<button type="button" class="button button-danger" disabled={busy} onclick={afwijzen}>
				{busy && busyLabel === 'Afwijzen…' ? busyLabel : 'Afwijzen'}
			</button>
			<button type="button" class="btn btn-outline" disabled={busy} onclick={save}>
				{busy && busyLabel === 'Opslaan…' ? busyLabel : 'Opslaan'}
			</button>
			<button type="button" class="btn btn-success" disabled={busy || receiptsLoading} onclick={finalize}>
				{busy && busyLabel !== 'Opslaan…' ? busyLabel : 'Finaliseren'}
			</button>
		{/if}
		<button type="button" class="btn btn-primary" disabled={busy || receiptsLoading} onclick={downloadAgain}>
			{busy ? busyLabel : 'PDF downloaden'}
		</button>
	</footer>
</dialog>

<style>
    .onkosten-modal {
        --ing-dark: #0a1931;
        --ing-blue: #1c2b78;
        --ing-light: #e2e8f0;
        --text-main: #1e293b;
        --text-muted: #64748b;
        --danger: #ef4444;
        --success: #10b981;

        width: min(960px, 96vw);
        max-height: 92vh;
        padding: 0;
        border: 0;
        border-radius: 12px;
        box-shadow: 0 20px 50px rgba(10, 25, 49, 0.35);
        font-family: 'Inter', sans-serif;
        color: var(--text-main);
        overflow: hidden;
    }
    .onkosten-modal[open] {
        display: flex;
        flex-direction: column;
    }
    .onkosten-modal::backdrop {
        background: rgba(10, 25, 49, 0.55);
    }

    .modal-head {
        display: flex;
        justify-content: space-between;
        align-items: center;
        gap: 1rem;
        padding: 1.1rem 1.5rem;
        background: linear-gradient(135deg, var(--ing-dark) 0%, var(--ing-blue) 100%);
        color: white;
    }
    .modal-head h2 {
        margin: 0;
        font-size: 1.25rem;
    }
    .sub {
        margin: 0.1rem 0 0;
        opacity: 0.85;
        font-size: 0.9rem;
    }
    .head-right {
        display: flex;
        align-items: center;
        gap: 0.75rem;
    }

    .modal-body {
        padding: 1.25rem 1.5rem;
        overflow-y: auto;
        flex: 1;
    }
    .modal-foot {
        display: flex;
        justify-content: flex-end;
        align-items: flex-end; /* buttons stay at the bottom when the textarea grows */
        gap: 0.75rem;
        padding: 0.9rem 1.5rem;
        border-top: 1px solid var(--ing-light);
        background: #f8fafc;
    }
    .note-input {
        flex: 1;
        min-width: 0;
        min-height: 2.6rem;
        max-height: 8rem;
        resize: vertical;
    }

    section {
        margin-bottom: 1.5rem;
    }
    h3 {
        margin: 0 0 0.75rem;
        padding-bottom: 0.4rem;
        font-size: 1rem;
        color: var(--ing-blue);
        border-bottom: 2px solid var(--ing-light);
    }
    .muted {
        color: var(--text-muted);
        font-weight: 400;
        font-size: 0.88rem;
    }

    .facts {
        display: grid;
        grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
        gap: 0.75rem 1.5rem;
        margin: 0;
    }
    .facts dt {
        font-size: 0.78rem;
        font-weight: 600;
        color: var(--text-muted);
    }
    .facts dd {
        margin: 0;
        font-size: 0.95rem;
    }

    .rows-head,
    .row {
        display: grid;
        grid-template-columns: minmax(0, 2.2fr) minmax(0, 2.4fr) minmax(0, 1fr);
        gap: 0.75rem;
        align-items: center;
    }
    .rows-head {
        font-size: 0.75rem;
        font-weight: 700;
        text-transform: uppercase;
        color: var(--text-muted);
        margin-bottom: 0.35rem;
    }
    .row {
        margin-bottom: 0.6rem;
    }
    @media (max-width: 720px) {
        .rows-head {
            display: none;
        }
        .row {
            grid-template-columns: 1fr;
            padding: 0.6rem;
            border: 1px solid var(--ing-light);
            border-radius: 6px;
        }
    }
    .total {
        display: flex;
        justify-content: flex-end;
        gap: 1.5rem;
        margin-top: 0.75rem;
        padding-top: 0.75rem;
        border-top: 2px solid var(--ing-light);
        font-size: 1.1rem;
        font-weight: 700;
    }

    input[type='text'],
    input[type='number'],
    input[type='date'],
    select,
    textarea {
        box-sizing: border-box;
        width: 100%;
        padding: 0.55rem 0.75rem;
        border: 1px solid #cbd5e1;
        border-radius: 6px;
        font: inherit;
        font-size: 0.92rem;
        background: white;
    }
    input:focus,
    select:focus,
    textarea:focus {
        outline: none;
        border-color: var(--ing-blue);
        box-shadow: 0 0 0 3px rgba(28, 43, 120, 0.15);
    }
    input:disabled,
    select:disabled,
    textarea:disabled {
        background: #f1f5f9;
        color: var(--text-muted);
    }
    label,
    .label {
        margin-top: 0;
        display: block;
        margin-bottom: 0.35rem;
        font-size: 0.85rem;
        font-weight: 600;
    }

    .thumbs {
        display: grid;
        grid-template-columns: repeat(auto-fill, minmax(140px, 1fr));
        gap: 0.9rem;
    }
    .thumb {
        display: flex;
        align-items: center;
        justify-content: center;
        aspect-ratio: 3 / 4;
        border: 1px solid var(--ing-light);
        border-radius: 6px;
        background: white;
        overflow: hidden;
    }
    .thumb a {
        display: contents;
    }
    .thumb img {
        max-width: 100%;
        max-height: 100%;
        object-fit: contain;
    }
    .thumb-error {
        display: flex;
        flex-direction: column;
        align-items: center;
        gap: 0.5rem;
        padding: 0.5rem;
        text-align: center;
        font-size: 0.8rem;
        color: #991b1b;
    }

    .finish-grid {
        display: grid;
        grid-template-columns: minmax(180px, 280px) 1fr;
        gap: 1.5rem;
    }
    @media (max-width: 720px) {
        .finish-grid {
            grid-template-columns: 1fr;
        }
    }
    .sig-canvas {
        display: block;
        width: 100%;
        max-width: 340px;
        aspect-ratio: 340 / 110;
        border: 1px solid #cbd5e1;
        border-radius: 6px;
        background: #fff;
        cursor: crosshair;
        touch-action: none;
    }
    .sig-canvas.disabled {
        opacity: 0.6;
        cursor: not-allowed;
    }
    .sig-actions {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 0.75rem;
        margin-top: 0.4rem;
    }
    .sig-file {
        margin: 0;
        font-size: 0.78rem;
        font-weight: 400;
        color: var(--text-muted);
    }
    .sig-file input {
        display: block;
        margin-top: 0.2rem;
        font-size: 0.78rem;
    }
    .sig-view {
        max-width: 340px;
        width: 100%;
        border: 1px solid var(--ing-light);
        border-radius: 6px;
        background: white;
    }

    .banner {
        padding: 0.75rem 1rem;
        margin-bottom: 1rem;
        border: 1px solid;
        border-radius: 8px;
        font-size: 0.9rem;
    }
    .banner.error {
        background: #fef2f2;
        border-color: #fecaca;
        color: #991b1b;
    }
    .banner.success {
        background: #ecfdf5;
        border-color: #a7f3d0;
        color: #065f46;
    }

    .badge {
        padding: 0.2rem 0.65rem;
        border-radius: 99px;
        font-size: 0.75rem;
        font-weight: 600;
        background: #fef3c7;
        color: #92400e;
    }
    .badge.done {
        background: #d1fae5;
        color: #065f46;
    }

    .btn {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 0.4rem;
        padding: 0.6rem 1.15rem;
        border: none;
        border-radius: 6px;
        font: inherit;
        font-size: 0.9rem;
        font-weight: 600;
        cursor: pointer;
        transition: background 0.15s;
    }
    .btn.small {
        padding: 0.3rem 0.65rem;
        font-size: 0.78rem;
    }
    .btn:disabled {
        opacity: 0.5;
        cursor: not-allowed;
    }
    .btn-primary {
        background: var(--ing-blue);
        color: white;
    }
    .btn-primary:hover:not(:disabled) {
        background: var(--ing-dark);
    }
    .btn-success {
        background: var(--success);
        color: white;
    }
    .btn-success:hover:not(:disabled) {
        background: #059669;
    }
    .btn-outline {
        background: white;
        border: 1px solid var(--ing-blue);
        color: var(--ing-blue);
    }
    .btn-outline:hover:not(:disabled) {
        background: #f1f5f9;
    }
    .modal-head .btn-outline {
        background: rgba(255, 255, 255, 0.14);
        border-color: rgba(255, 255, 255, 0.4);
        color: white;
    }
</style>