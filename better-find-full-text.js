// Better Find Full Text — two complementary features:
//
// ── Fetch (right-click / Tools menu) ─────────────────────────────────────────
//
//   For selected items, in order:
//   1. Zotero built-in  — addAvailableFile(), same as "Find Available PDF".
//   2. Patent fallback  — USPTO direct PDF (US), then Google Patents snapshot.
//   3. Journal fallback — Fetch the page, parse citation_pdf_url, check for
//                         paywall markers. If paywalled: open in Chrome, show
//                         a prompt asking the user to use the Connector button
//                         (the duplicate will be auto-merged — see below).
//   4. Generic fallback — Probe URL/DOI, import PDF if served directly,
//                         otherwise snapshot.
//
// ── Auto-merge duplicates ─────────────────────────────────────────────────────
//
//   Applies only to items this plugin queued for the browser in the last two
//   hours. When the Zotero Connector then saves a copy (matched by DOI), the
//   plugin waits up to 30 s for attachments, moves attachments, notes, tags and
//   collections to the existing item, and moves the copy to the Zotero trash.

var BetterFindFullText = {

	PREFS_PREFIX: "extensions.better-find-full-text.",

	PATENT_TYPES:  new Set(["patent"]),

	// For these types, if the built-in finder fails we assume a paywall and
	// prompt the user immediately rather than trying a blind snapshot.
	JOURNAL_TYPES: new Set(["journalArticle", "preprint", "conferencePaper"]),

	// ── Lifecycle ─────────────────────────────────────────────────────────────

	id: null,
	version: null,
	rootURI: null,
	_windows: new Map(),

	// Auto-merge state
	_pendingMerges: new Map(),   // duplicateItemId → { canonicalId, timer }
	_recentlyAdded: new Map(),   // itemId → timestamp (items added in last 2 min)
	_notifierID: null,
	_awaitingBrowser: new Map(), // itemId queued for the browser → timestamp
	AWAIT_MS: 2 * 60 * 60 * 1000,

	// Batch state — used to let the user cancel a running batch via the
	// context menu. A batch runs inside _onMenuCommand's for-loop and checks
	// _cancelRequested between items.
	_running: false,
	_cancelRequested: false,

	init({ id, version, rootURI }) {
		this.id = id;
		this.version = version;
		this.rootURI = rootURI;
		this._registerNotifier();
		this._registerEndpoint();
	},

	destroy() {
		this._unregisterNotifier();
		this._unregisterEndpoint();
		for (const { timer } of this._pendingMerges.values()) {
			clearTimeout(timer);
		}
		this._pendingMerges.clear();
		this._recentlyAdded.clear();
		this._awaitingBrowser.clear();
	},

	addToAllWindows() {
		for (const win of Zotero.getMainWindows()) {
			if (!win.closed) this.addToWindow(win);
		}
	},

	removeFromAllWindows() {
		for (const win of Zotero.getMainWindows()) {
			this.removeFromWindow(win);
		}
	},

	addToWindow(window) {
		if (this._windows.has(window)) return;
		const data = { addedElementIDs: [], listeners: [] };
		this._windows.set(window, data);
		this._addContextMenuItem(window, data);
	},

	removeFromWindow(window) {
		const data = this._windows.get(window);
		if (!data) return;
		const doc = window.document;
		for (const { el, type, fn } of data.listeners) {
			el.removeEventListener(type, fn);
		}
		for (const id of data.addedElementIDs) {
			doc.getElementById(id)?.remove();
		}
		this._windows.delete(window);
	},

	// ── Context menu ──────────────────────────────────────────────────────────

	_addContextMenuItem(window, data) {
		const doc = window.document;
		const menu = doc.getElementById("zotero-itemmenu");
		if (!menu) return;
		const self = this;

		const sep = doc.createXULElement("menuseparator");
		sep.id = "bfft-sep";
		menu.appendChild(sep);
		data.addedElementIDs.push("bfft-sep");

		// Normal entry.
		const item = doc.createXULElement("menuitem");
		item.id = "bfft-menuitem";
		item.setAttribute("label", "Better Find Full Text");
		const handler = () => self._onMenuCommand(window, { force: false });
		item.addEventListener("command", handler);
		data.listeners.push({ el: item, type: "command", fn: handler });
		menu.appendChild(item);
		data.addedElementIDs.push("bfft-menuitem");

		// Force-retry entry: deletes obviously-bad snapshots first, then re-runs.
		// "Obviously-bad" means HTML attachments the plugin itself created from
		// paywall-redirect URLs (LWW /abstract/, PubMed, etc.). Real PDFs and any
		// non-matching attachments are left alone.
		const forceItem = doc.createXULElement("menuitem");
		forceItem.id = "bfft-menuitem-force";
		forceItem.setAttribute("label", "Better Find Full Text (force retry)");
		const forceHandler = () => self._onMenuCommand(window, { force: true });
		forceItem.addEventListener("command", forceHandler);
		data.listeners.push({ el: forceItem, type: "command", fn: forceHandler });
		menu.appendChild(forceItem);
		data.addedElementIDs.push("bfft-menuitem-force");

		// Cancel entry: flips the cancel flag, which the batch loop checks
		// between items. No-op when no batch is running.
		const cancelItem = doc.createXULElement("menuitem");
		cancelItem.id = "bfft-menuitem-cancel";
		cancelItem.setAttribute("label", "Cancel Better Find Full Text");
		const cancelHandler = () => self._requestCancel();
		cancelItem.addEventListener("command", cancelHandler);
		data.listeners.push({ el: cancelItem, type: "command", fn: cancelHandler });
		menu.appendChild(cancelItem);
		data.addedElementIDs.push("bfft-menuitem-cancel");
	},

	_requestCancel() {
		if (!this._running) {
			log("Cancel requested but no batch is running");
			return;
		}
		log("Cancel requested by user");
		this._cancelRequested = true;
	},

	// Clip long item titles so the ProgressWindow doesn't stretch wide enough
	// to fall off-screen. Zotero positions the window in a fixed corner but
	// its width is driven by the content — a 200-char title makes it unusable.
	_trimTitle(s, max = 70) {
		if (!s) return "";
		return s.length <= max ? s : s.slice(0, max - 1) + "…";
	},

	// NCBI's PMC ID Converter. The old host
	// (www.ncbi.nlm.nih.gov/pmc/utils/idconv/v1.0/) now answers 301 to this one,
	// so requests still land, but only for as long as NCBI keeps the redirect.
	NCBI_IDCONV_URL: "https://pmc.ncbi.nlm.nih.gov/tools/idconv/api/v1/articles/",

	// Build an ID Converter request.
	//
	// NCBI asks callers to identify themselves with `tool` and `email` so they can
	// warn a heavy user before throttling them. That is the whole purpose of the
	// address, which is why this sends none unless the user supplied one: an
	// invented @example.com address cannot receive the warning, so it satisfies
	// the form of the request while defeating its point. Omitting it is honest and
	// costs nothing functionally — the service answers normally and merely notes
	// `query param \`email\` is missing.` in response.request.warnings.
	//
	// There is deliberately no api_key. The ID Converter does not accept one: a
	// key passed here is dropped so completely that it is absent from the request
	// the service echoes back (verified against the live API, and the endpoint's
	// documented parameter list has no api_key). Only E-utilities honours keys,
	// and this plugin calls no E-utilities endpoint.
	_idConverterUrl(pmid) {
		const params = [
			`ids=${encodeURIComponent(pmid)}`,
			"format=json",
			"tool=better-find-full-text",
		];
		const email = this._getStringPref("ncbiEmail");
		if (email) params.push(`email=${encodeURIComponent(email)}`);
		return `${this.NCBI_IDCONV_URL}?${params.join("&")}`;
	},

	// Read an integer plugin pref (full branch name = PREFS_PREFIX + key),
	// returning the default when unset or unparseable.
	_getIntPref(key, dflt) {
		try {
			const v = Zotero.Prefs.get(this.PREFS_PREFIX + key, true);
			const n = parseInt(v, 10);
			return Number.isFinite(n) ? n : dflt;
		} catch (e) {
			return dflt;
		}
	},

	// Read a string plugin pref (full branch name = PREFS_PREFIX + key),
	// returning the default when unset, blank, or non-string.
	_getStringPref(key, dflt = "") {
		try {
			const v = Zotero.Prefs.get(this.PREFS_PREFIX + key, true);
			return typeof v === "string" && v.trim() ? v.trim() : dflt;
		} catch (e) {
			return dflt;
		}
	},

	// Race a promise against a timeout. Used to put a hard ceiling on each
	// item's processing so one hung operation can't wedge the whole batch.
	// The underlying promise keeps running after a timeout (we can't cancel a
	// hidden-browser snapshot mid-flight), but it no longer blocks the loop —
	// and any attachment it eventually produces is harmless.
	_withTimeout(promise, ms) {
		let timer;
		const timeout = new Promise((_, reject) => {
			timer = setTimeout(
				() => reject(new Error(`timed out after ${Math.round(ms / 1000)}s`)),
				ms
			);
		});
		return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
	},

	// Tidy up Zotero's progress popup. Two problems, both because the popup's
	// DOM window isn't reachable through the public API (it's a private closure
	// var), so we locate it via the window mediator:
	//
	//   1. alwaysontop — show() hardcodes "alwaysontop=yes" with no opt-out, so
	//      the popup floats above every other window (browser, other apps). We
	//      lower its z-level from raised back to normal.
	//   2. off-screen — Zotero computes the popup's position from its height
	//      before content lays out, so a tall window (e.g. the final summary
	//      with the paywall description) runs off the bottom of the screen. We
	//      pull it back on-screen, pinned to the bottom-right with a margin, but
	//      only when an edge is actually clipped (so a user who drags it
	//      elsewhere on-screen isn't yanked back).
	//
	// Best-effort: any failure leaves the default behaviour intact rather than
	// breaking the progress UI.
	_fixProgressWindow() {
		try {
			const Ci = Components.interfaces;
			const en = Services.wm.getEnumerator(null);
			while (en.hasMoreElements()) {
				const win = en.getNext();
				let uri = "";
				try { uri = win.location?.href || win.document?.documentURI || ""; } catch (e) {}
				if (!/progressWindow\.xhtml/i.test(uri)) continue;

				// 1. Drop always-on-top.
				try {
					const appWin = win.docShell.treeOwner
						.QueryInterface(Ci.nsIInterfaceRequestor)
						.getInterface(Ci.nsIAppWindow);
					if (appWin.zLevel > appWin.normalZ) appWin.zLevel = appWin.normalZ;
				} catch (e) { /* non-fatal */ }

				// 2. Pull back on-screen if clipped.
				try {
					const sc = win.screen, margin = 20;
					const w = win.outerWidth, h = win.outerHeight;
					if (!w || !h) continue;
					const availR = sc.availLeft + sc.availWidth;
					const availB = sc.availTop + sc.availHeight;
					const clipped =
						win.screenX < sc.availLeft || win.screenY < sc.availTop ||
						win.screenX + w > availR || win.screenY + h > availB;
					if (clipped) {
						win.moveTo(
							Math.max(sc.availLeft, availR - w - margin),
							Math.max(sc.availTop, availB - h - margin)
						);
					}
				} catch (e) { /* non-fatal */ }
			}
		} catch (e) {
			log(`Could not adjust progress window: ${e}`);
		}
	},

	// ── Command handler ───────────────────────────────────────────────────────

	// ── HTTP endpoint ─────────────────────────────────────────────────────────

	ENDPOINT_PATH: "/better-find-full-text/run",

	/**
	 * Register `POST /better-find-full-text/run` on Zotero's own HTTP server
	 * (127.0.0.1:23119 — localhost-only, the same server the Connector uses).
	 *
	 * 🛑 Zotero 10 hardened this server. A request whose User-Agent starts with
	 * `Mozilla/`, or that carries ANY Origin header, is dropped with no response at
	 * all unless it also sends a `Zotero-Allowed-Request` header. That check used to
	 * apply only to CORS-simple content types, so this JSON POST was previously
	 * exempt and is not any more. curl and other script callers are unaffected;
	 * anything browser-shaped must send the header:
	 *
	 *   curl -H 'Zotero-Allowed-Request: 1' -H 'Content-Type: application/json' \
	 *        -d '{"collection":"Inbox"}' http://127.0.0.1:23119/better-find-full-text/run
	 *
	 * A silent drop is indistinguishable from Zotero not running, so check this
	 * before debugging anything else. The endpoint deliberately does NOT set
	 * `allowRequestsFromUnsafeWebContent = true`, which would opt out of the check
	 * and let any page you visit drive fetching into your library.
	 *
	 * Why an endpoint and not a CLI: the fetch pipeline needs a live Zotero with
	 * the library open, the hidden browser for snapshots, and the Connector
	 * auto-merge notifier. All of that exists only inside the running app, so
	 * the entry point has to be in-process. Zotero.Server is how a plugin gets
	 * one without shipping a second IPC mechanism.
	 *
	 * Body (JSON), any one of:
	 *   { "keys": ["ABCD1234", ...] }        explicit item keys
	 *   { "collection": "name or key" }      every top-level item in it
	 *   { "libraryID": 1 }                   optional, defaults to My Library
	 * Options:
	 *   { "force": false }                   as the force-retry menu entry
	 *   { "limit": 0 }                       cap the batch (0 = no cap)
	 *   { "openPaywalled": true }            false = do not launch browser tabs;
	 *                                        the URLs come back in the response
	 *   { "dryRun": false }                  true = resolve and report, fetch nothing
	 */
	_registerEndpoint() {
		try {
			if (!Zotero.Server || !Zotero.Server.Endpoints) {
				log("Zotero.Server unavailable — no HTTP entry point registered");
				return;
			}
			const self = this;
			const Endpoint = function () {};
			Endpoint.prototype = {
				supportedMethods: ["POST"],
				supportedDataTypes: ["application/json"],
				init: async function (options) {
					try {
						return await self._handleRequest(options && options.data || {});
					} catch (e) {
						log(`Endpoint error: ${e}`);
						return [500, "application/json",
							JSON.stringify({ ok: false, error: String(e) })];
					}
				},
			};
			Zotero.Server.Endpoints[this.ENDPOINT_PATH] = Endpoint;
			log(`Registered ${this.ENDPOINT_PATH}`);
		} catch (e) {
			log(`Could not register endpoint: ${e}`);
		}
	},

	_unregisterEndpoint() {
		try {
			if (Zotero.Server && Zotero.Server.Endpoints) {
				delete Zotero.Server.Endpoints[this.ENDPOINT_PATH];
			}
		} catch (e) {
			log(`Could not unregister endpoint: ${e}`);
		}
	},

	async _handleRequest(body) {
		const libraryID = body.libraryID || Zotero.Libraries.userLibraryID;
		let items = [];

		if (Array.isArray(body.keys) && body.keys.length) {
			for (const key of body.keys) {
				const it = Zotero.Items.getByLibraryAndKey(libraryID, key);
				if (it) items.push(it);
			}
		} else if (body.collection) {
			// Accept a collection KEY or its NAME — a caller reading the local
			// SQLite has the numeric id, a caller using the Web API has the
			// 8-char key, and a human has neither. Name lookup is exact and
			// case-insensitive; ambiguity is an error rather than a guess.
			let coll = Zotero.Collections.getByLibraryAndKey(libraryID, body.collection);
			if (!coll) {
				const want = String(body.collection).toLowerCase();
				const hits = Zotero.Collections.getByLibrary(libraryID, true)
					.filter(c => c.name.toLowerCase() === want);
				if (hits.length > 1) {
					return [400, "application/json", JSON.stringify({
						ok: false,
						error: `collection name "${body.collection}" is ambiguous`,
						keys: hits.map(c => c.key),
					})];
				}
				coll = hits[0];
			}
			if (!coll) {
				return [404, "application/json", JSON.stringify({
					ok: false, error: `no such collection: ${body.collection}` })];
			}
			items = coll.getChildItems();
		} else {
			return [400, "application/json", JSON.stringify({
				ok: false, error: "supply `keys` (array) or `collection`" })];
		}

		items = items.filter(it => it && !it.isAttachment() && !it.isNote());
		const limit = parseInt(body.limit, 10) || 0;
		const capped = limit > 0 && items.length > limit;
		if (capped) items = items.slice(0, limit);

		if (body.dryRun) {
			// 🛑 Say what was DROPPED. A silent cap reads as "covered everything".
			return [200, "application/json", JSON.stringify({
				ok: true, dryRun: true, resolved: items.length, capped,
				items: items.map(it => ({ key: it.key, title: it.getDisplayTitle() })),
			})];
		}

		const res = await this.runForItems(items, {
			force: !!body.force,
			openPaywalled: body.openPaywalled !== false,
		});
		if (capped) res.capped = true;
		return [200, "application/json", JSON.stringify(res)];
	},

	async _onMenuCommand(window, { force = false } = {}) {
		const items = window.ZoteroPane.getSelectedItems()
			.filter(it => !it.isAttachment() && !it.isNote());
		return this.runForItems(items, { force });
	},

	// ── Programmatic entry point ──────────────────────────────────────────────

	/**
	 * Run the same batch the context menu runs, over an explicit item list.
	 *
	 * Extracted from `_onMenuCommand` rather than duplicated: `window` was only
	 * ever used to read the selection, so everything below that line is already
	 * selection-agnostic. A second copy of this loop would drift from the menu
	 * path, and the batch invariants below are the ones that must not regress.
	 *
	 * `openPaywalled: false` runs the fetch but does NOT call `Zotero.launchURL`
	 * on the paywalled ones — for callers driving a large batch that do not want
	 * fifty browser tabs at once. The URLs come back in the return value so the
	 * caller can open them in its own time.
	 *
	 * Returns a tally object (also the HTTP endpoint's response body).
	 */
	async runForItems(items, { force = false, openPaywalled = true } = {}) {
		items = (items || []).filter(it => it && !it.isAttachment() && !it.isNote());

		if (!items.length) return { ok: true, processed: 0, note: "no items" };

		if (this._running) {
			log("A batch is already running — ignoring second invocation");
			return { ok: false, error: "a batch is already running" };
		}
		this._running = true;
		this._cancelRequested = false;

		// closeOnClick: false — with it on, any stray click anywhere on the
		// window calls close() and the whole thing vanishes mid-batch, which is
		// jarring. Off, the window is stable: it persists during the run and
		// auto-dismisses via the close timer at the end (Zotero pauses that
		// timer while the mouse is over it, so the summary stays readable). To
		// dismiss it mid-run, use the "Cancel Better Find Full Text" menu item.
		//
		// Note: deliberately NOT passing { window } — doing so makes Zotero's
		// tile() anchor the popup to the main window's bottom-right corner, which
		// pushes it off the screen edge. The default screen-relative positioning
		// keeps it fully visible.
		const pw = new Zotero.ProgressWindow({ closeOnClick: false });
		const headlineBase = `Better Find Full Text${force ? " (force)" : ""}`;
		pw.show();
		// show() opens the popup asynchronously (content deferred until load)
		// with alwaysontop hardcoded and its position computed before layout.
		// Fix z-level and on-screen position once it has been realized.
		setTimeout(() => this._fixProgressWindow(), 150);
		setTimeout(() => this._fixProgressWindow(), 500);

		let nPdf = 0, nSnapshot = 0, nPaywall = 0, nSkipped = 0, nFailed = 0, nClobbered = 0;
		let cancelled = false, processed = 0;
		const paywalled = []; // { item, url } — collected for one combined prompt

		// Hard per-item ceiling. importFromURL snapshots run in the hidden
		// browser with no timeout of their own; before this guard a single hung
		// page would stall the for-loop forever, leaving _running stuck true so
		// that no later batch could ever start (the "does nothing after ~10
		// items" failure). On timeout we count the item as failed and move on.
		//
		// This is a blanket ceiling, not a smart cancel: importFromURL exposes
		// no progress callback, so we can't distinguish a slow-but-live download
		// from a truly hung one. Tunable (in seconds) via the hidden pref
		// <prefix>itemTimeoutSec for users who hit large files over slow proxies.
		const PER_ITEM_TIMEOUT_MS = Math.max(10, this._getIntPref("itemTimeoutSec", 60)) * 1000;

		// Single status line, updated in place. Using one reusable line (rather
		// than one per item) keeps the window a fixed height regardless of batch
		// size — a 500-item batch looks the same as a 5-item one. The headline
		// carries the cumulative tally so the user still sees results accrue.
		let statusLine = null;
		try { statusLine = new pw.ItemProgress("", "Starting…"); } catch (e) {}

		const renderHeadline = () => {
			const parts = [`${nPdf} PDF`, `${nSnapshot} snapshot`, `${nPaywall} paywalled`];
			if (nSkipped) parts.push(`${nSkipped} skipped`);
			if (nFailed)  parts.push(`${nFailed} failed`);
			pw.changeHeadline(
				`${headlineBase} [${processed}/${items.length}] — ${parts.join(", ")}`
			);
			// Height can change as the status line / summary grows; keep it
			// on-screen. No-op until the window has loaded.
			this._fixProgressWindow();
		};
		renderHeadline();

		try {
		for (let i = 0; i < items.length; i++) {
			if (this._cancelRequested) {
				cancelled = true;
				break;
			}
			const item = items[i];
			const title = this._trimTitle(item.getDisplayTitle());

			if (statusLine) {
				try { statusLine.setIcon?.(item.getImageSrc?.() || ""); } catch (e) {}
				statusLine.setText(`[${i + 1}/${items.length}] ${title} — working…`);
			}

			let outcome;
			try {
				// Run clobber + fetch as one unit under the timeout watchdog.
				const work = (async () => {
					if (force) nClobbered += await this._clobberBadSnapshots(item);
					return await this._fetchItem(item, paywalled, { force });
				})();
				const result = await this._withTimeout(work, PER_ITEM_TIMEOUT_MS);

				if      (result === "pdf")      { nPdf++;      outcome = "full text (PDF) added"; }
				else if (result === "snapshot") { nSnapshot++; outcome = "snapshot saved"; }
				else if (result === "paywall")  { nPaywall++;  outcome = "paywalled, opening in browser"; }
				else                            { nSkipped++;  outcome = "no full text found / skipped"; }
				log(`${result}: "${item.getDisplayTitle()}"`);
			} catch (e) {
				nFailed++;
				outcome = `failed: ${e}`;
				log(`Failed for "${item.getDisplayTitle()}": ${e}`);
			}

			processed++;
			if (statusLine) statusLine.setText(`[${i + 1}/${items.length}] ${title} — ${outcome}`);
			renderHeadline();
		}
		} finally {
			this._running = false;
			this._cancelRequested = false;
		}

		// Open all paywalled URLs in the browser and show a persistent (non-modal,
		// non-blocking) progress window. It stays until the user dismisses it so
		// Zotero never steals focus away from the browser.
		// Only these items may receive a merged Connector copy (see _findCanonicalByDOI).
		for (const { item } of paywalled) this._awaitingBrowser.set(item.id, Date.now());

		if (paywalled.length && openPaywalled) {
			for (const { url } of paywalled) Zotero.launchURL(url);
		}

		const parts = [];
		if (nPdf)              parts.push(`${nPdf} PDF${nPdf > 1 ? "s" : ""}`);
		if (nSnapshot)         parts.push(`${nSnapshot} snapshot${nSnapshot > 1 ? "s" : ""}`);
		if (paywalled.length)  parts.push(`${paywalled.length} opened in browser`);
		if (nClobbered)        parts.push(`${nClobbered} bad snapshot${nClobbered > 1 ? "s" : ""} removed`);
		if (nSkipped)          parts.push(`${nSkipped} skipped`);
		if (nFailed)           parts.push(`${nFailed} failed`);

		const headline = cancelled
			? `Cancelled at ${processed}/${items.length}: ${parts.join(", ") || "nothing done"}`
			: `Done: ${parts.join(", ") || "nothing to do"}`;
		pw.changeHeadline(headline);

		if (paywalled.length) {
			const n = paywalled.length;
			pw.addDescription(
				`${n} paywalled item${n > 1 ? "s" : ""} opened in browser.\n` +
				`If needed, complete your institutional or publisher login,\n` +
				`then click the Zotero Connector to save the PDF. Duplicates\n` +
				`will be merged into your existing items.`
			);
		}
		// The description grows the window; re-fix position so the summary isn't
		// clipped at the bottom of the screen.
		this._fixProgressWindow();
		setTimeout(() => this._fixProgressWindow(), 150);
		pw.startCloseTimer(paywalled.length ? 12000 : 4000);

		return {
			ok: true, cancelled, processed, total: items.length,
			pdf: nPdf, snapshot: nSnapshot, paywall: nPaywall,
			skipped: nSkipped, failed: nFailed, clobbered: nClobbered,
			openedInBrowser: openPaywalled ? paywalled.length : 0,
			paywalledUrls: paywalled.map(({ item, url }) => ({
				key: item.key, title: item.getDisplayTitle(), url,
			})),
		};
	},

	// ── Per-item logic ────────────────────────────────────────────────────────

	// Returns "pdf" | "snapshot" | "skipped" | "paywall"
	// paywalled: array to push { item, url } onto for combined prompt
	// force: bypass the "already has PDF" skip — useful when the existing PDF
	//   is something other than the main article (supplementary materials, a
	//   different chapter, etc.) and the user wants to pull in the full text
	//   alongside it.
	async _fetchItem(item, paywalled, { force = false } = {}) {
		const typeName  = Zotero.ItemTypes.getName(item.itemTypeID);
		const isPatent  = this.PATENT_TYPES.has(typeName);
		const isJournal = this.JOURNAL_TYPES.has(typeName);
		const doiField = item.getField("DOI");
		const url = item.getField("url");

		// Many records carry PMID / PMCID / DOI in the Extra field (Zotero's
		// convention for IDs without a dedicated field) rather than in
		// item.DOI. Pull them out — we use the PMC IDs as a separate fetch
		// hook below, and the extra-DOI as a backfill when item.DOI is empty.
		const extraIds = this._extractExtraIds(item, url);
		const doi = doiField || extraIds.doi || "";

		log(`Processing "${item.getDisplayTitle()}" (${typeName}, doi=${doi||"none"}, url=${url||"none"}, pmid=${extraIds.pmid||"none"}, pmcid=${extraIds.pmcid||"none"}${force ? ", force" : ""})`);

		// Skip if a real PDF is already on disk, unless force is set. With
		// force we try anyway — if that ends up duplicating an existing PDF,
		// the user opted into that by choosing "force retry".
		if (!force && await this._hasPDF(item)) {
			log(`Already has PDF — skipping`);
			return "skipped";
		}

		// 2. Try Zotero's built-in finder (DOI → Unpaywall → URL → custom resolvers).
		const builtIn = await this._tryBuiltIn(item);
		if (builtIn) return "pdf";

		// 3. Patent-specific fallback.
		if (isPatent) return await this._fetchPatent(item, paywalled);

		// 4. PubMed / PMC hooks. Useful in two cases:
		//   - The item lacks DOI and URL but Extra has PMID/PMCID.
		//   - The item has a paywalled DOI, but a free PMC version exists
		//     that Unpaywall happens to have missed.
		//
		// _fetchByPubMedIds mutates extraIds to backfill any DOI it learns
		// from NCBI (e.g., the arXiv / bioRxiv / medRxiv DOI for a preprint
		// indexed only by PMID). We re-read extraIds.doi below so that
		// DOI can drive the normal journal-article fetch flow — which is
		// how arXiv / bioRxiv get picked up: doi.org → preprint page →
		// citation_pdf_url.
		if (extraIds.pmid || extraIds.pmcid) {
			const result = await this._fetchByPubMedIds(item, extraIds);
			if (result === "pdf") return "pdf";
		}

		// Need at least a URL or DOI to go further.
		const effectiveDoi = doi || extraIds.doi || "";
		const rawUrl = url || (effectiveDoi ? `https://doi.org/${effectiveDoi}` : null);
		if (!rawUrl) {
			log(`No URL or DOI — skipping`);
			return "skipped";
		}

		// 4a. Journal articles: fetch the page body and inspect it properly.
		if (isJournal) return await this._fetchJournalArticle(item, paywalled, rawUrl);

		// 4b. Everything else: probe, then try snapshot. Queue for browser if blocked.
		const { resolvedUrl, isPdf, isPaywall } = await this._probeUrl(rawUrl);
		log(`Probe ${rawUrl} → resolved=${resolvedUrl} isPdf=${isPdf} isPaywall=${isPaywall}`);

		if (isPdf) {
			await this._importFile(resolvedUrl, item, "application/pdf");
			return "pdf";
		}

		if (isPaywall) {
			paywalled.push({ item, url: this._browserUrl(item) || resolvedUrl });
			return "paywall";
		}

		try {
			await this._importFile(resolvedUrl, item, "text/html");
			return await this._verifyOrReroute(item, resolvedUrl, paywalled);
		} catch (e) {
			log(`Snapshot import failed (${e}) — queuing for browser`);
			paywalled.push({ item, url: this._browserUrl(item) || resolvedUrl });
			return "paywall";
		}
	},

	// Remove the most recently added attachment (used to clean up a bad import).
	async _removeLastAttachment(item) {
		const ids = item.getAttachments();
		if (!ids.length) return;
		const last = Zotero.Items.get(ids[ids.length - 1]);
		if (last) await last.eraseTx();
	},

	// ── Journal article fetching ─────────────────────────────────────────────
	//
	// Does a real GET to the article page and inspects the HTML body:
	//   1. If the server returns a PDF directly, import it.
	//   2. If the HTML contains a <meta name="citation_pdf_url"> tag, try that
	//      URL — it works automatically when you have institutional proxy access.
	//   3. Check the HTML body for known publisher paywall markers. If found,
	//      open the page in the browser and prompt the user.
	//   4. If none of the above, save the page as a snapshot.

	async _fetchJournalArticle(item, paywalled, rawUrl) {
		let html = "", resolvedUrl = rawUrl;

		try {
			const xhr = await Zotero.HTTP.request("GET", rawUrl, {
				timeout: 20000,
				headers: { Accept: "application/pdf, text/html, */*" },
			});
			resolvedUrl = xhr.responseURL || rawUrl;
			const ct = (xhr.getResponseHeader?.("Content-Type") || "").toLowerCase();

			if (ct.includes("pdf")) {
				log(`Direct PDF response for "${item.getDisplayTitle()}"`);
				await this._importFile(resolvedUrl, item, "application/pdf");
				return "pdf";
			}

			html = xhr.responseText || "";
		} catch (e) {
			log(`GET failed for "${item.getDisplayTitle()}": ${e} — queuing for browser`);
			paywalled.push({ item, url: this._browserUrl(item) || rawUrl });
			return "paywall";
		}

		// URL path tells us a lot. Publishers often redirect paywalled users from
		// the full-text URL to an abstract-only or preview URL. Catching this is
		// more reliable than any HTML body inspection.
		//   LWW (journals.lww.com):    /fulltext/... → /abstract/...
		//   Oxford Academic:           /article/... → /article-abstract/...
		//   NEJM, AMA, and many others follow the same pattern.
		// PubMed is a related case: its URLs are abstract-only by design.
		if (this._isAbstractOnlyUrl(resolvedUrl)) {
			log(`Resolved URL looks abstract-only (${resolvedUrl}) — queuing for browser`);
			paywalled.push({ item, url: this._browserUrl(item) || resolvedUrl });
			return "paywall";
		}

		// citation_pdf_url is the most reliable signal: publishers embed it whenever
		// a PDF exists. HEAD it first — if the server serves PDF we can access it;
		// if it redirects to HTML (login/access page) we know we're paywalled without
		// needing HTML body pattern matching at all.
		const citationPdfUrl = this._extractMetaUrl(html, "citation_pdf_url");
		if (citationPdfUrl) {
			log(`Found citation_pdf_url: ${citationPdfUrl} — checking accessibility`);
			const pdfContentType = await this._headContentType(citationPdfUrl);
			log(`citation_pdf_url HEAD → Content-Type: ${pdfContentType || "(none)"}`);

			if (pdfContentType.includes("pdf")) {
				// Server will serve a real PDF — import it.
				try {
					await this._importFile(citationPdfUrl, item, "application/pdf");
					log(`citation_pdf_url import succeeded`);
					return "pdf";
				} catch (e) {
					log(`citation_pdf_url import failed despite PDF content-type: ${e}`);
					// Fall through to paywall prompt — something is blocking us.
				}
			}

			// citation_pdf_url exists but isn't serving a PDF — this is a paywall.
			// Don't bother with HTML body pattern matching; queue for browser.
			log(`citation_pdf_url not serving PDF — article is paywalled, queuing for browser`);
			paywalled.push({ item, url: this._browserUrl(item) || resolvedUrl });
			return "paywall";
		}

		// No citation_pdf_url at all. Check body for paywall markers.
		const citationHtmlUrl = this._extractMetaUrl(html, "citation_fulltext_html_url");

		// Cheap pre-snapshot check: if our HTTP.request itself got a bot
		// challenge, there's no point trying to snapshot — the hidden browser
		// will get one too (and probably a worse one, since it's a full render).
		if (this._isBotChallenge(html)) {
			log(`Bot challenge detected in initial HTML — queuing for browser`);
			paywalled.push({ item, url: this._browserUrl(item) || resolvedUrl });
			return "paywall";
		}

		if (this._isPaywalledHtml(html)) {
			log(`Paywall markers found in HTML for "${item.getDisplayTitle()}" — queuing for browser`);
			paywalled.push({ item, url: this._browserUrl(item) || resolvedUrl });
			return "paywall";
		}

		// Before snapshotting, make sure the page actually has content to save.
		// Many modern publisher pages (LWW/journals.lww.com, etc.) and SPAs like
		// PubMed hydrate their content via JavaScript. Zotero.HTTP.request returns
		// raw HTML with no JS execution, so a snapshot of that would be an empty
		// shell — cookie banner, nav chrome, and not much else. Treat those as
		// unrenderable and route to the browser where the Connector can do the job.
		if (!this._hasSubstantialContent(html, citationHtmlUrl)) {
			log(`HTML appears to be a JS-rendered shell — queuing for browser`);
			paywalled.push({ item, url: this._browserUrl(item) || resolvedUrl });
			return "paywall";
		}

		// Positive signals — server-rendered full text. Save a snapshot.
		const saveUrl = citationHtmlUrl || resolvedUrl;
		log(`No paywall — saving snapshot of ${saveUrl}`);
		await this._importFile(saveUrl, item, "text/html");
		// The hidden-browser snapshot pass is a separate UA hit that can draw
		// its own Cloudflare challenge even when the initial fetch didn't.
		// Verify the stored file and reroute if it's a challenge page.
		return await this._verifyOrReroute(item, resolvedUrl, paywalled);
	},

	// Returns true if the raw HTML is likely to produce a useful snapshot.
	//
	// Strong positive: publisher provides citation_fulltext_html_url, which is
	// the Highwire/Google Scholar signal for "there is a full HTML version of
	// this article." OA publishers like PLOS, eLife, BMC, and Frontiers set it.
	//
	// Otherwise: look at the amount of real text content. Strip scripts/styles
	// and tags, collapse whitespace, count chars. A proper article body easily
	// runs into the tens of thousands of chars, while JS-rendered shells (the
	// raw HTML of a React SPA like PubMed, or a cookie-gated LWW page) typically
	// have a few hundred to a couple thousand chars of visible text.
	// Delete HTML snapshots that look like paywall leftovers. Used by the
	// "force retry" menu entry to clean up stale attachments saved before the
	// URL-pattern paywall detection was added.
	//
	// Safety: only touches attachments that are (a) HTML, (b) imported_url
	// (i.e., the plugin fetched and stored them), and (c) have a URL matching
	// our abstract-only patterns. This avoids clobbering:
	//   - PDFs (wrong contentType)
	//   - User-uploaded files (linkMode = imported_file)
	//   - Linked URLs or linked files (not imported_url)
	//   - Connector-saved snapshots of real full-text pages (URL won't match)
	async _clobberBadSnapshots(item) {
		// Zotero.Attachments.LINK_MODE_* constants are sometimes undefined in
		// plugin scope; fall back to the raw integer (1 = IMPORTED_URL in the
		// schema). Using ?? so we still prefer the constant when available.
		const IMPORTED_URL = Zotero.Attachments.LINK_MODE_IMPORTED_URL ?? 1;

		let clobbered = 0;
		for (const id of item.getAttachments()) {
			const att = Zotero.Items.get(id);
			if (!att) continue;
			if (att.attachmentContentType !== "text/html") continue;
			if (att.attachmentLinkMode !== IMPORTED_URL) continue;

			const url = att.getField("url") || "";
			let reason = null;
			if (this._isAbstractOnlyUrl(url)) {
				reason = `abstract-only URL: ${url}`;
			} else if (await this._attachmentIsBotChallenge(att)) {
				reason = `bot-challenge page`;
			}
			if (!reason) continue;

			log(`Force: clobbering bad snapshot ${id} (${reason})`);
			try {
				await att.eraseTx();
				clobbered++;
			} catch (e) {
				log(`Failed to clobber snapshot ${id}: ${e}`);
			}
		}
		return clobbered;
	},

	async _attachmentIsBotChallenge(att) {
		const path = att.getFilePath();
		if (!path) return false;
		try {
			const bytes = await IOUtils.read(path, { maxReadSize: 100000 });
			const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
			return this._isBotChallenge(text);
		} catch (e) {
			log(`Could not read attachment ${att.id}: ${e}`);
			return false;
		}
	},

	// Returns true if HTML is a Cloudflare (or similar) bot-challenge page.
	// These pages are what Zotero's hidden browser receives when a publisher
	// site fingerprints the "Zotero/9.0" UA as a bot. If we save the snapshot
	// without checking, the user opens the item later and gets a captcha.
	//
	// Markers are deliberately specific — they should appear only in challenge
	// pages, never in real article HTML (even articles *about* Cloudflare
	// wouldn't typically include these exact tokens in their body).
	_isBotChallenge(html) {
		if (!html) return false;
		const markers = [
			/challenges\.cloudflare\.com/i,
			/cdn-cgi\/challenge-platform/i,
			/__cf_chl_/i,
			/cf-browser-verification/i,
			/cf-chl-widget/i,
			/<title>\s*Just a moment/i,
			/<title>\s*Attention Required/i,
		];
		return markers.some(re => re.test(html));
	},

	// Read the snapshot file the plugin just saved (via HiddenBrowser.snapshot)
	// and check if it's actually a challenge page. If so, delete it and route
	// to the browser. This handles the case where Zotero.HTTP.request got real
	// HTML but the hidden-browser snapshot pass was challenged separately.
	async _verifyOrReroute(item, resolvedUrl, paywalled) {
		const ids = item.getAttachments();
		if (!ids.length) return "snapshot";
		const last = Zotero.Items.get(ids[ids.length - 1]);
		if (!last) return "snapshot";
		if (last.attachmentContentType !== "text/html") return "snapshot";

		const path = last.getFilePath();
		if (!path) return "snapshot";

		try {
			// Read the first ~100KB — plenty to find the markers at the top of
			// the document without slurping the whole file.
			const bytes = await IOUtils.read(path, { maxReadSize: 100000 });
			const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
			if (this._isBotChallenge(text)) {
				log(`Saved snapshot is a bot-challenge page — removing and queuing for browser`);
				await last.eraseTx();
				paywalled.push({ item, url: this._browserUrl(item) || resolvedUrl });
				return "paywall";
			}
		} catch (e) {
			log(`Could not verify snapshot for challenge: ${e}`);
		}
		return "snapshot";
	},

	// URL to hand to the browser when we can't fetch content ourselves.
	//
	// Always prefer the DOI when we have one. Zotero's HTTP stack has its own
	// cookie jar separate from the browser's, so the URL it lands on after
	// following redirects may be a state-specific page — e.g. Wiley's
	// /action/cookieAbsent — that loads a "Cookies disabled" error when opened
	// in the browser. Handing the browser the canonical doi.org URL instead
	// lets it run the full redirect chain with its own cookies, which works.
	_browserUrl(item) {
		const doi = (item.getField("DOI") || "").trim()
			.replace(/^https?:\/\/(dx\.)?doi\.org\//i, "");
		if (doi) return `https://doi.org/${doi}`;
		return item.getField("url") || null;
	},

	// Pull PMID / PMCID / DOI out of the Extra field (Zotero's catch-all for
	// IDs not represented by a dedicated field). Also picks up a PMID
	// embedded in the URL field, since records imported from PubMed often
	// land there. Returns { pmid, pmcid, doi } with missing values omitted.
	_extractExtraIds(item, url) {
		const out = {};
		const extra = item.getField("extra") || "";

		// Match line-anchored "PMID: 12345678" and "PubMed ID: 12345678".
		let m = extra.match(/(?:^|\n)\s*(?:PMID|PubMed[- ]?ID)\s*:\s*(\d{4,9})/i);
		if (m) out.pmid = m[1];

		// PMCID: PMC1234567
		m = extra.match(/(?:^|\n)\s*PMCID\s*:\s*(PMC\d+)/i);
		if (m) out.pmcid = m[1].toUpperCase();

		// DOI: 10.xxxx/yyyy — Zotero stores DOIs on items that have a DOI
		// field via that field, but book chapters, theses, etc. carry DOI
		// only in Extra. Strip a stray trailing punctuation char that often
		// gets pasted along with the DOI.
		m = extra.match(/(?:^|\n)\s*DOI\s*:\s*(10\.\S+)/i);
		if (m) out.doi = m[1].replace(/[).,;]+$/, "");

		// PubMed URL in the URL field — e.g. an item dragged in from a
		// PubMed search where no other identifier got populated.
		if (!out.pmid && url) {
			const um = url.match(/pubmed\.ncbi\.nlm\.nih\.gov\/(\d{4,9})/i)
				|| url.match(/ncbi\.nlm\.nih\.gov\/pubmed\/(\d{4,9})/i);
			if (um) out.pmid = um[1];
		}

		return out;
	},

	// Try to pull a PDF using NCBI / PMC / EuropePMC hooks, in order:
	//   1. PMC OA PDF endpoint, if we already have a PMCID — these are
	//      guaranteed open-access full text and the cheapest hop.
	//   2. EuropePMC search by PMID — covers PMC content, additional OA
	//      sources, and preprint servers (bioRxiv, medRxiv, arXiv via
	//      SRC:PPR). Returns a structured fullTextUrlList with availability
	//      codes so we can pick OA/free URLs and skip subscription ones.
	//   3. NCBI ID converter — used as a last-resort backfill of DOI / PMCID
	//      when nothing above worked. The caller will use the backfilled DOI
	//      to drive the normal DOI-based fetch flow.
	// Returns "pdf" on success, or null. ids is mutated to backfill any
	// identifiers we learn along the way.
	async _fetchByPubMedIds(item, ids) {
		if (ids.pmcid) {
			// /pdf/ on PMC redirects to the actual PDF blob. Some HEAD probes
			// come back as text/html (the redirect landing) even when the
			// final blob is a PDF, so just attempt the import and let the
			// magic-byte check in _hasPDF catch false positives.
			const pdfUrl = `https://www.ncbi.nlm.nih.gov/pmc/articles/${ids.pmcid}/pdf/`;
			log(`Trying PMC OA PDF: ${pdfUrl}`);
			try {
				await this._importFile(pdfUrl, item, "application/pdf");
				if (await this._hasPDF(item)) {
					log(`PMC OA PDF import succeeded for ${ids.pmcid}`);
					return "pdf";
				}
				log(`PMC OA PDF import returned a non-PDF — removing`);
				await this._removeLastAttachment(item);
			} catch (e) {
				log(`PMC OA PDF import failed for ${ids.pmcid}: ${e}`);
			}
		}

		if (ids.pmid) {
			const result = await this._fetchByEuropePMC(item, ids);
			if (result === "pdf") return "pdf";
		}

		// Last-resort DOI backfill via NCBI's ID converter. EuropePMC
		// usually returns the DOI already (stashed into ids by
		// _fetchByEuropePMC), so this only runs when EuropePMC had no
		// record at all — typical for very recent PMIDs not yet ingested
		// into EuropePMC's index.
		if (ids.pmid && !ids.doi && !ids.pmcid) {
			const lookupUrl = this._idConverterUrl(ids.pmid);
			try {
				const xhr = await Zotero.HTTP.request("GET", lookupUrl, { timeout: 12000 });
				const json = JSON.parse(xhr.responseText || "{}");
				const warnings = json.request?.warnings;
				if (warnings?.length) log(`NCBI ID converter: ${warnings.join(" ")}`);
				const rec = (json.records || [])[0] || {};
				if (rec.pmcid) ids.pmcid = String(rec.pmcid).toUpperCase();
				if (rec.doi)   ids.doi   = String(rec.doi);
				log(`PMID ${ids.pmid} resolved via ID converter → ${JSON.stringify({pmcid: ids.pmcid, doi: ids.doi})}`);
				// If the converter discovered a PMCID that EuropePMC didn't
				// know about, retry the PMC PDF hop now.
				if (ids.pmcid) return await this._fetchByPubMedIds(item, ids);
			} catch (e) {
				log(`NCBI ID converter failed for PMID ${ids.pmid}: ${e}`);
			}
		}

		return null;
	},

	// Query the EuropePMC search API for a PMID and try its open-access
	// full-text URLs in availability order. Also backfills ids.doi /
	// ids.pmcid from the record when present.
	//
	// EuropePMC's fullTextUrlList entries each carry:
	//   - availability:    human-readable ("Open access", "Subscription required")
	//   - availabilityCode: short code — OA (open access), F (free),
	//                       RF (restricted free), S (subscription required)
	//   - documentStyle:    "pdf" or "html"
	//   - site / url
	// We attempt OA → F → RF in order, skipping S entirely.
	async _fetchByEuropePMC(item, ids) {
		// SRC:MED  → PubMed records (PMID lookups by EXT_ID)
		// SRC:PPR  → preprints (bioRxiv, medRxiv, arXiv life-sci, etc.)
		// SRC:PMC  → PMC (in case the PMID also has a PMC source row)
		const query = `EXT_ID:${ids.pmid} AND (SRC:MED OR SRC:PPR OR SRC:PMC)`;
		const apiUrl = `https://www.ebi.ac.uk/europepmc/webservices/rest/search?query=${encodeURIComponent(query)}&format=json&resultType=core`;

		let rec;
		try {
			const xhr = await Zotero.HTTP.request("GET", apiUrl, { timeout: 12000 });
			const json = JSON.parse(xhr.responseText || "{}");
			rec = (json.resultList?.result || [])[0];
		} catch (e) {
			log(`EuropePMC search failed for PMID ${ids.pmid}: ${e}`);
			return null;
		}

		if (!rec) {
			log(`EuropePMC has no record for PMID ${ids.pmid}`);
			return null;
		}

		// Backfill identifiers learned from EuropePMC so downstream code
		// (and the ID-converter fallback) can use them.
		if (rec.doi && !ids.doi) {
			ids.doi = String(rec.doi);
			log(`EuropePMC backfilled DOI for PMID ${ids.pmid}: ${ids.doi}`);
		}
		if (rec.pmcid && !ids.pmcid) {
			ids.pmcid = String(rec.pmcid).toUpperCase();
			log(`EuropePMC backfilled PMCID for PMID ${ids.pmid}: ${ids.pmcid}`);
		}

		const priority = { OA: 0, F: 1, RF: 2 };
		const candidates = (rec.fullTextUrlList?.fullTextUrl || [])
			.filter(u => u.documentStyle === "pdf")
			.filter(u => u.availabilityCode in priority)
			.sort((a, b) => priority[a.availabilityCode] - priority[b.availabilityCode]);

		log(`EuropePMC: ${candidates.length} OA/free PDF candidate(s) for PMID ${ids.pmid}`);

		for (const u of candidates) {
			log(`Trying EuropePMC PDF [${u.availabilityCode} ${u.site || ""}]: ${u.url}`);
			try {
				await this._importFile(u.url, item, "application/pdf");
				if (await this._hasPDF(item)) {
					log(`EuropePMC PDF import succeeded`);
					return "pdf";
				}
				log(`EuropePMC import was not a valid PDF — removing`);
				await this._removeLastAttachment(item);
			} catch (e) {
				log(`EuropePMC PDF import failed (${u.url}): ${e}`);
			}
		}

		// If EuropePMC has the record but only as a PMCID-style PDF render
		// link that wasn't returned in fullTextUrlList, try the canonical
		// EuropePMC PDF render endpoint directly.
		if (ids.pmcid) {
			const pdfUrl = `https://europepmc.org/articles/${ids.pmcid}?pdf=render`;
			log(`Trying EuropePMC canonical render: ${pdfUrl}`);
			try {
				await this._importFile(pdfUrl, item, "application/pdf");
				if (await this._hasPDF(item)) {
					log(`EuropePMC canonical render succeeded`);
					return "pdf";
				}
				await this._removeLastAttachment(item);
			} catch (e) {
				log(`EuropePMC canonical render failed: ${e}`);
			}
		}

		return null;
	},

	// Returns true if the URL path indicates the page is an abstract-only /
	// preview stub. Pubmed URLs qualify outright (only abstracts, no full text).
	// For other publishers, a final URL containing "/abstract" (but not
	// "/article-abstract-figures" etc. — keep it strict) is the key tell.
	_isAbstractOnlyUrl(url) {
		if (!url) return false;
		// PubMed — the entire site is abstracts
		if (/\bpubmed\.ncbi\.nlm\.nih\.gov\b/i.test(url)) return true;
		// LWW/Wolters Kluwer: /pain/abstract/..., /ajcn/abstract/..., etc.
		if (/\/abstract\/\d/i.test(url)) return true;
		// Oxford Academic (when logged out)
		if (/\/article-abstract\//i.test(url)) return true;
		return false;
	},

	_hasSubstantialContent(html, citationHtmlUrl) {
		if (citationHtmlUrl) return true;

		const text = html
			.replace(/<script[\s\S]*?<\/script>/gi, "")
			.replace(/<style[\s\S]*?<\/style>/gi, "")
			.replace(/<!--[\s\S]*?-->/g, "")
			.replace(/<[^>]+>/g, " ")
			.replace(/&nbsp;/gi, " ")
			.replace(/\s+/g, " ")
			.trim();

		log(`HTML text length (stripped): ${text.length} chars`);
		return text.length >= 3000;
	},

	// Issue a HEAD request and return the Content-Type header value (lowercased),
	// or an empty string on failure. Follows redirects.
	async _headContentType(url) {
		try {
			const xhr = await Zotero.HTTP.request("HEAD", url, {
				timeout: 12000,
				headers: { Accept: "application/pdf, text/html, */*" },
			});
			return (xhr.getResponseHeader?.("Content-Type") || "").toLowerCase();
		} catch (e) {
			log(`HEAD failed for ${url}: ${e}`);
			return "";
		}
	},

	// Extract a URL from a <meta name="..." content="..."> tag.
	_extractMetaUrl(html, name) {
		const re = new RegExp(
			`<meta[^>]+name=["']${name}["'][^>]+content=["']([^"']+)["']` +
			`|<meta[^>]+content=["']([^"']+)["'][^>]+name=["']${name}["']`,
			"i"
		);
		const m = html.match(re);
		return m ? (m[1] || m[2]).trim() : null;
	},

	// Returns true if the HTML body contains known publisher paywall markers.
	// Uses specific, low-false-positive patterns rather than generic keywords.
	_isPaywalledHtml(html) {
		const checks = [
			// Generic paywall CSS classes and data attributes
			/class="[^"]*\b(paywall|access-denied|access-required|access-wall|purchase-access|gated-content)\b/i,
			/id="[^"]*\b(paywall|access-denied|purchase-access)\b/i,
			/data-(paywall|access-required|locked)=/i,

			// Springer / Nature / BioMed Central
			/data-test="(access-via-institution|abstract-actions-restricted|access-denied-container|buybox__buy)"/i,
			/class="[^"]*\bc-article-access-provider\b/i,

			// Elsevier / ScienceDirect
			/class="[^"]*\bu-accessBadge\b/i,
			/class="[^"]*\bpdf-download-restrictions\b/i,
			/"paymentRequired"\s*:\s*true/,

			// Wiley
			/class="[^"]*\barticle-access-restricted\b/i,
			/class="[^"]*\bpdf-restricted\b/i,

			// Taylor & Francis
			/class="[^"]*\baccess__options\b/i,

			// SAGE
			/class="[^"]*\baccess-info__text\b/i,

			// American Chemical Society
			/class="[^"]*\bhardbounce\b/i,

			// Oxford Academic
			/class="[^"]*\barticle-top-info-group--locked\b/i,

			// BMJ
			/class="[^"]*\barticle-figures-only__message\b/i,

			// LWW / Wolters Kluwer: distinctive markers on paywalled abstract pages
			/CAPrivacyPolicy\.png/i,                   // "Do Not Sell My Info" button
			/href="[^"]*BuyPPV[^"]*"/i,                // pay-per-view buy link
			/class="[^"]*\bbtn-buy-article\b/i,
			/class="[^"]*\bfull-access\b/i,            // "Full Access" prompt on abstract-only page

			// Generic purchase CTAs inside buttons/links — specific enough to
			// avoid matching text in article bodies
			/class="[^"]*\bbtn[^"]*"[^>]*>\s*(Purchase|Buy|Get Access)\s+(Access|Article|PDF|Now)/i,
			/\bBuy (?:Access|Article|Now|PDF|this Article)\b/i,
		];
		return checks.some(re => re.test(html));
	},

	// ── Zotero built-in ───────────────────────────────────────────────────────

	async _tryBuiltIn(item) {
		try {
			const result = await Zotero.Attachments.addAvailableFile(item);
			if (result) {
				log(`Built-in found a file for "${item.getDisplayTitle()}"`);
				return true;
			}
			log(`Built-in found nothing for "${item.getDisplayTitle()}"`);
		} catch (e) {
			log(`Built-in threw for "${item.getDisplayTitle()}": ${e}`);
		}
		return false;
	},

	// ── Patent fetching ───────────────────────────────────────────────────────

	async _fetchPatent(item, paywalled) {
		const country   = (item.getField("country")      || "").trim().toUpperCase();
		const rawNumber = (item.getField("patentNumber")  || "").trim();

		// US patents: try the USPTO image server for a direct PDF.
		if (country === "US" && rawNumber) {
			const digits = rawNumber.replace(/[^0-9]/g, "");
			if (digits) {
				const usptoUrl = `https://image-ppubs.uspto.gov/dirsearch-public/print/downloadPdf/${digits}`;
				try {
					await this._importFile(usptoUrl, item, "application/pdf");
					return "pdf";
				} catch (e) {
					log(`USPTO PDF failed for ${rawNumber}: ${e}`);
				}
			}
		}

		// Fall back to Google Patents snapshot (all jurisdictions).
		const rawUrl = this._buildGooglePatentsUrl(item) || item.getField("url");
		if (!rawUrl) return "skipped";

		const { resolvedUrl, isPaywall } = await this._probeUrl(rawUrl);
		if (isPaywall) {
			// Patents don't have DOIs; rawUrl is the Google Patents URL, which
			// is fine to hand the browser directly.
			paywalled.push({ item, url: rawUrl });
			return "paywall";
		}
		await this._importFile(resolvedUrl, item, "text/html");
		return "snapshot";
	},

	_buildGooglePatentsUrl(item) {
		const country   = (item.getField("country")     || "").trim().toUpperCase();
		const rawNumber = (item.getField("patentNumber") || "").trim();
		if (!rawNumber) return null;
		const cleaned = rawNumber.replace(/[,\s]/g, "");
		if (/^[A-Z]{2,3}\d/.test(cleaned)) return `https://patents.google.com/patent/${cleaned}`;
		if (!country) return null;
		return `https://patents.google.com/patent/${country}${cleaned}`;
	},

	// ── URL probing ───────────────────────────────────────────────────────────
	//
	// Issues a HEAD request (falls back to GET) to follow redirects and detect
	// content-type and paywall patterns.
	//
	// Returns { resolvedUrl, isPdf, isPaywall }.

	async _probeUrl(url) {
		let resolvedUrl = url;
		let contentType = "";
		let status = 0;

		for (const method of ["HEAD", "GET"]) {
			try {
				const xhr = await Zotero.HTTP.request(method, url, {
					timeout: 15000,
					headers: { Accept: "application/pdf, text/html, */*" },
				});
				resolvedUrl = xhr.responseURL || url;
				contentType = (xhr.getResponseHeader?.("Content-Type") || "").toLowerCase();
				status = xhr.status;
				break;
			} catch (e) {
				if (method === "HEAD") {
					log(`HEAD failed for ${url}, retrying with GET: ${e}`);
					continue;
				}
				log(`Probe failed for ${url}: ${e}`);
			}
		}

		const isPdf = contentType.includes("pdf");
		const isPaywall = !isPdf && (
			status === 401 || status === 403 ||
			/[/?&](login|signin|sign-in|sso|auth|captcha)\b/i.test(resolvedUrl)
		);

		return { resolvedUrl, isPdf, isPaywall };
	},


	// ── Attachment presence check ─────────────────────────────────────────────

	async _hasPDF(item) {
		for (const id of item.getAttachments()) {
			const att = Zotero.Items.get(id);
			if (!att || att.attachmentContentType !== "application/pdf") continue;
			try {
				const path = att.getFilePath();
				if (!path || !(await IOUtils.exists(path))) continue;
				// Verify magic bytes — importFromURL can save HTML with content-type
				// "application/pdf" when a publisher redirects to a login page.
				const bytes = await IOUtils.read(path, { maxReadSize: 5 });
				// %PDF-
				if (bytes[0] === 0x25 && bytes[1] === 0x50 &&
				    bytes[2] === 0x44 && bytes[3] === 0x46) {
					log(`Real PDF confirmed at ${path}`);
					return true;
				}
				log(`File at ${path} has application/pdf content-type but is not a PDF — ignoring`);
			} catch (e) {
				log(`PDF check error for attachment ${att.id}: ${e}`);
			}
		}
		return false;
	},

	// ── Import ────────────────────────────────────────────────────────────────

	async _importFile(url, item, contentType) {
		await Zotero.Attachments.importFromURL({
			url,
			parentItemID: item.id,
			title: item.getField("title") || "Attachment",
			contentType,
		});
	},

	// ── Auto-merge duplicates ─────────────────────────────────────────────────
	//
	// When the Zotero Connector saves an item that already exists in the library
	// (same DOI), we wait up to 30 s for the Connector to finish attaching files,
	// then move them to the queued item and move the duplicate to the trash.

	_registerNotifier() {
		const self = this;
		this._notifierID = Zotero.Notifier.registerObserver(
			{
				notify(event, type, ids) {
					if (type !== "item") return;
					const fn =
						event === "add"    ? () => self._onItemsAdded(ids) :
						event === "modify" ? () => self._onItemsModified(ids) :
						null;
					if (fn) fn().catch(e =>
						Zotero.debug(`Better Find Full Text: notifier error: ${e}`)
					);
				},
			},
			["item"],
			"bfft-merge"
		);
		log("Notifier registered");
	},

	_unregisterNotifier() {
		if (this._notifierID) {
			Zotero.Notifier.unregisterObserver(this._notifierID);
			this._notifierID = null;
		}
	},

	// Called when any items are added. Two cases:
	//   A) New regular item — track it; check for duplicate DOI immediately
	//      (DOI may already be set if Connector sent complete metadata).
	//   B) New attachment whose parent is already a known pending duplicate —
	//      shorten the merge timer so we act as soon as the PDF lands.
	async _onItemsAdded(ids) {
		for (const id of ids) {
			const item = Zotero.Items.get(id);
			if (!item) continue;

			// Case B: attachment added to a tracked duplicate.
			if (item.isAttachment()) {
				const parentId = item.parentID;
				if (parentId && this._pendingMerges.has(parentId)) {
					log(`Attachment ${id} added to pending duplicate ${parentId} — accelerating merge`);
					this._rescheduleMerge(parentId, 5000);
				}
				continue;
			}

			if (!item.isRegularItem()) continue;

			// Case A: track new regular items; DOI may arrive later via modify event.
			this._recentlyAdded.set(id, Date.now());
			this._pruneRecentlyAdded();
			await this._checkForDuplicate(id);
		}
	},

	// Called when items are modified. If a recently-added item just got its DOI
	// set (the Connector fills metadata after the initial add), check for a duplicate.
	async _onItemsModified(ids) {
		for (const id of ids) {
			if (!this._recentlyAdded.has(id)) continue;
			if (this._pendingMerges.has(id)) continue; // already scheduled
			await this._checkForDuplicate(id);
		}
	},

	async _checkForDuplicate(id) {
		const item = Zotero.Items.get(id);
		if (!item?.isRegularItem()) return;

		const doi = this._normalizeDOI(item.getField("DOI"));
		if (!doi) {
			log(`Item ${id} has no DOI yet — will recheck on modify`);
			return;
		}

		const canonical = await this._findCanonicalByDOI(item, doi);
		if (!canonical) {
			log(`Item ${id} (DOI: ${doi}) — no pre-existing duplicate found`);
			return;
		}

		log(`Item ${id} is a duplicate of ${canonical.id} (DOI: ${doi}) — scheduling merge`);
		// Give the Connector 30 s to finish downloading attachments.
		// _onItemsAdded will shorten this to 5 s once the attachment arrives.
		const timer = setTimeout(async () => {
			this._pendingMerges.delete(id);
			this._recentlyAdded.delete(id);
			await this._doMerge(id, canonical.id);
		}, 30000);
		this._pendingMerges.set(id, { canonicalId: canonical.id, timer });
	},

	_rescheduleMerge(duplicateId, delayMs) {
		const pending = this._pendingMerges.get(duplicateId);
		if (!pending) return;
		clearTimeout(pending.timer);
		pending.timer = setTimeout(async () => {
			this._pendingMerges.delete(duplicateId);
			this._recentlyAdded.delete(duplicateId);
			await this._doMerge(duplicateId, pending.canonicalId)
				.catch(e => log(`Merge error: ${e}`));
		}, delayMs);
	},

	// Find an older item in the same library with the same DOI that this plugin
	// queued for the browser. Returns the oldest such match, or null.
	async _findCanonicalByDOI(newItem, doi) {
		try {
			const s = new Zotero.Search();
			s.libraryID = newItem.libraryID;
			s.addCondition("DOI", "is", doi);
			const ids = await s.search();

			const others = ids
				.filter(id => id < newItem.id &&
					Date.now() - (this._awaitingBrowser.get(id) || 0) < this.AWAIT_MS)
				.map(id => Zotero.Items.get(id))
				.filter(it => it?.isRegularItem());

			if (!others.length) return null;
			// Prefer the oldest item (lowest id = added earliest).
			others.sort((a, b) => a.id - b.id);
			return others[0];
		} catch (e) {
			log(`DOI search failed: ${e}`);
			return null;
		}
	},

	_normalizeDOI(doi) {
		if (!doi) return null;
		return doi.trim().toLowerCase().replace(/^https?:\/\/doi\.org\//i, "");
	},

	// Drop entries older than 5 minutes from _recentlyAdded to avoid leaks.
	_pruneRecentlyAdded() {
		const cutoff = Date.now() - 5 * 60 * 1000;
		for (const [id, ts] of this._recentlyAdded) {
			if (ts < cutoff) this._recentlyAdded.delete(id);
		}
	},

	// Copy creators and any blank scalar fields from `source` onto `target`,
	// filling gaps only — existing data on `target` is never overwritten. Used
	// so a sparse canonical inherits authors/metadata from the richer duplicate
	// before the duplicate is trashed. Saves `target` if anything changed.
	async _backfillFields(source, target) {
		try {
			let changed = false;

			// Creators (authors/editors/etc.): only fill if the canonical has none.
			if (!target.getCreators().length) {
				const creators = source.getCreators();
				if (creators.length) {
					try {
						target.setCreators(creators);
						changed = true;
						log(`Backfilled ${creators.length} creator(s) onto canonical ${target.id}`);
					} catch (e) {
						log(`Could not copy creators onto canonical ${target.id}: ${e}`);
					}
				}
			}

			// Scalar fields valid for the canonical's item type: fill blanks only.
			const fieldIDs = Zotero.ItemFields.getItemTypeFields(target.itemTypeID);
			const filled = [];
			for (const fieldID of fieldIDs) {
				const name = Zotero.ItemFields.getName(fieldID);
				if (target.getField(name)) continue;          // already has a value
				let val = "";
				try { val = source.getField(name); } catch (e) { continue; } // not valid for source type
				if (!val) continue;
				try {
					target.setField(name, val);
					filled.push(name);
					changed = true;
				} catch (e) {
					// Field not settable on this type — skip.
				}
			}
			if (filled.length) {
				log(`Backfilled field(s) onto canonical ${target.id}: ${filled.join(", ")}`);
			}

			if (changed) await target.saveTx();
		} catch (e) {
			log(`Field backfill failed (${target?.id}): ${e}`);
		}
	},

	async _doMerge(newItemId, canonicalId) {
		const newItem   = Zotero.Items.get(newItemId);
		const canonical = Zotero.Items.get(canonicalId);
		if (!newItem || !canonical || newItem.deleted || canonical.deleted) {
			log(`Merge aborted: item(s) no longer exist`);
			return;
		}

		// Backfill metadata the canonical is missing from the richer duplicate
		// (the Connector-saved item usually has full metadata; a pre-existing
		// canonical may be a sparse record). Fill blanks only — never overwrite
		// data the canonical already has.
		await this._backfillFields(newItem, canonical);

		const attIDs = newItem.getAttachments();
		if (!attIDs.length) {
			log(`No attachments on duplicate ${newItemId} — skipping merge`);
			return;
		}

		log(`Merging ${attIDs.length} attachment(s) from duplicate ${newItemId} → ${canonicalId}`);

		let moved = 0, failed = 0;
		for (const childID of [...attIDs, ...newItem.getNotes()]) {
			const child = Zotero.Items.get(childID);
			if (!child) continue;
			try {
				child.parentID = canonicalId;
				await child.saveTx();
				if (attIDs.includes(childID)) moved++;
			} catch (e) {
				failed++;
				log(`Failed to move child item ${childID}: ${e}`);
			}
		}

		if (failed || !moved) {
			log(`Could not move everything — leaving duplicate ${newItemId} in the library`);
			return;
		}

		// Carry tags and collections across, then trash (recoverable) the copy.
		try {
			for (const { tag, type } of newItem.getTags()) {
				if (!canonical.hasTag(tag)) canonical.addTag(tag, type);
			}
			for (const collectionID of newItem.getCollections()) {
				canonical.addToCollection(collectionID);
			}
			await canonical.saveTx();
			newItem.deleted = true;
			await newItem.saveTx();
			this._awaitingBrowser.delete(canonicalId);
			log(`Moved duplicate item ${newItemId} to the trash`);
		} catch (e) {
			log(`Failed to finish merge of ${newItemId}: ${e}`);
			return;
		}

		// Brief notification.
		const pw = new Zotero.ProgressWindow({ closeOnClick: true });
		pw.changeHeadline(
			`Merged: ${moved} attachment${moved > 1 ? "s" : ""} added to existing item`
		);
		pw.addDescription(canonical.getDisplayTitle().substring(0, 80));
		pw.show();
		setTimeout(() => this._fixProgressWindow(), 150);
		pw.startCloseTimer(4000);
	},
};
