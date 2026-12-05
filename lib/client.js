window.__ModuleLoader__.load({
	id: "dsh-workbuddy-pro",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		let react = require("react");
		let react_jsx_runtime = require("react/jsx-runtime");
		//#region src/brand.ts
		/**
		* Centralized branding & namespacing constants for DSH WorkBuddy Pro.
		*
		* Keeping every package/route/provider identifier in one Node-free module
		* minimizes diff surface against upstream `molly-ovo/dsh-workbuddy-oauth` so
		* automated upstream merges stay clean.
		*
		* @module dsh-workbuddy-pro/brand
		*/
		/** npm / DSH bundle package name. */
		const PLUGIN_PACKAGE_NAME = "dsh-workbuddy-pro";
		/** Browser Cordis plugin name. */
		const CLIENT_PLUGIN_NAME = "dsh-workbuddy-pro-client";
		/** Injected stylesheet tag id. */
		const STYLE_TAG_ID = "dsh-workbuddy-pro/client";
		/** Browser locale namespace. */
		const LOCALE_NAMESPACE = "workbuddyPro";
		/** Read-only status endpoint path. */
		const STATUS_PATH = "/plugins/dsh-workbuddy-pro/status";
		/** Control authorization header name. */
		const CONTROL_KEY_HEADER = "x-workbuddy-pro-key";
		//#endregion
		//#region src/status-paths.ts
		/** Read-only status endpoint consumed by this plugin's browser half. */
		const WORKBUDDY_STATUS_PATH = STATUS_PATH;
		/** Header carrying the in-process control key on a control request. */
		const WORKBUDDY_CONTROL_KEY_HEADER = CONTROL_KEY_HEADER;
		//#endregion
		//#region src/client/host.ts
		/**
		* Shared browser-side helpers: reading the host status document and the control
		* route.
		*
		* Both the settings card and the reasoning-level control read the same route, so
		* the shape check and the POST helper live here rather than being duplicated —
		* a second copy is how the two halves start disagreeing about what a valid
		* document is.
		*
		* @module dsh-workbuddy-oauth/client/host
		*/
		/**
		* Whether a parsed response really is a status document.
		*
		* A 200 is not a promise about the body: it may be empty, literal `null`, a
		* non-JSON page from a proxy, or an array. Storing an unchecked value would put
		* something in React state that the next render dereferences.
		*/
		function isWorkBuddyWebStatus(value) {
			if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
			const wrapped = value;
			if (wrapped["status"] !== "ok") return false;
			if (typeof wrapped["controlKey"] !== "string") return false;
			return Array.isArray(wrapped["regions"]) && Array.isArray(wrapped["accounts"]);
		}
		/** Read the status document, or `undefined` when it is unavailable or malformed. */
		async function readStatus(signal) {
			try {
				const response = await fetch(WORKBUDDY_STATUS_PATH, {
					credentials: "same-origin",
					headers: { accept: "application/json" },
					...signal === void 0 ? {} : { signal }
				});
				if (!response.ok) return void 0;
				const value = await response.json().catch(() => void 0);
				return isWorkBuddyWebStatus(value) ? value : void 0;
			} catch {
				return;
			}
		}
		/**
		* POST one control action.
		*
		* Resolves to the parsed result, or `undefined` when the request failed — the
		* callers all report failure in their own surface rather than throwing into a
		* React event handler, where nothing would catch it.
		*/
		async function sendControl(path, key, body) {
			try {
				const response = await fetch(path, {
					method: "POST",
					credentials: "same-origin",
					headers: {
						"Content-Type": "application/json",
						[WORKBUDDY_CONTROL_KEY_HEADER]: key
					},
					body: JSON.stringify(body)
				});
				if (!response.ok) return void 0;
				const value = await response.json().catch(() => void 0);
				if (typeof value !== "object" || value === null) return void 0;
				const wrapped = value;
				if (typeof wrapped["state"] !== "string") return void 0;
				return {
					state: wrapped["state"],
					...typeof wrapped["reason"] === "string" ? { reason: wrapped["reason"] } : {},
					...typeof wrapped["url"] === "string" ? { url: wrapped["url"] } : {},
					...typeof wrapped["loginState"] === "string" ? { loginState: wrapped["loginState"] } : {},
					...typeof wrapped["strategy"] === "string" ? { strategy: wrapped["strategy"] } : {},
					...typeof wrapped["pinnedUid"] === "string" || wrapped["pinnedUid"] === null ? { pinnedUid: wrapped["pinnedUid"] } : {},
					...isCreditsShape(wrapped["credits"]) ? { credits: wrapped["credits"] } : {}
				};
			} catch {
				return;
			}
		}
		/** Whether a value is a usable credit answer (total plus its package list). */
		function isCreditsShape(value) {
			if (typeof value !== "object" || value === null) return false;
			const candidate = value;
			if (typeof candidate["total"] !== "number" || !Number.isFinite(candidate["total"])) return false;
			return Array.isArray(candidate["accounts"]);
		}
		/** Find the region a provider id belongs to, or `undefined` for another plugin's model. */
		function regionOfProvider(status, provider) {
			return status.regions.find((region) => region.providerId === provider);
		}
		//#endregion
		//#region src/client/credit-slot.ts
		/**
		* Decide the slot for one account.
		*
		* Order matters. A failure is reported ahead of a stale balance, because a
		* figure the card can no longer stand behind is worse than admitting the check
		* failed. `unlimited` is reported ahead of `total`, and never falls back to it:
		* the two mean opposite things ("no cap" vs "nothing left"), so an uncapped
		* account would otherwise render as a confident zero.
		*
		* @param busy - whether a check is in flight for this account.
		* @param error - the last failure's reason, if any.
		* @param credits - the last successful answer, if any.
		*/
		function creditSlot(busy, error, credits) {
			if (credits !== void 0 && error === void 0) return credits.unlimited === true ? { kind: "unlimited" } : {
				kind: "balance",
				total: credits.total
			};
			if (busy) return { kind: "loading" };
			if (error !== void 0) return { kind: "retry" };
			return { kind: "query" };
		}
		//#endregion
		//#region src/client/WorkBuddyConfigPage.tsx
		/**
		* The bundle's configuration page on the Plugins page.
		*
		* Shows the accounts this plugin holds and triggers the same OAuth sign-in the
		* `/wb-login` command drives. The card is a *transport* over the control route,
		* never a second login implementation — a card that authenticated on its own
		* would let the UI report success while the path the rest of the plugin trusts
		* (the credential file and the catalog refresh) never ran.
		*
		* ## Why class names rather than inline styles
		*
		* An inline `style` prop cannot express `:hover`, `:active`, `:focus-visible` or
		* `:disabled`, so a card built entirely from inline styles has no interaction
		* feedback and its disabled buttons look live. All styling therefore lives in
		* `./styles.ts`, installed once per document.
		*
		* ## Why the status document drives every mutation
		*
		* The card never predicts an outcome locally. A toggle the host refused must not
		* look applied, so every action posts and then re-reads the truth.
		*
		* @module dsh-workbuddy-oauth/client/WorkBuddyConfigPage
		*/
		/** Button classes; interaction states come from the stylesheet. */
		const BTN = "wb-btn";
		const BTN_SM = "wb-btn wb-btn-sm";
		const BTN_PRIMARY = "wb-btn wb-btn-primary";
		const BTN_DANGER = "wb-btn wb-btn-danger";
		/** Inline vector WorkBuddy Pro emblem matching `icon.png` for the settings card header. */
		function WorkBuddyProIcon() {
			return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("svg", {
				className: "wb-brand-icon",
				viewBox: "0 0 256 256",
				"aria-hidden": "true",
				children: [
					/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("defs", { children: [
						/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("linearGradient", {
							id: "wbp-card-bg",
							x1: "0%",
							y1: "0%",
							x2: "100%",
							y2: "100%",
							children: [
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("stop", {
									offset: "0%",
									stopColor: "#0B132B"
								}),
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("stop", {
									offset: "52%",
									stopColor: "#0F3559"
								}),
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("stop", {
									offset: "100%",
									stopColor: "#0D9488"
								})
							]
						}),
						/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("linearGradient", {
							id: "wbp-card-ring",
							x1: "0%",
							y1: "0%",
							x2: "100%",
							y2: "100%",
							children: [
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("stop", {
									offset: "0%",
									stopColor: "#67E8F9"
								}),
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("stop", {
									offset: "50%",
									stopColor: "#2DD4BF"
								}),
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("stop", {
									offset: "100%",
									stopColor: "#38BDF8"
								})
							]
						}),
						/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("linearGradient", {
							id: "wbp-card-bolt",
							x1: "25%",
							y1: "0%",
							x2: "75%",
							y2: "100%",
							children: [
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("stop", {
									offset: "0%",
									stopColor: "#FFFFFF"
								}),
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("stop", {
									offset: "55%",
									stopColor: "#E0F2FE"
								}),
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("stop", {
									offset: "100%",
									stopColor: "#5EEAD4"
								})
							]
						})
					] }),
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("rect", {
						width: "256",
						height: "256",
						fill: "url(#wbp-card-bg)"
					}),
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("circle", {
						cx: "128",
						cy: "128",
						r: "82",
						fill: "none",
						stroke: "url(#wbp-card-ring)",
						strokeWidth: "9",
						strokeOpacity: "0.35"
					}),
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("circle", {
						cx: "128",
						cy: "46",
						r: "12",
						fill: "#67E8F9"
					}),
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("circle", {
						cx: "199",
						cy: "169",
						r: "12",
						fill: "#2DD4BF"
					}),
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("circle", {
						cx: "57",
						cy: "169",
						r: "12",
						fill: "#38BDF8"
					}),
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("path", {
						d: "M141 64 L87 136 H125 L113 192 L171 118 H132 Z",
						fill: "url(#wbp-card-bolt)"
					})
				]
			});
		}
		/** Accessible pill switch immune to host mobile `<input type="checkbox">` overrides. */
		function SettingSwitchRow({ label, hint, checked, disabled, onToggle }) {
			return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
				className: "wb-setting-row",
				children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
					className: "wb-setting-copy",
					children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
						className: "wb-label",
						children: label
					}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
						className: "wb-hint",
						children: hint
					})]
				}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
					type: "button",
					role: "switch",
					"aria-checked": checked,
					"aria-label": label,
					className: "wb-switch",
					disabled,
					onClick: onToggle,
					children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", { className: "wb-switch-thumb" })
				})]
			});
		}
		/** How often the card re-checks the status document. */
		const RECONCILE_MS$1 = 3e4;
		/** Render the bundle's configuration. */
		function WorkBuddyConfigPage({ view, t }) {
			const [status, setStatus] = (0, react.useState)();
			const [loaded, setLoaded] = (0, react.useState)(false);
			const [pending, setPending] = (0, react.useState)();
			const [notice, setNotice] = (0, react.useState)();
			const [busy, setBusy] = (0, react.useState)(false);
			const [busyKey, setBusyKey] = (0, react.useState)();
			const [tab, setTab] = (0, react.useState)("accounts");
			const [credits, setCredits] = (0, react.useState)({});
			const [creditsError, setCreditsError] = (0, react.useState)({});
			const [creditsBusy, setCreditsBusy] = (0, react.useState)(/* @__PURE__ */ new Set());
			const [confirmingUid, setConfirmingUid] = (0, react.useState)();
			/**
			* Collapsed mode for both card grids: one row per card, name and actions only.
			*
			* Defaults to expanded. Shared by the accounts and credits tabs so switching
			* between them does not silently change how much is on screen.
			*/
			const [collapsed, setCollapsed] = (0, react.useState)(false);
			const mounted = (0, react.useRef)(false);
			/**
			* Guards the completion call so two overlapping redeems cannot race: redeeming
			* the same state twice would race, and the loser can only report a failure for
			* a sign-in that actually succeeded.
			*/
			const completing = (0, react.useRef)(false);
			const refresh = (0, react.useCallback)(async (signal) => {
				const value = await readStatus(signal);
				if (!mounted.current) return;
				if (value !== void 0) setStatus(value);
				setLoaded(true);
			}, []);
			(0, react.useEffect)(() => {
				mounted.current = true;
				const controller = new AbortController();
				refresh(controller.signal);
				const timer = window.setInterval(() => {
					refresh(controller.signal);
				}, RECONCILE_MS$1);
				return () => {
					mounted.current = false;
					controller.abort();
					window.clearInterval(timer);
				};
			}, [refresh]);
			/**
			* Redeem an outstanding authorization.
			*/
			const completeLogin = (0, react.useCallback)(async (state, silent = false) => {
				if (status === void 0 || completing.current) return;
				completing.current = true;
				if (!silent) setBusyKey("refresh");
				try {
					const result = await sendControl(status.regions[0]?.controlPath ?? "", status.controlKey, {
						action: "login-complete",
						state
					});
					if (!mounted.current) return;
					if (result === void 0) {
						if (!silent) setNotice({
							text: t("loginFailed", { reason: t("working") }),
							kind: "err"
						});
						return;
					}
					if (result.state === "ok") {
						setPending(void 0);
						setNotice({
							text: t("loginSucceeded", { label: result.reason ?? "" }),
							kind: "ok"
						});
						await refresh();
						return;
					}
					if (result.state === "failed") {
						setPending(void 0);
						setNotice({
							text: t("loginFailed", { reason: result.reason ?? "" }),
							kind: "err"
						});
					}
				} finally {
					completing.current = false;
					if (mounted.current && !silent) setBusyKey(void 0);
				}
			}, [
				status,
				t,
				refresh
			]);
			(0, react.useEffect)(() => {
				if (pending === void 0 || status === void 0) return;
				const timer = window.setInterval(() => {
					completeLogin(pending.state, true);
				}, 3500);
				return () => {
					window.clearInterval(timer);
				};
			}, [
				pending,
				status,
				completeLogin
			]);
			const startLogin = async (region) => {
				if (status === void 0 || busy) return;
				setBusy(true);
				setBusyKey(`login-${region}`);
				setNotice(void 0);
				try {
					const result = await sendControl(status.regions[0]?.controlPath ?? "", status.controlKey, {
						action: "login-begin",
						region
					});
					if (result?.state === "pending" && result.url !== void 0 && result.loginState !== void 0) setPending({
						state: result.loginState,
						url: result.url,
						region
					});
					else setNotice({
						text: t("loginFailed", { reason: result?.reason ?? t("loginStarting") }),
						kind: "err"
					});
				} finally {
					if (mounted.current) {
						setBusy(false);
						setBusyKey(void 0);
					}
				}
			};
			/** The card's Refresh: complete any outstanding login, then re-read. */
			const onRefresh = async () => {
				if (pending !== void 0) {
					await completeLogin(pending.state);
					return;
				}
				setBusyKey("refresh");
				await refresh();
				if (mounted.current) setBusyKey(void 0);
			};
			/**
			* Run one per-account control action and re-read the document.
			*
			* Each action reports its own name on failure: reusing the sign-in wording
			* made a failed "disable" read as "sign-in failed", which points the user at
			* the wrong thing entirely.
			*/
			const runAccountAction = async (body, label) => {
				if (status === void 0 || busy) return;
				const doing = body.action === "logout" ? t("logoutFailed") : t("toggleAccountFailed");
				setBusy(true);
				setBusyKey(`${body.action}-${body.uid}`);
				setNotice(void 0);
				try {
					const result = await sendControl(status.regions[0]?.controlPath ?? "", status.controlKey, body);
					if (result === void 0 || result.state !== "ok") {
						setNotice({
							text: t("actionFailed", {
								action: doing,
								reason: result?.reason ?? t("working")
							}),
							kind: "err"
						});
						return;
					}
					setNotice({
						text: body.action === "logout" ? t("logoutSucceeded", { label }) : t(body.enabled ? "enableSucceeded" : "disableSucceeded", { label }),
						kind: "ok"
					});
					setConfirmingUid(void 0);
					await refresh();
				} finally {
					if (mounted.current) {
						setBusy(false);
						setBusyKey(void 0);
					}
				}
			};
			/**
			* Fetch one account's credit balance and hold it for display.
			*
			* The balance is shown from local state rather than the status document: a
			* status read must not make a network call per account, so the balance is only
			* fetched when the user asks. A failed fetch clears any stale value, so the
			* card never keeps showing a balance it can no longer stand behind.
			*/
			const queryCredits = async (uid) => {
				if (status === void 0 || creditsBusy.has(uid)) return;
				setCreditsBusy((previous) => new Set(previous).add(uid));
				setCreditsError((previous) => {
					const next = { ...previous };
					delete next[uid];
					return next;
				});
				setBusyKey(`credits-${uid}`);
				try {
					const result = await sendControl(status.regions[0]?.controlPath ?? "", status.controlKey, {
						action: "refresh-credits",
						uid
					});
					if (!mounted.current) return;
					if (result === void 0 || result.state !== "ok" || result.credits === void 0) {
						setCredits((previous) => {
							const next = { ...previous };
							delete next[uid];
							return next;
						});
						setCreditsError((previous) => ({
							...previous,
							[uid]: result?.reason ?? t("working")
						}));
						return;
					}
					setCredits((previous) => ({
						...previous,
						[uid]: result.credits
					}));
				} finally {
					if (mounted.current) {
						setCreditsBusy((previous) => {
							const next = new Set(previous);
							next.delete(uid);
							return next;
						});
						setBusyKey(void 0);
					}
				}
			};
			/** Query every account's balance at once, updating host scheduler cache too. */
			const queryAllCredits = async () => {
				if (status === void 0) return;
				setBusyKey("credits-all");
				try {
					if ((await sendControl(status.regions[0]?.controlPath ?? "", status.controlKey, { action: "refresh-all-credits" }))?.state === "ok") {
						await refresh();
						return;
					}
					await Promise.all(status.accounts.map((account) => queryCredits(account.uid)));
				} finally {
					if (mounted.current) setBusyKey(void 0);
				}
			};
			/** Change the automatic pool routing strategy. */
			const changeStrategy = async (strategy) => {
				if (status === void 0) return;
				setBusyKey("strategy");
				try {
					const result = await sendControl(status.regions[0]?.controlPath ?? "", status.controlKey, {
						action: "set-strategy",
						strategy
					});
					if (mounted.current && result?.state === "ok") {
						setNotice({
							text: t("strategyUpdated", { strategy }),
							kind: "ok"
						});
						await refresh();
					}
				} finally {
					if (mounted.current) setBusyKey(void 0);
				}
			};
			/** Pin an active account or return to Auto Pool (`null`). */
			const changePinned = async (uid) => {
				if (status === void 0) return;
				setBusyKey(`pin-${uid ?? "auto"}`);
				try {
					const result = await sendControl(status.regions[0]?.controlPath ?? "", status.controlKey, {
						action: "set-pinned-account",
						uid
					});
					if (mounted.current && result?.state === "ok") {
						setNotice({
							text: uid === null ? t("pinCleared") : t("pinUpdated", { label: labelOf(status, uid) }),
							kind: "ok"
						});
						await refresh();
					}
				} finally {
					if (mounted.current) setBusyKey(void 0);
				}
			};
			/** Clear cooldowns for one account or the whole pool. */
			const clearCooldowns = async (uid) => {
				if (status === void 0) return;
				setBusyKey(`unpark-${uid ?? "all"}`);
				try {
					const result = await sendControl(status.regions[0]?.controlPath ?? "", status.controlKey, {
						action: "clear-cooldown",
						...uid === void 0 ? {} : { uid }
					});
					if (mounted.current && result?.state === "ok") {
						setNotice({
							text: t("unparkSucceeded"),
							kind: "ok"
						});
						await refresh();
					}
				} finally {
					if (mounted.current) setBusyKey(void 0);
				}
			};
			/**
			* Hide or show one model.
			*
			* Posts to the region's own control path — the two regions share model ids, so
			* a model toggle must land on the roster it was listed under.
			*/
			const toggleModel = async (region, modelId, visible) => {
				if (status === void 0) return;
				setBusyKey(`model-${modelId}`);
				try {
					const result = await sendControl(region.controlPath, status.controlKey, {
						action: "set-model-visible",
						region: region.region,
						modelId,
						visible
					});
					await refresh();
					if (mounted.current && (result === void 0 || result.state !== "ok")) setNotice({
						text: t("actionFailed", {
							action: t("hideModelFailed"),
							reason: result?.reason ?? t("working")
						}),
						kind: "err"
					});
				} finally {
					if (mounted.current) setBusyKey(void 0);
				}
			};
			/** Select or clear the maximum-context-window preference. */
			const toggleMaxWindow = async (enabled) => {
				if (status === void 0) return;
				setBusyKey("maxwindow");
				try {
					const result = await sendControl(status.regions[0]?.controlPath ?? "", status.controlKey, {
						action: "set-maximum-context-window",
						enabled
					});
					await refresh();
					if (mounted.current && (result === void 0 || result.state !== "ok")) setNotice({
						text: t("actionFailed", {
							action: t("maxWindowFailed"),
							reason: result?.reason ?? t("working")
						}),
						kind: "err"
					});
				} finally {
					if (mounted.current) setBusyKey(void 0);
				}
			};
			/** Show or hide the `WB Pro` composer quick-launch button in DSH-Go. */
			const toggleComposerButton = async (enabled) => {
				if (status === void 0) return;
				setBusyKey("composer-button");
				try {
					const result = await sendControl(status.regions[0]?.controlPath ?? "", status.controlKey, {
						action: "set-show-composer-button",
						enabled
					});
					await refresh();
					if (mounted.current) {
						if (result?.state === "ok") setNotice({
							text: t(enabled ? "composerButtonOn" : "composerButtonOff"),
							kind: "ok"
						});
						else setNotice({
							text: t("actionFailed", {
								action: t("showComposerButtonFailed"),
								reason: result?.reason ?? t("working")
							}),
							kind: "err"
						});
					}
				} finally {
					if (mounted.current) setBusyKey(void 0);
				}
			};
			if (view === "summary") return t("intro");
			const maxWindow = status?.regions[0]?.useMaximumContextWindow === true;
			const showComposerButton = status?.pool?.showComposerButton !== false;
			/**
			* How many models the maximum-window toggle actually changes, counted from the
			* roster rather than assumed: a region whose models all declare one window is
			* unaffected, and the hint must not promise a change that cannot happen.
			*/
			const windowAffected = status === void 0 ? 0 : status.regions.reduce((sum, region) => sum + region.models.filter((model) => model.multiWindow === true).length, 0);
			const tabButton = (id, label) => /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
				type: "button",
				role: "tab",
				className: "wb-tab",
				"aria-selected": tab === id,
				onClick: () => {
					setTab(id);
				},
				children: label
			});
			return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("section", {
				className: "wb-card",
				children: [
					/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
						className: "wb-header",
						children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)(WorkBuddyProIcon, {}), /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
							className: "wb-header-copy",
							children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
								className: "wb-titlerow",
								children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
									className: "wb-title",
									children: t("title")
								}), status === void 0 || status.accounts.length === 0 ? null : /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
									className: "wb-count",
									children: t("accountCount", { count: status.accounts.length })
								})]
							}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
								className: "wb-intro",
								children: t("intro")
							})]
						})]
					}),
					/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
						className: "wb-toolbar",
						children: [
							/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("button", {
								type: "button",
								className: BTN,
								disabled: busy || status === void 0,
								"data-busy": busyKey === "login-cn" ? "1" : void 0,
								onClick: () => {
									startLogin("cn");
								},
								children: [
									t("login"),
									" · ",
									t("regionCn")
								]
							}),
							/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("button", {
								type: "button",
								className: BTN,
								disabled: busy || status === void 0,
								"data-busy": busyKey === "login-global" ? "1" : void 0,
								onClick: () => {
									startLogin("global");
								},
								children: [
									t("login"),
									" · ",
									t("regionGlobal")
								]
							}),
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
								type: "button",
								className: BTN,
								disabled: status === void 0,
								"data-busy": busyKey === "refresh" ? "1" : void 0,
								onClick: () => {
									onRefresh();
								},
								children: t("refresh")
							}),
							status === void 0 || status.accounts.length === 0 || tab !== "accounts" && tab !== "credits" ? null : /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
								type: "button",
								className: `${BTN} wb-toolbar-end`,
								"aria-pressed": collapsed,
								onClick: () => {
									setCollapsed(!collapsed);
								},
								children: collapsed ? t("expand") : t("collapse")
							})
						]
					}),
					pending === void 0 ? null : /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
						className: "wb-note wb-note-busy wb-panel",
						children: [
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", { children: t("loginOpenLink") }),
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", { children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)("a", {
								href: pending.url,
								target: "_blank",
								rel: "noreferrer",
								className: "wb-link",
								children: pending.url
							}) }),
							/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
								className: "wb-row",
								children: [
									/* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
										type: "button",
										className: BTN_PRIMARY,
										disabled: busyKey === "refresh",
										"data-busy": busyKey === "refresh" ? "1" : void 0,
										onClick: () => {
											completeLogin(pending.state);
										},
										children: t("loginConfirmAction")
									}),
									/* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
										type: "button",
										className: BTN,
										onClick: () => {
											setPending(void 0);
											setNotice({
												text: t("loginCancelled"),
												kind: "warn"
											});
										},
										children: t("cancel")
									}),
									/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
										className: "wb-hint",
										children: t("loginAutoPolling")
									})
								]
							})
						]
					}),
					notice === void 0 ? null : /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
						role: "status",
						"aria-live": "polite",
						className: `wb-note wb-note-${notice.kind} wb-row`,
						children: [
							notice.text,
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", { className: "wb-spacer" }),
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
								type: "button",
								className: BTN,
								onClick: () => {
									setNotice(void 0);
								},
								children: t("dismiss")
							})
						]
					}),
					status === void 0 ? loaded ? /* @__PURE__ */ (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
						className: "wb-note wb-note-err wb-row",
						children: [
							t("statusUnavailable"),
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", { className: "wb-spacer" }),
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
								type: "button",
								className: BTN,
								onClick: () => {
									setLoaded(false);
									refresh();
								},
								children: t("retry")
							})
						]
					}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
						className: "wb-hint",
						children: t("statusUnavailableHint")
					})] }) : /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
						className: "wb-note wb-note-busy wb-row",
						children: t("statusLoading")
					}) : null,
					status === void 0 ? null : /* @__PURE__ */ (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [
						status.pool === void 0 || status.accounts.length === 0 ? null : /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
							className: "wb-pool-banner",
							children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
								className: "wb-pool-stats",
								children: [
									/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
										className: "wb-pool-stat",
										children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
											className: "wb-pool-stat-label",
											children: t("poolUsableCredits")
										}), /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
											className: "wb-pool-stat-val",
											children: [status.pool.summary.unlimitedAccounts > 0 ? `${status.pool.summary.usableCredits} + ∞` : status.pool.summary.usableCredits, status.pool.summary.lockedCredits > 0 ? ` (${t("poolLockedCredits", { count: status.pool.summary.lockedCredits })})` : ""]
										})]
									}),
									/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
										className: "wb-pool-stat",
										children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
											className: "wb-pool-stat-label",
											children: t("poolReady")
										}), /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
											className: "wb-pool-stat-val",
											children: [
												status.pool.summary.readyAccounts,
												" / ",
												status.pool.summary.totalAccounts
											]
										})]
									}),
									status.pool.summary.soonestExpiryMs === void 0 ? null : /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
										className: "wb-pool-stat",
										children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
											className: "wb-pool-stat-label",
											children: t("poolNextExpiry")
										}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
											className: "wb-pool-stat-val",
											children: formatShortDate(status.pool.summary.soonestExpiryMs)
										})]
									}),
									status.pool.lastServed === void 0 ? null : /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
										className: "wb-pool-stat",
										children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
											className: "wb-pool-stat-label",
											children: t("poolLastActive")
										}), /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
											className: "wb-pool-stat-val",
											children: [
												status.pool.lastServed.label,
												" · ",
												status.pool.lastServed.modelId
											]
										})]
									})
								]
							}), /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
								className: "wb-pool-controls",
								children: [
									/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("label", {
										className: "wb-control-field",
										children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", { children: t("poolStrategyLabel") }), /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("select", {
											className: "wb-select",
											value: status.pool.strategy,
											disabled: busyKey === "strategy",
											onChange: (event) => {
												changeStrategy(event.target.value);
											},
											children: [
												/* @__PURE__ */ (0, react_jsx_runtime.jsx)("option", {
													value: "expire-first",
													children: t("strategyExpireFirst")
												}),
												/* @__PURE__ */ (0, react_jsx_runtime.jsx)("option", {
													value: "sequential",
													children: t("strategySequential")
												}),
												/* @__PURE__ */ (0, react_jsx_runtime.jsx)("option", {
													value: "most-credits",
													children: t("strategyMostCredits")
												}),
												/* @__PURE__ */ (0, react_jsx_runtime.jsx)("option", {
													value: "round-robin",
													children: t("strategyRoundRobin")
												})
											]
										})]
									}),
									/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("label", {
										className: "wb-control-field",
										children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", { children: t("poolActiveAccountLabel") }), /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("select", {
											className: "wb-select",
											value: status.pool.pinnedUid ?? "",
											disabled: busyKey?.startsWith("pin-") === true,
											onChange: (event) => {
												changePinned(event.target.value === "" ? null : event.target.value);
											},
											children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("option", {
												value: "",
												children: t("poolAutoOption")
											}), status.accounts.filter((a) => a.enabled).map((acc) => /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("option", {
												value: acc.uid,
												children: [
													acc.label,
													" (",
													acc.uid.slice(0, 8),
													")"
												]
											}, acc.uid))]
										})]
									}),
									status.pool.summary.soonestRecoveryMs === void 0 ? null : /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
										type: "button",
										className: `${BTN_SM} wb-pool-unpark`,
										disabled: busyKey === "unpark-all",
										onClick: () => {
											clearCooldowns();
										},
										children: t("unparkAll")
									})
								]
							})]
						}),
						/* @__PURE__ */ (0, react_jsx_runtime.jsx)(SettingSwitchRow, {
							label: t("showComposerButton"),
							hint: showComposerButton ? t("showComposerButtonHintOn") : t("showComposerButtonHintOff"),
							checked: showComposerButton,
							disabled: busyKey === "composer-button",
							onToggle: () => {
								toggleComposerButton(!showComposerButton);
							}
						}),
						/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
							role: "tablist",
							className: "wb-tabbar",
							children: [
								tabButton("accounts", t("tabAccounts")),
								tabButton("models", t("tabModels")),
								tabButton("credits", t("tabCredits"))
							]
						}),
						tab === "accounts" ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
							className: "wb-panel",
							children: status.accounts.length === 0 ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
								className: "wb-note",
								children: t("creditsNone")
							}) : /* @__PURE__ */ (0, react_jsx_runtime.jsx)(AccountCards, {
								accounts: status.accounts,
								t,
								busy,
								busyKey,
								confirmingUid,
								collapsed,
								onAskLogout: setConfirmingUid,
								onCancelLogout: () => {
									setConfirmingUid(void 0);
								},
								onToggle: (uid, enabled) => runAccountAction({
									action: "set-account-enabled",
									uid,
									enabled
								}, labelOf(status, uid)),
								onLogout: (uid) => runAccountAction({
									action: "logout",
									uid
								}, labelOf(status, uid)),
								onPin: (uid, pinned) => changePinned(pinned ? uid : null),
								onUnpark: (uid) => clearCooldowns(uid)
							})
						}) : null,
						tab === "models" ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
							className: "wb-panel",
							children: status.regions.map((region) => /* @__PURE__ */ (0, react_jsx_runtime.jsx)(RegionBlock, {
								region,
								t,
								busy,
								busyKey,
								maxWindow,
								windowAffected,
								onToggleMaxWindow: toggleMaxWindow,
								onToggleModel: (modelId, visible) => toggleModel(region, modelId, visible),
								onLogin: () => {
									startLogin(region.region);
								}
							}, region.region))
						}) : null,
						tab === "credits" ? /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
							className: "wb-panel",
							children: [
								/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
									className: "wb-row",
									children: [
										/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
											className: "wb-label",
											children: t("creditsHeading")
										}),
										/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
											className: "wb-muted",
											children: t("accountCount", { count: status.accounts.length })
										}),
										/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", { className: "wb-spacer" }),
										/* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
											type: "button",
											className: BTN,
											disabled: status.accounts.length === 0 || creditsBusy.size > 0 || busyKey === "credits-all",
											onClick: () => {
												queryAllCredits();
											},
											children: t("creditsRefreshAll")
										})
									]
								}),
								status.accounts.length === 0 ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
									className: "wb-note",
									children: t("creditsNone")
								}) : /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
									className: "wb-hint",
									children: t("creditsAutoIntro")
								}),
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
									className: collapsed ? "wb-acct-cards wb-acct-cards-collapsed" : "wb-acct-cards",
									children: status.accounts.map((account) => {
										const cached = credits[account.uid] ?? (account.credits === void 0 ? void 0 : {
											total: account.credits.total,
											...account.credits.unlimited === true ? { unlimited: true } : {},
											accounts: account.credits.packs
										});
										return /* @__PURE__ */ (0, react_jsx_runtime.jsx)(CreditCard, {
											account,
											t,
											credits: cached,
											error: creditsError[account.uid],
											busy: creditsBusy.has(account.uid) || busyKey === "credits-all",
											onQuery: () => {
												queryCredits(account.uid);
											}
										}, account.uid);
									})
								})
							]
						}) : null
					] })
				]
			});
		}
		/** One account's label, for an action's success message. */
		function labelOf(status, uid) {
			return status.accounts.find((account) => account.uid === uid)?.label ?? uid.slice(0, 8);
		}
		/**
		* The account list, as a grid of cards.
		*
		* Cards rather than a table. A table needs a header row to say what each column
		* is, and that header plus its separator sat directly under the tab strip's own
		* border — two rules stacked, which read as clutter. A card carries its own
		* context instead: the uid, state and token lifetime sit under the name they
		* describe, so no header is needed at all.
		*
		* The grid is `auto-fill` with a minimum width (in the stylesheet), so a narrow
		* settings panel drops to one column rather than squeezing two.
		*/
		function healthLabel(health, t) {
			switch (health) {
				case "ready": return {
					text: t("healthReady"),
					cls: "wb-pill wb-pill-ready"
				};
				case "low": return {
					text: t("healthLow"),
					cls: "wb-pill wb-pill-low"
				};
				case "empty": return {
					text: t("healthEmpty"),
					cls: "wb-pill wb-pill-empty"
				};
				case "cooling": return {
					text: t("healthCooling"),
					cls: "wb-pill wb-pill-cooling"
				};
				case "restricted": return {
					text: t("healthRestricted"),
					cls: "wb-pill wb-pill-restricted"
				};
				case "session_dead": return {
					text: t("healthSessionDead"),
					cls: "wb-pill wb-pill-dead"
				};
				case "disabled": return {
					text: t("healthDisabled"),
					cls: "wb-pill wb-pill-empty"
				};
			}
		}
		function formatShortDate(ms) {
			const d = new Date(ms);
			return `${[
				"Jan",
				"Feb",
				"Mar",
				"Apr",
				"May",
				"Jun",
				"Jul",
				"Aug",
				"Sep",
				"Oct",
				"Nov",
				"Dec"
			][d.getMonth()]} ${d.getDate()}`;
		}
		function formatCooldownWait(untilMs) {
			const mins = Math.max(1, Math.ceil((untilMs - Date.now()) / 6e4));
			if (mins < 60) return `${mins}m`;
			return `${Math.floor(mins / 60)}h ${String(mins % 60).padStart(2, "0")}m`;
		}
		function AccountCards({ accounts, t, busy, busyKey, confirmingUid, collapsed, onAskLogout, onCancelLogout, onToggle, onLogout, onPin, onUnpark }) {
			return /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
				className: collapsed ? "wb-acct-cards wb-acct-cards-collapsed" : "wb-acct-cards",
				children: accounts.map((account) => {
					const confirming = confirmingUid === account.uid;
					const expiry = expiryOf(account, t);
					const health = account.health !== void 0 ? healthLabel(account.health, t) : void 0;
					const activeCd = account.cooldowns?.find((cd) => cd.untilMs > Date.now());
					return /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
						className: "wb-acct-card",
						children: confirming ? /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
							className: "wb-confirm",
							children: [
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
									className: "wb-label",
									children: t("logoutConfirmTitle", { label: account.label })
								}),
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
									className: "wb-muted",
									children: t("logoutConfirmBody")
								}),
								/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
									className: "wb-confirm-actions",
									children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
										type: "button",
										className: BTN,
										onClick: onCancelLogout,
										children: t("cancel")
									}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
										type: "button",
										className: BTN_DANGER,
										disabled: busy,
										"data-busy": busyKey === `logout-${account.uid}` ? "1" : void 0,
										onClick: () => {
											onLogout(account.uid);
										},
										children: t("logoutConfirmAction")
									})]
								})
							]
						}) : /* @__PURE__ */ (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
							className: "wb-acct-main",
							children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
								className: "wb-acct-top",
								children: [
									/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
										className: "wb-acct-name",
										title: account.label,
										children: account.label
									}),
									/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
										className: "wb-badge",
										children: account.region === "cn" ? t("regionCn") : t("regionGlobal")
									}),
									health === void 0 ? null : /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
										className: health.cls,
										children: health.text
									}),
									account.isPinned === true ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
										className: "wb-pill wb-pill-pin",
										children: t("pinnedTag")
									}) : null,
									account.isLastServed === true ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
										className: "wb-pill wb-pill-ready",
										children: t("activeTag")
									}) : null
								]
							}), /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
								className: "wb-acct-meta",
								children: [
									/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
										className: "wb-acct-uid",
										children: account.uid.slice(0, 8)
									}),
									account.credits === void 0 ? null : /* @__PURE__ */ (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
										className: "wb-acct-sep",
										children: "·"
									}), /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", { children: [account.credits.unlimited === true ? t("creditsUnlimited") : `${account.credits.total} ${t("creditsUnit")}`, account.credits.soonestExpiryMs !== void 0 ? ` (${t("packExpires", { date: formatShortDate(account.credits.soonestExpiryMs) })})` : ""] })] }),
									activeCd === void 0 ? null : /* @__PURE__ */ (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
										className: "wb-acct-sep",
										children: "·"
									}), /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
										className: "wb-tag-warn",
										children: [
											activeCd.kind,
											"/",
											activeCd.scope,
											" ",
											formatCooldownWait(activeCd.untilMs)
										]
									})] }),
									/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
										className: "wb-acct-sep",
										children: "·"
									}),
									/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
										className: `wb-acct-exp ${expiry.warn ? "wb-tag-warn" : ""}`,
										children: expiry.text
									})
								]
							})]
						}), /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
							className: "wb-acct-actions",
							children: [
								activeCd === void 0 ? null : /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
									type: "button",
									className: BTN_SM,
									disabled: busy || busyKey === `unpark-${account.uid}`,
									onClick: () => {
										onUnpark(account.uid);
									},
									children: t("unpark")
								}),
								!account.enabled ? null : /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
									type: "button",
									className: BTN_SM,
									disabled: busy || busyKey === `pin-${account.uid}`,
									onClick: () => {
										onPin(account.uid, account.isPinned !== true);
									},
									children: account.isPinned === true ? t("unpin") : t("pin")
								}),
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
									type: "button",
									className: BTN_SM,
									disabled: busy,
									"data-busy": busyKey === `set-account-enabled-${account.uid}` ? "1" : void 0,
									onClick: () => {
										onToggle(account.uid, !account.enabled);
									},
									children: account.enabled ? t("disable") : t("enable")
								}),
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
									type: "button",
									className: BTN_SM,
									disabled: busy,
									onClick: () => {
										onAskLogout(account.uid);
									},
									children: t("logout")
								})
							]
						})] })
					}, account.uid);
				})
			});
		}
		/**
		* How long this account's access token lasts, as text.
		*
		* The status document has always carried `expiresAtMs` and the card never showed
		* it, so a token about to lapse was invisible until the next request failed.
		* Days only past 48 hours, so a nine-hour token is not reported as "0 days".
		*/
		function expiryOf(account, t) {
			const left = account.expiresAtMs - Date.now();
			if (left <= 0) return {
				text: t("tokenExpired"),
				warn: true
			};
			const minutes = Math.floor(left / 6e4);
			if (minutes < 60) return {
				text: t("tokenRefreshesInMinutes", { minutes }),
				warn: minutes < 5
			};
			const hours = Math.floor(minutes / 60);
			if (hours < 48) return {
				text: t("tokenRefreshesIn", { hours }),
				warn: false
			};
			return {
				text: t("tokenRefreshesInDays", { days: Math.floor(hours / 24) }),
				warn: false
			};
		}
		/**
		* One region's block: its models, and the maximum-window switch where it applies.
		*
		* No collapse behaviour. Collapsing exists to make a long *list of accounts*
		* scannable; a model roster is exactly the content this tab is opened for, so
		* hiding parts of it would leave the tab with nothing to do.
		*/
		function RegionBlock({ region, t, busy, busyKey, maxWindow, windowAffected, onToggleMaxWindow, onToggleModel, onLogin }) {
			const hidden = new Set(region.hiddenModels);
			const affects = region.models.filter((model) => model.multiWindow === true).length;
			return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
				className: "wb-panel",
				children: [
					/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
						className: "wb-region-head",
						children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
							className: "wb-region-title",
							children: region.label
						}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
							className: region.signedIn ? "wb-ok" : "wb-muted",
							children: region.signedIn ? t("signedInWithModels", { count: region.models.length }) : t("signedOut")
						})]
					}),
					region.signedIn ? null : /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
						className: "wb-row",
						children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
							className: "wb-note",
							children: t("noAccountsInRegion")
						}), /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("button", {
							type: "button",
							className: BTN,
							disabled: busy,
							onClick: onLogin,
							children: [
								t("login"),
								" · ",
								region.region === "cn" ? t("regionCn") : t("regionGlobal")
							]
						})]
					}),
					!region.signedIn || affects === 0 ? null : /* @__PURE__ */ (0, react_jsx_runtime.jsx)(SettingSwitchRow, {
						label: t("useMaximumContextWindow"),
						hint: maxWindow ? t("maxWindowHintOn", { count: windowAffected }) : t("maxWindowHintOff", { count: windowAffected }),
						checked: maxWindow,
						disabled: busyKey === "maxwindow",
						onToggle: () => {
							onToggleMaxWindow(!maxWindow);
						}
					}),
					region.signedIn && region.models.length > 0 ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)(react_jsx_runtime.Fragment, { children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
						className: "wb-grid",
						children: region.models.map((model) => /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("label", {
							className: "wb-mrow",
							children: [
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("input", {
									type: "checkbox",
									checked: !hidden.has(model.id),
									onChange: () => onToggleModel(model.id, hidden.has(model.id))
								}),
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
									className: "wb-mname",
									style: hidden.has(model.id) ? { opacity: .45 } : void 0,
									children: model.name
								}),
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
									className: maxWindow && model.multiWindow === true ? "wb-ctx wb-ctx-up" : "wb-ctx",
									children: formatContext(model.contextWindow)
								})
							]
						}, model.id))
					}) }) : null
				]
			});
		}
		/**
		* One account's credit balance, in the same card shape as the accounts tab.
		*
		* The right slot carries whatever this card's state calls for — a button before
		* the first check, then the number itself, which is also the button that checks
		* again. One slot, one element: an earlier layout showed a value and a "check
		* again" button side by side, which said the same thing twice.
		*
		* **Collapsing does not change the slot.** A previous version swapped the number
		* for a plain button when collapsed, which left the fetched balance with nowhere
		* to appear: pressing the button looked like it had done nothing at all. What
		* collapse hides is the second, descriptive line, never the result.
		*/
		function CreditCard({ account, t, credits, error, busy, onQuery }) {
			const expiry = expiryOf(account, t);
			const slot = creditSlot(busy, error, credits);
			let body;
			if (slot.kind === "loading") body = /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
				type: "button",
				className: BTN,
				disabled: true,
				"data-busy": "1",
				children: t("creditsLoading")
			});
			else if (slot.kind === "retry") body = /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
				type: "button",
				className: BTN,
				onClick: onQuery,
				children: t("retry")
			});
			else if (slot.kind === "query") body = /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
				type: "button",
				className: BTN,
				onClick: onQuery,
				children: t("queryCredits")
			});
			else if (slot.kind === "unlimited") body = /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
				type: "button",
				className: "wb-credit-value",
				title: t("requeryCredits"),
				onClick: onQuery,
				children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
					className: "wb-credit-unlimited",
					children: t("creditsUnlimited")
				})
			});
			else body = /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("button", {
				type: "button",
				className: "wb-credit-value",
				title: t("requeryCredits"),
				onClick: onQuery,
				children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
					className: "wb-credit-num",
					children: slot.total
				}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
					className: "wb-credit-unit",
					children: t("creditsUnit")
				})]
			});
			return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
				className: error === void 0 ? "wb-credit-card" : "wb-credit-card wb-credit-card-err",
				children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
					className: "wb-credit-main",
					children: [
						/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
							className: "wb-credit-top",
							children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
								className: "wb-credit-name",
								title: account.label,
								children: account.label
							}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
								className: "wb-badge",
								children: account.region === "cn" ? t("regionCn") : t("regionGlobal")
							})]
						}),
						/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
							className: "wb-credit-meta",
							children: [
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
									className: "wb-acct-uid",
									children: account.uid.slice(0, 8)
								}),
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
									className: "wb-acct-sep",
									children: "·"
								}),
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
									className: account.enabled ? void 0 : "wb-tag-off",
									children: account.enabled ? t("enabledTag") : t("disabledTag")
								}),
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
									className: "wb-acct-sep",
									children: "·"
								}),
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
									className: `wb-acct-exp ${expiry.warn ? "wb-tag-warn" : ""}`,
									children: expiry.text
								}),
								error === void 0 ? null : /* @__PURE__ */ (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
									className: "wb-acct-sep",
									children: "·"
								}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
									className: "wb-tag-off",
									children: t("creditsError", { reason: error })
								})] })
							]
						}),
						credits !== void 0 && credits.accounts.length > 0 ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
							className: "wb-pack-list",
							children: credits.accounts.map((pack, idx) => /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
								className: "wb-pack-row",
								children: [
									pack.packageName,
									": ",
									pack.unlimited === true ? t("creditsUnlimited") : `${pack.remain}/${pack.size}`,
									pack.expiresAtMs !== void 0 ? ` · ${t("packExpires", { date: formatShortDate(pack.expiresAtMs) })}` : ""
								]
							}, `${pack.packageName}-${idx}`))
						}) : null
					]
				}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
					className: "wb-credit-slot",
					children: body
				})]
			});
		}
		/** Render a token count compactly: 1,000,000 → `1M`, 192,000 → `192K`. */
		function formatContext(tokens) {
			if (tokens >= 1e6) return `${Number((tokens / 1e6).toFixed(1))}M`;
			return `${Math.round(tokens / 1e3)}K`;
		}
		//#endregion
		//#region src/client/WorkBuddyProbeControl.tsx
		/**
		* Per-model reasoning-level detection beside the composer's model selector.
		*
		* The reasoning-level gap this control closes: the upstream no longer declares
		* `supportedEfforts` for most models, so the picker shows no level chooser for
		* them. A user-authorized probe records which spellings the upstream accepts,
		* and once recorded the adapter exposes those levels in the dropdown. This
		* control is the *trigger* — the levels themselves appear in the model picker,
		* never here.
		*
		* One icon, annotated with a static label and a tooltip. It shows only when the
		* selected model belongs to this plugin and is an undeclared, reasoning-capable
		* row — every other selection renders nothing, which is what keeps the icon off
		* non-WorkBuddy models.
		*
		* @module dsh-workbuddy-oauth/client/WorkBuddyProbeControl
		*/
		/** How often the control re-checks state while the window is focused. */
		const RECONCILE_MS = 6e4;
		const wrapperStyle = {
			display: "inline-flex",
			position: "relative",
			alignItems: "center",
			transform: "translateY(2px)",
			marginRight: -8
		};
		const buttonStyle = {
			display: "inline-flex",
			alignItems: "center",
			justifyContent: "center",
			gap: 2,
			height: 30,
			padding: "0 6px",
			border: 0,
			borderRadius: 8,
			background: "transparent",
			color: "var(--dsw-alias-label-secondary)",
			font: "inherit",
			whiteSpace: "nowrap",
			cursor: "pointer"
		};
		const labelStyle = {
			fontSize: 11,
			lineHeight: "16px",
			color: "var(--dsw-alias-label-tertiary)"
		};
		const tooltipStyle = {
			position: "absolute",
			left: "50%",
			bottom: "calc(100% + 8px)",
			zIndex: 1e3,
			transform: "translateX(-50%)",
			padding: "4px 8px",
			borderRadius: 6,
			background: "var(--dsw-specific-tip, #1f2329)",
			boxShadow: "var(--dsw-shadow-lv2)",
			color: "var(--dsw-alias-label-primary, #fff)",
			fontSize: 12,
			lineHeight: "18px",
			whiteSpace: "nowrap",
			pointerEvents: "none"
		};
		const confirmStyle = {
			position: "absolute",
			right: 0,
			bottom: "calc(100% + 8px)",
			zIndex: 1001,
			display: "flex",
			flexDirection: "column",
			gap: 8,
			width: 260,
			padding: "10px 12px",
			border: "1px solid var(--dsw-alias-border-l2)",
			borderRadius: 8,
			background: "var(--dsw-alias-bg-layer-1, #fff)",
			boxShadow: "var(--dsw-shadow-lv2)",
			color: "var(--dsw-alias-label-primary)",
			fontSize: 12,
			lineHeight: "18px"
		};
		const confirmRowStyle = {
			display: "flex",
			justifyContent: "flex-end",
			gap: 8
		};
		const confirmButtonStyle = {
			padding: "3px 10px",
			border: "1px solid var(--dsw-alias-border-l2)",
			borderRadius: 6,
			background: "transparent",
			color: "inherit",
			font: "inherit",
			fontSize: 12,
			cursor: "pointer"
		};
		const primaryButtonStyle = {
			...confirmButtonStyle,
			border: "1px solid var(--dsw-alias-button-primary-fill)",
			background: "var(--dsw-alias-button-primary-fill)",
			color: "var(--dsw-alias-label-primary-foreground)"
		};
		const noteStyle = {
			position: "absolute",
			right: 0,
			bottom: "calc(100% + 8px)",
			zIndex: 1001,
			display: "flex",
			alignItems: "center",
			gap: 12,
			padding: "6px 10px",
			border: "1px solid var(--dsw-alias-border-l2)",
			borderRadius: 8,
			background: "var(--dsw-alias-bg-layer-1)",
			boxShadow: "var(--dsw-shadow-lv2)",
			color: "var(--dsw-alias-label-primary)",
			fontSize: 12,
			lineHeight: "18px",
			whiteSpace: "nowrap"
		};
		/** Whether a model id is in the region's probe-candidate list. */
		function isCandidate(region, model) {
			return region.probeCandidates.includes(model);
		}
		/** The recorded observation for a model, or `undefined`. */
		function resultFor(region, model) {
			return region.probeResults.find((result) => result.id === model);
		}
		/**
		* The model-selection snapshot read through `useSyncExternalStore`. The
		* directory's store is the same uSES-shaped object connect reads, so this
		* control can stay model-agnostic about where the selection comes from.
		*/
		function useSelection(directory) {
			const subscribe = (0, react.useCallback)((listener) => directory.subscribe(listener), [directory]);
			const snapshot = (0, react.useCallback)(() => directory.getSnapshot(), [directory]);
			return (0, react.useSyncExternalStore)(subscribe, snapshot, snapshot).current;
		}
		/**
		* The per-model control. Mounted with a `key` so a selection change remounts it
		* and clears any open bubble.
		*/
		function WorkBuddyProbeControl({ directory, t }) {
			const selection = useSelection(directory);
			const [status, setStatus] = (0, react.useState)();
			const [busy, setBusy] = (0, react.useState)(false);
			const [confirming, setConfirming] = (0, react.useState)(false);
			const [tooltipVisible, setTooltipVisible] = (0, react.useState)(false);
			const [note, setNote] = (0, react.useState)();
			const [failed, setFailed] = (0, react.useState)(false);
			const inFlight = (0, react.useRef)(false);
			const mounted = (0, react.useRef)(false);
			const readSeq = (0, react.useRef)(0);
			const tooltipId = (0, react.useId)();
			const refresh = (0, react.useCallback)(async (signal) => {
				const seq = ++readSeq.current;
				const value = await readStatus(signal);
				if (mounted.current && !signal?.aborted && seq === readSeq.current && value !== void 0) setStatus(value);
			}, []);
			(0, react.useEffect)(() => {
				mounted.current = true;
				const controller = new AbortController();
				refresh(controller.signal);
				const timer = window.setInterval(() => {
					refresh(controller.signal);
				}, RECONCILE_MS);
				window.addEventListener("focus", () => {
					refresh(controller.signal);
				});
				return () => {
					mounted.current = false;
					controller.abort();
					window.clearInterval(timer);
					window.removeEventListener("focus", () => {
						refresh(controller.signal);
					});
				};
			}, [refresh]);
			if (selection === null || status === void 0) return null;
			const region = regionOfProvider(status, selection.provider);
			if (region === void 0) return null;
			const model = selection.model;
			const result = resultFor(region, model);
			if (!(isCandidate(region, model) || result !== void 0)) return null;
			const detect = async () => {
				if (inFlight.current || region.probeRunning) return;
				inFlight.current = true;
				setNote(void 0);
				setConfirming(false);
				setBusy(true);
				setFailed(false);
				try {
					const outcome = await sendControl(region.controlPath, status.controlKey, {
						action: "probe",
						model
					});
					if (outcome === void 0 || outcome.state !== "ok") {
						if (mounted.current) setFailed(true);
						return;
					}
					await refresh();
					const fresh = resultFor(region, model);
					if (fresh !== void 0 && mounted.current) setNote(fresh);
				} catch {
					if (mounted.current) setFailed(true);
				} finally {
					inFlight.current = false;
					if (mounted.current) setBusy(false);
				}
			};
			const text = busy ? t("probeTooltipRunning", { model }) : result !== void 0 && result.validation === "validating" && result.efforts.length > 0 ? t("probeTooltipVerified", { levels: result.efforts.join(" / ") }) : failed ? t("probeTooltipRetry") : t("probeTooltipIdle", { model });
			const showTooltip = tooltipVisible && !confirming && note === void 0;
			return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
				style: wrapperStyle,
				onMouseEnter: () => {
					setTooltipVisible(true);
				},
				onMouseLeave: () => {
					setTooltipVisible(false);
				},
				children: [
					/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("button", {
						type: "button",
						"aria-label": text,
						"aria-describedby": showTooltip ? tooltipId : void 0,
						"aria-busy": busy,
						"aria-expanded": confirming,
						disabled: busy || region.probeRunning,
						onClick: () => {
							setConfirming(true);
						},
						onFocus: () => {
							setTooltipVisible(true);
						},
						onBlur: () => {
							setTooltipVisible(false);
						},
						style: {
							...buttonStyle,
							opacity: (busy || region.probeRunning) && !confirming ? .6 : 1
						},
						children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("svg", {
							width: "16",
							height: "16",
							viewBox: "0 0 24 24",
							fill: "none",
							stroke: "currentColor",
							strokeWidth: "1.6",
							"aria-hidden": "true",
							focusable: "false",
							children: [
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("circle", {
									cx: "12",
									cy: "12",
									r: "9"
								}),
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("circle", {
									cx: "12",
									cy: "12",
									r: "4"
								}),
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("path", { d: "M12 12 20 4" }),
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("circle", {
									cx: "12",
									cy: "12",
									r: "1"
								})
							]
						}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
							style: labelStyle,
							children: t("probeLabel")
						})]
					}),
					showTooltip && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
						id: tooltipId,
						role: "tooltip",
						style: tooltipStyle,
						children: text
					}),
					confirming && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
						style: confirmStyle,
						children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", { children: t("probeConfirmBody") }), /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
							style: confirmRowStyle,
							children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
								type: "button",
								style: confirmButtonStyle,
								onClick: () => {
									setConfirming(false);
								},
								children: t("cancel")
							}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
								type: "button",
								style: primaryButtonStyle,
								onClick: () => {
									detect();
								},
								children: t("probeConfirmAction")
							})]
						})]
					}),
					note === void 0 ? null : /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
						role: "status",
						"aria-live": "polite",
						style: noteStyle,
						children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", { children: note.validation === "validating" && note.efforts.length > 0 ? t("probeNoteVerified", { levels: note.efforts.join(" / ") }) : t("probeNoteFailed") }), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
							type: "button",
							style: confirmButtonStyle,
							onClick: () => {
								setNote(void 0);
							},
							children: t("probeDismiss")
						})]
					})
				]
			});
		}
		//#endregion
		//#region src/client/styles.ts
		/**
		* The settings card's stylesheet, injected at runtime.
		*
		* ## Why CSS lives in a TypeScript string
		*
		* The client half ships as ONE `lib/client.js`, registered through
		* `__ModuleLoader__.load`. A `.css` file beside it would never load: nothing
		* fetches it. And a CSS *import* is silently dropped by this build — measured,
		* `tsdown` emitted neither a sidecar nor an inline copy and the bundle's byte
		* size did not change, which is the worst possible failure because it looks
		* like success. So the rules are a string that the bundle carries and installs
		* itself.
		*
		* ## Responsive architecture
		*
		* Uses CSS Container Queries (`container-type: inline-size`) on `.wb-card` so
		* the layout adapts smoothly to the card's actual rendered width — whether
		* viewed inside a narrow phone WebView (320–420px), a DSH Desktop settings
		* drawer, a tablet split-view, or a widescreen desktop browser.
		*
		* @module dsh-workbuddy-oauth/client/styles
		*/
		/**
		* Card stylesheet.
		*
		* Class names are prefixed `wb-` so nothing here can collide with a host class
		* or another plugin's — the host's own sheets are not scoped against us.
		*/
		const CSS = `
/* ============================================================
   Root card container & box-sizing guard
   ============================================================ */
.wb-card {
  box-sizing: border-box;
  width: 100%;
  max-width: 100%;
  overflow: hidden;
  container-type: inline-size;
  container-name: wbcard;
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 14px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 10px;
  background: var(--dsw-alias-bg-layer-1);
}
.wb-card *, .wb-card *::before, .wb-card *::after {
  box-sizing: border-box;
}

/* ============================================================
   Buttons — mirrors the host's Button.module.css
   ============================================================ */
.wb-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  min-height: 30px;
  padding: 4px 10px;
  border: 0.5px solid var(--dsw-alias-border-l3);
  border-radius: var(--dsw-radius-sm, 8px);
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-size: 12px;
  line-height: 18px;
  white-space: nowrap;
  cursor: pointer;
  transition: background-color 120ms ease, border-color 120ms ease, opacity 120ms ease;
}
.wb-btn:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
.wb-btn:active:not(:disabled) { background: var(--dsw-alias-interactive-bg-active); }
.wb-btn:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
.wb-btn:disabled { cursor: not-allowed; opacity: 0.4; }

/* Compact action button variant inside dense cards. */
.wb-btn-sm {
  min-height: 30px !important;
  height: auto !important;
  min-width: 0 !important;
  padding: 4px 10px !important;
  font-size: 11px;
  line-height: 16px;
}

/* Filled variant: reserved for an irreversible action worth emphasising. */
.wb-btn-primary {
  border-color: var(--dsw-alias-button-primary-fill);
  background: var(--dsw-alias-button-primary-fill);
  color: var(--dsw-alias-label-primary-foreground);
}
.wb-btn-primary:hover:not(:disabled) {
  background: var(--dsw-alias-button-primary-hover);
  border-color: var(--dsw-alias-button-primary-hover);
}
.wb-btn-primary:active:not(:disabled) { background: var(--dsw-alias-button-primary-hover); }

/* Destructive fill for the final sign-out confirmation. */
.wb-btn-danger {
  border-color: var(--dsw-alias-state-error-primary);
  background: var(--dsw-alias-state-error-primary);
  color: #fff;
}
.wb-btn-danger:hover:not(:disabled) {
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 85%, #fff);
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 85%, #fff);
}

/* ============================================================
   Header & brand icon
   ============================================================ */
.wb-header {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}
.wb-brand-icon {
  flex: 0 0 32px;
  width: 32px;
  height: 32px;
  border-radius: 8px;
  overflow: hidden;
  display: block;
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.25);
}
.wb-header-copy {
  display: flex;
  flex-direction: column;
  gap: 2px;
  flex: 1;
  min-width: 0;
}
.wb-titlerow {
  display: flex;
  align-items: baseline;
  gap: 8px;
  flex-wrap: wrap;
}
.wb-title {
  font-size: 14px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
}
.wb-count {
  font-size: 12px;
  font-weight: 400;
  color: var(--dsw-alias-state-success-primary);
}
.wb-intro {
  font-size: 12px;
  line-height: 17px;
  color: var(--dsw-alias-label-secondary);
}

/* ============================================================
   Toolbar & Tabs
   ============================================================ */
.wb-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.wb-toolbar {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.wb-toolbar-end {
  margin-left: 0;
}
@container wbcard (min-width: 520px) {
  .wb-toolbar-end {
    margin-left: auto;
  }
}

.wb-tabbar {
  display: flex;
  gap: 4px;
  border-bottom: 1px solid var(--dsw-alias-border-l2);
  overflow-x: auto;
  scrollbar-width: none;
}
.wb-tabbar::-webkit-scrollbar { display: none; }
.wb-tab {
  flex: 0 0 auto;
  min-height: 34px;
  padding: 6px 12px;
  border: 0;
  border-bottom: 2px solid transparent;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  font-size: 12px;
  white-space: nowrap;
  cursor: pointer;
  transition: background-color 120ms ease, color 120ms ease;
}
.wb-tab:hover:not([aria-selected='true']) { background: var(--dsw-alias-interactive-bg-hover); }
.wb-tab:active:not([aria-selected='true']) { background: var(--dsw-alias-interactive-bg-active); }
.wb-tab:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: -2px; }
.wb-tab[aria-selected='true'] {
  border-bottom-color: var(--dsw-alias-brand-primary);
  color: var(--dsw-alias-label-primary);
  font-weight: 600;
}

.wb-panel { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.wb-spacer { flex: 1; }
.wb-muted { font-size: 12px; color: var(--dsw-alias-label-tertiary); }
.wb-label { font-size: 12px; font-weight: 500; color: var(--dsw-alias-label-primary); }
.wb-ok { font-size: 12px; color: var(--dsw-alias-state-success-primary); }
.wb-hint { font-size: 11px; line-height: 15px; color: var(--dsw-alias-label-tertiary); }
.wb-link { color: var(--dsw-alias-brand-primary); font-size: 12px; word-break: break-all; }

.wb-region-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 6px 8px;
  padding: 2px 0;
}
.wb-region-title { font-size: 13px; font-weight: 600; color: var(--dsw-alias-label-primary); }

/* ============================================================
   Notices — colour carries the outcome
   ============================================================ */
.wb-note {
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
  padding: 8px 10px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 8px;
  background: var(--dsw-alias-bg-layer-2);
  overflow-wrap: anywhere;
}
.wb-note-ok {
  border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 45%, var(--dsw-alias-border-l2));
  color: var(--dsw-alias-state-success-primary);
}
.wb-note-err {
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 45%, var(--dsw-alias-border-l2));
  color: var(--dsw-alias-state-error-primary);
}
.wb-note-warn {
  border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #d97706) 45%, var(--dsw-alias-border-l2));
  color: var(--dsw-alias-state-warn-primary, #d97706);
}
.wb-note-busy {
  border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 35%, var(--dsw-alias-border-l2));
}

/* ============================================================
   Custom Toggle Switch & Setting Row (immune to mobile checkbox sizing)
   ============================================================ */
.wb-setting-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 12px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 8px;
  background: var(--dsw-alias-bg-layer-2);
  min-width: 0;
}
.wb-setting-copy {
  display: flex;
  flex-direction: column;
  gap: 2px;
  flex: 1;
  min-width: 0;
}
.wb-switch {
  position: relative;
  flex: 0 0 38px;
  width: 38px !important;
  height: 22px !important;
  min-width: 38px !important;
  min-height: 22px !important;
  max-height: 22px !important;
  padding: 0 !important;
  margin: 0 !important;
  border: 1px solid var(--dsw-alias-border-l3);
  border-radius: 999px;
  background: var(--dsw-alias-bg-layer-1);
  cursor: pointer;
  transition: background-color 150ms ease, border-color 150ms ease, opacity 120ms ease;
}
.wb-switch[aria-checked='true'] {
  background: var(--dsw-alias-brand-primary);
  border-color: var(--dsw-alias-brand-primary);
}
.wb-switch:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary);
  outline-offset: 2px;
}
.wb-switch:disabled {
  cursor: not-allowed;
  opacity: 0.45;
}
.wb-switch-thumb {
  position: absolute;
  top: 2px;
  left: 2px;
  width: 16px;
  height: 16px;
  border-radius: 50%;
  background: #fff;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.28);
  transition: transform 150ms ease;
}
.wb-switch[aria-checked='true'] .wb-switch-thumb {
  transform: translateX(16px);
}

/* ============================================================
   Accounts and credits — responsive card grid (1 col mobile, 2 cols wide)
   ============================================================ */
.wb-acct-cards {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 8px;
}
@container wbcard (min-width: 680px) {
  .wb-acct-cards { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}

.wb-acct-cards-collapsed .wb-acct-card,
.wb-acct-cards-collapsed .wb-credit-card { padding: 8px 10px; gap: 6px; }
.wb-acct-cards-collapsed .wb-acct-meta,
.wb-acct-cards-collapsed .wb-credit-meta,
.wb-acct-cards-collapsed .wb-pack-list { display: none; }

/*
 * Stacked card layout: identity + badges on row 1, metadata on row 2,
 * action buttons cleanly placed on row 3. Guarantees zero text-button
 * collisions at 320px mobile width as well as inside 2-column desktop grids.
 */
.wb-acct-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 8px;
  background: var(--dsw-alias-bg-layer-2);
  min-width: 0;
}
.wb-acct-main {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}
.wb-acct-top {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 5px 6px;
  min-width: 0;
}
.wb-acct-name {
  font-size: 13px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
  min-width: 0;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.wb-acct-meta {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 3px 6px;
  font-size: 11px;
  line-height: 16px;
  color: var(--dsw-alias-label-tertiary);
  min-width: 0;
}
.wb-acct-uid { font-family: ui-monospace, Menlo, monospace; flex: 0 0 auto; }
.wb-acct-sep { opacity: 0.5; flex: 0 0 auto; }
.wb-acct-exp { min-width: 0; }
.wb-acct-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  flex-wrap: wrap;
  gap: 6px;
  padding-top: 6px;
  border-top: 1px solid color-mix(in srgb, var(--dsw-alias-border-l2) 65%, transparent);
}
.wb-acct-cards-collapsed .wb-acct-actions {
  padding-top: 0;
  border-top: 0;
}

/* Region badge. */
.wb-badge {
  flex: 0 0 auto;
  padding: 0 6px;
  height: 18px;
  line-height: 16px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 4px;
  font-size: 10px;
  color: var(--dsw-alias-label-tertiary);
  white-space: nowrap;
}
.wb-tag-off { font-size: 11px; color: var(--dsw-alias-state-warn-primary, #d97706); flex: 0 0 auto; }
.wb-tag-warn { color: var(--dsw-alias-state-warn-primary, #d97706); flex: 0 0 auto; }

/* Destructive confirmation, filling the card it replaces the actions in. */
.wb-confirm {
  display: flex;
  flex-direction: column;
  gap: 6px;
  flex: 1;
  min-width: 0;
  padding: 8px 10px;
  border-radius: 8px;
  border: 1px solid color-mix(in srgb, var(--dsw-alias-state-error-primary) 40%, var(--dsw-alias-border-l2));
}
.wb-confirm-actions { display: flex; gap: 6px; justify-content: flex-end; flex-wrap: wrap; }

/* ============================================================
   Model grid
   ============================================================ */
.wb-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(min(100%, 210px), 1fr));
  gap: 6px 16px;
  align-items: center;
}
.wb-mrow {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  min-height: 26px;
}
.wb-mrow input[type='checkbox'] {
  flex: 0 0 16px;
  width: 16px !important;
  height: 16px !important;
  min-width: 16px !important;
  min-height: 16px !important;
  margin: 0 !important;
  padding: 0 !important;
  cursor: pointer;
  accent-color: var(--dsw-alias-brand-primary);
}
.wb-mname {
  flex: 1;
  min-width: 0;
  font-size: 12px;
  color: var(--dsw-alias-label-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.wb-ctx {
  flex: 0 0 auto;
  font-size: 12px;
  color: var(--dsw-alias-label-tertiary);
  font-variant-numeric: tabular-nums;
}
.wb-ctx-up { color: var(--dsw-alias-state-success-primary); font-weight: 600; }

/* ============================================================
   Credits cards
   ============================================================ */
.wb-credit-card {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px 10px;
  padding: 10px 12px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 8px;
  background: var(--dsw-alias-bg-layer-2);
  min-width: 0;
}
.wb-credit-card-err {
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 35%, var(--dsw-alias-border-l2));
}
.wb-credit-main { display: flex; flex-direction: column; gap: 3px; flex: 1 1 170px; min-width: 0; }
.wb-credit-top { display: flex; align-items: center; flex-wrap: wrap; gap: 5px 6px; min-width: 0; }
.wb-credit-name {
  font-size: 13px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
  min-width: 0;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.wb-credit-meta {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 3px 6px;
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary);
  min-width: 0;
}
.wb-credit-slot {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  justify-content: flex-end;
  margin-left: auto;
}
.wb-credit-value {
  display: inline-flex;
  align-items: baseline;
  gap: 4px;
  padding: 2px 8px;
  border: 0.5px solid transparent;
  border-radius: var(--dsw-radius-sm, 8px);
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font: inherit;
  cursor: pointer;
  transition: background-color 120ms ease, border-color 120ms ease;
}
.wb-credit-value:hover {
  background: var(--dsw-alias-interactive-bg-hover);
  border-color: var(--dsw-alias-border-l3);
}
.wb-credit-value:active { background: var(--dsw-alias-interactive-bg-active); }
.wb-credit-value:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
.wb-credit-num {
  font-size: 18px;
  font-weight: 600;
  line-height: 1.15;
  font-variant-numeric: tabular-nums;
}
.wb-credit-unit { font-size: 11px; font-weight: 400; color: var(--dsw-alias-label-tertiary); }
.wb-credit-unlimited { font-size: 14px; font-weight: 600; color: var(--dsw-alias-state-success-primary); }

/* ============================================================
   WorkBuddy Pro — Pool summary banner, controls & health pills
   ============================================================ */
.wb-pool-banner {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 10px;
  background: var(--dsw-alias-bg-layer-2);
  min-width: 0;
}
.wb-pool-stats {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 96px), 1fr));
  gap: 10px 14px;
  align-items: start;
}
.wb-pool-stat { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.wb-pool-stat-label {
  font-size: 10px;
  color: var(--dsw-alias-label-tertiary);
  text-transform: uppercase;
  letter-spacing: 0.03em;
}
.wb-pool-stat-val {
  font-size: 14px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
  font-variant-numeric: tabular-nums;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.wb-pool-controls {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 8px 10px;
  padding-top: 8px;
  border-top: 1px solid var(--dsw-alias-border-l2);
  align-items: end;
}
@container wbcard (min-width: 480px) {
  .wb-pool-controls {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
.wb-control-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 11px;
  color: var(--dsw-alias-label-secondary);
  min-width: 0;
}
.wb-select {
  width: 100%;
  min-width: 0;
  height: 34px !important;
  min-height: 34px !important;
  padding: 0 8px;
  border: 0.5px solid var(--dsw-alias-border-l3);
  border-radius: var(--dsw-radius-sm, 6px);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}
.wb-pool-unpark {
  grid-column: 1 / -1;
  justify-self: start;
}
.wb-pill {
  display: inline-flex;
  align-items: center;
  padding: 1px 7px;
  border-radius: 999px;
  font-size: 10px;
  font-weight: 600;
  line-height: 16px;
  white-space: nowrap;
  flex: 0 0 auto;
}
.wb-pill-ready {
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 16%, transparent);
  color: var(--dsw-alias-state-success-primary);
}
.wb-pill-low {
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, var(--dsw-alias-state-warning-primary, #d97706)) 18%, transparent);
  color: var(--dsw-alias-state-warn-primary, var(--dsw-alias-state-warning-primary, #d97706));
}
.wb-pill-empty {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-tertiary);
}
.wb-pill-cooling {
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, var(--dsw-alias-state-warning-primary, #d97706)) 20%, transparent);
  color: var(--dsw-alias-state-warn-primary, var(--dsw-alias-state-warning-primary, #d97706));
}
.wb-pill-restricted, .wb-pill-dead {
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 16%, transparent);
  color: var(--dsw-alias-state-error-primary);
}
.wb-pill-pin {
  background: color-mix(in srgb, var(--dsw-alias-brand-primary) 16%, transparent);
  color: var(--dsw-alias-brand-primary);
}
.wb-pack-list { display: flex; flex-direction: column; gap: 2px; margin-top: 4px; }
.wb-pack-row { font-size: 11px; color: var(--dsw-alias-label-tertiary); font-variant-numeric: tabular-nums; }
`;
		/**
		* Install the stylesheet once per document.
		*
		* Idempotent by tag id: the slot can mount, collapse and remount, and each mount
		* would otherwise append another copy of every rule.
		*/
		function installStyles() {
			if (typeof document === "undefined") return;
			if (document.querySelector(`style[data-plugin-css="dsh-workbuddy-pro/client"]`) !== null) return;
			const tag = document.createElement("style");
			tag.dataset["plugin"] = PLUGIN_PACKAGE_NAME;
			tag.dataset["pluginCss"] = STYLE_TAG_ID;
			tag.textContent = CSS;
			document.head.appendChild(tag);
		}
		//#endregion
		//#region src/client/locales.ts
		const zh = {
			title: "WorkBuddy Pro",
			intro: "智能多账号池、积分过期优先调度、分作用域冷却与实时状态面板。",
			login: "登录",
			loginStarting: "正在获取授权链接…",
			loginOpenLink: "在浏览器中打开以下链接完成授权：",
			loginRefreshHint: "完成后点「我已完成授权」，或直接点上方的「刷新」。",
			loginSucceeded: "登录成功：{label}",
			loginFailed: "登录失败：{reason}",
			loginConfirmAction: "我已完成授权",
			loginCancelled: "已取消授权，未写入任何凭据。",
			statusLoading: "正在读取插件状态…",
			statusUnavailable: "无法读取插件状态（状态接口不可达）。",
			statusUnavailableHint: "插件可能尚未激活，或 DSH 未提供该路由。可运行 /wb-status 确认。",
			retry: "重试",
			regionCn: "国内版",
			regionGlobal: "国际版",
			signedOut: "尚未登录",
			signedInWithModels: "已登录 · {count} 个模型",
			noAccountsInRegion: "该区域尚未登录，模型列表不可用。",
			tabAccounts: "账号",
			tabModels: "模型",
			tabCredits: "积分",
			accountCount: "已登录 {count} 个账号",
			enabledTag: "使用中",
			disabledTag: "已停用",
			tokenRefreshesIn: "{hours} 小时后刷新",
			tokenRefreshesInMinutes: "{minutes} 分钟后刷新",
			tokenRefreshesInDays: "{days} 天后刷新",
			tokenExpired: "已过期",
			enable: "启用",
			disable: "停用",
			logout: "登出",
			logoutConfirmTitle: "确定登出 {label}？",
			logoutConfirmBody: "只删除本插件保存的凭据，不影响上游账号。",
			logoutConfirmAction: "确定登出",
			logoutSucceeded: "已登出：{label}",
			enableSucceeded: "已启用：{label}",
			disableSucceeded: "已停用：{label}",
			useMaximumContextWindow: "使用上游声明的最大上下文窗口",
			maxWindowHintOn: "已开启：{count} 个模型改用最大窗口",
			maxWindowHintOff: "关闭时：{count} 个模型使用较小窗口",
			creditsHeading: "积分余额",
			creditsIntro: "积分只在你点「查询余额」时向上游获取，避免每次打开设置页都发请求。",
			creditsNone: "还没有账号，登录后即可查看积分。",
			queryCredits: "查询余额",
			requeryCredits: "重新查询",
			creditsLoading: "查询中…",
			creditsError: "查询失败：{reason}",
			creditsUnlimited: "不限量",
			creditsUnit: "积分",
			creditsRefreshAll: "全部刷新",
			refresh: "刷新",
			collapse: "折叠",
			expand: "展开",
			cancel: "取消",
			dismiss: "关闭",
			working: "处理中…",
			actionFailed: "{action}失败：{reason}",
			hideModelFailed: "隐藏模型",
			maxWindowFailed: "切换最大窗口",
			logoutFailed: "登出",
			toggleAccountFailed: "切换账号状态",
			probeLabel: "推理档位",
			probeConfirmBody: "检测会向上游发出少量真实请求，可能消耗积分。是否继续？",
			probeConfirmAction: "开始检测",
			probeNoteVerified: "已确认档位：{levels}",
			probeNoteFailed: "检测失败，可稍后重试。",
			probeTooltipIdle: "检测 {model} 支持的推理档位（会消耗少量积分）",
			probeTooltipVerified: "已确认档位：{levels}",
			probeTooltipRunning: "正在检测 {model}…",
			probeTooltipRetry: "上次检测未完成，点击重试",
			probeDismiss: "关闭",
			poolUsableCredits: "可用积分",
			poolLockedCredits: "{count} 锁定",
			poolReady: "就绪账号",
			poolLastActive: "最近使用",
			poolNextExpiry: "最快过期",
			poolStrategyLabel: "调度策略",
			poolActiveAccountLabel: "当前账号",
			poolAutoOption: "自动调度（Auto Pool）",
			strategyExpireFirst: "过期优先（先用快过期积分）",
			strategySequential: "顺序耗尽（缓存命中最佳）",
			strategyMostCredits: "余额优先（优先高余额账号）",
			strategyRoundRobin: "轮询均衡（适合高并发）",
			healthReady: "就绪",
			healthLow: "低余额",
			healthEmpty: "无积分",
			healthCooling: "冷却中",
			healthRestricted: "受限 11140",
			healthSessionDead: "会话失效",
			healthDisabled: "已停用",
			pin: "锁定",
			unpin: "取消锁定",
			pinnedTag: "已锁定",
			activeTag: "当前活跃",
			unpark: "解除冷却",
			unparkAll: "清除全部冷却",
			unparkSucceeded: "已清除冷却状态",
			strategyUpdated: "已切换调度策略：{strategy}",
			pinUpdated: "已锁定活跃账号：{label}",
			pinCleared: "已恢复自动调度（Auto Pool）",
			loginAutoPolling: "正在自动检测浏览器授权，完成后会自动加入账号池…",
			packExpires: "有效期至 {date}",
			creditsAutoIntro: "积分余额由后台自动同步并用于路由调度，也可随时手动刷新。",
			showComposerButton: "在 DSH-Go 输入框上方显示「WB Pro」快捷按钮",
			showComposerButtonHintOn: "已开启：在 DSH-Go 聊天栏显示快捷胶囊按钮",
			showComposerButtonHintOff: "已隐藏：仍可在 DSH-Go「全部功能」或对话详情中打开控制台",
			showComposerButtonFailed: "切换 DSH-Go 按钮显示",
			composerButtonOn: "已开启 DSH-Go「WB Pro」快捷按钮",
			composerButtonOff: "已隐藏 DSH-Go「WB Pro」快捷按钮"
		};
		const en = {
			title: "WorkBuddy Pro",
			intro: "Smart multi-account pool, expiry-first credit routing, scoped cooldowns, and live telemetry.",
			login: "Sign in",
			loginStarting: "Requesting an authorization link…",
			loginOpenLink: "Open this link in your browser to authorize:",
			loginRefreshHint: "When done, press \"I have authorized\", or just press Refresh above.",
			loginSucceeded: "Signed in: {label}",
			loginFailed: "Sign-in failed: {reason}",
			loginConfirmAction: "I have authorized",
			loginCancelled: "Authorization cancelled; no credential was written.",
			statusLoading: "Reading plugin status…",
			statusUnavailable: "Cannot read plugin status (the status route is unreachable).",
			statusUnavailableHint: "The plugin may not be active, or DSH does not serve that route. Try /wb-status.",
			retry: "Retry",
			regionCn: "China",
			regionGlobal: "International",
			signedOut: "Not signed in",
			signedInWithModels: "Signed in · {count} models",
			noAccountsInRegion: "This region is not signed in, so its model list is unavailable.",
			tabAccounts: "Accounts",
			tabModels: "Models",
			tabCredits: "Credits",
			accountCount: "{count} account(s) signed in",
			enabledTag: "in use",
			disabledTag: "disabled",
			tokenRefreshesIn: "refreshes in {hours}h",
			tokenRefreshesInMinutes: "refreshes in {minutes}m",
			tokenRefreshesInDays: "refreshes in {days}d",
			tokenExpired: "expired",
			enable: "Enable",
			disable: "Disable",
			logout: "Sign out",
			logoutConfirmTitle: "Sign out of {label}?",
			logoutConfirmBody: "Only the credential stored by this plugin is deleted; the upstream account is untouched.",
			logoutConfirmAction: "Sign out",
			logoutSucceeded: "Signed out: {label}",
			enableSucceeded: "Enabled: {label}",
			disableSucceeded: "Disabled: {label}",
			useMaximumContextWindow: "Use the largest declared context window",
			maxWindowHintOn: "On: {count} model(s) use the largest window",
			maxWindowHintOff: "Off: {count} model(s) use a smaller window",
			creditsHeading: "Credit balance",
			creditsIntro: "Credits are fetched only when you ask, so opening settings sends no upstream request.",
			creditsNone: "No account yet — sign in to see credits.",
			queryCredits: "Check balance",
			requeryCredits: "Check again",
			creditsLoading: "Checking…",
			creditsError: "Check failed: {reason}",
			creditsUnlimited: "Unlimited",
			creditsRefreshAll: "Refresh all",
			creditsUnit: "credits",
			refresh: "Refresh",
			collapse: "Collapse",
			expand: "Expand",
			cancel: "Cancel",
			dismiss: "Dismiss",
			working: "Working…",
			actionFailed: "{action} failed: {reason}",
			hideModelFailed: "Hiding the model",
			maxWindowFailed: "Switching the maximum window",
			logoutFailed: "Signing out",
			toggleAccountFailed: "Toggling the account",
			probeLabel: "Reasoning levels",
			probeConfirmBody: "Detection sends a few real requests upstream and may spend credit. Continue?",
			probeConfirmAction: "Detect",
			probeNoteVerified: "Verified levels: {levels}",
			probeNoteFailed: "Detection failed. Try again later.",
			probeTooltipIdle: "Detect the reasoning levels {model} accepts (spends a little credit)",
			probeTooltipVerified: "Verified levels: {levels}",
			probeTooltipRunning: "Detecting {model}…",
			probeTooltipRetry: "The last detection did not finish. Click to retry.",
			probeDismiss: "Dismiss",
			poolUsableCredits: "Usable credits",
			poolLockedCredits: "{count} locked",
			poolReady: "Ready",
			poolLastActive: "Last active",
			poolNextExpiry: "Next expiry",
			poolStrategyLabel: "Strategy",
			poolActiveAccountLabel: "Active account",
			poolAutoOption: "Auto Pool",
			strategyExpireFirst: "Expire-first (burn expiring packs)",
			strategySequential: "Sequential (best prompt cache)",
			strategyMostCredits: "Most credits first",
			strategyRoundRobin: "Round-robin (spread concurrency)",
			healthReady: "Ready",
			healthLow: "Low",
			healthEmpty: "Empty",
			healthCooling: "Cooling",
			healthRestricted: "Restricted 11140",
			healthSessionDead: "Session dead",
			healthDisabled: "Disabled",
			pin: "Pin",
			unpin: "Unpin",
			pinnedTag: "Pinned",
			activeTag: "Active",
			unpark: "Unpark",
			unparkAll: "Unpark all",
			unparkSucceeded: "Cooldowns cleared",
			strategyUpdated: "Routing strategy set to {strategy}",
			pinUpdated: "Pinned active account: {label}",
			pinCleared: "Returned to Auto Pool routing",
			loginAutoPolling: "Auto-checking browser approval — account will be added automatically…",
			packExpires: "ends {date}",
			creditsAutoIntro: "Balances sync automatically in the background to guide routing; click Refresh anytime.",
			showComposerButton: "Show \"WB Pro\" quick button in DSH-Go",
			showComposerButtonHintOn: "On: quick-launch pill shown above the DSH-Go composer",
			showComposerButtonHintOff: "Hidden: console stays available under Features & Chat Details",
			showComposerButtonFailed: "Toggling the DSH-Go button",
			composerButtonOn: "DSH-Go \"WB Pro\" composer button enabled",
			composerButtonOff: "DSH-Go \"WB Pro\" composer button hidden"
		};
		//#endregion
		//#region src/client/index.tsx
		/** Stable browser-plugin name. */
		const name = CLIENT_PLUGIN_NAME;
		/** The bundle's package name, which is also this half's configuration key. */
		const BUNDLE_NAME = PLUGIN_PACKAGE_NAME;
		/** Required client services. */
		const inject = [
			"slots",
			"locale",
			"remote",
			"remote.session"
		];
		/** Prefix every guarded client contribution's degradation logs with this. */
		const CLIENT_CONTRIBUTION_FAILED = `[${PLUGIN_PACKAGE_NAME}] client contribution failed to load (host provider unaffected):`;
		/** Disposer handed back when a deferred registration degraded: nothing to undo. */
		const NOOP_DISPOSER = () => {};
		/**
		* Run ONE browser-side contribution, degrading its failure to a `console.error`
		* instead of throwing into the DSH loader. Returns the contribution's own value
		* on success, or `undefined` when it degraded.
		*
		* Guarded at both boundaries where it can throw: the eager
		* `ctx.slots.inject(...)` call (a slot-API shape break) and the deferred slot
		* callback (which the slot runtime invokes long after `apply` has returned).
		*/
		function guardClientContribution(label, fn) {
			try {
				return fn();
			} catch (error) {
				console.error(`${CLIENT_CONTRIBUTION_FAILED} ${label}`, error);
				return;
			}
		}
		/** Register the bundle's browser-side contributions. */
		function apply(ctx) {
			const namespace = LOCALE_NAMESPACE;
			guardClientContribution("stylesheet", () => {
				installStyles();
			});
			guardClientContribution("settings copy", () => {
				ctx.effect(() => ctx.locale.register(namespace, {
					zh,
					en
				}), `${PLUGIN_PACKAGE_NAME}: settings copy`);
			});
			const t = ctx.locale.bind(namespace);
			guardClientContribution("plugins.bundle.config page", () => {
				ctx.slots.inject("plugins.bundle.config", () => guardClientContribution("plugins.bundle.config page", () => ctx.slots.register({
					name: "plugins.bundle.config",
					key: BUNDLE_NAME,
					locale: namespace
				}, WorkBuddyConfigPage)) ?? NOOP_DISPOSER);
			});
			guardClientContribution("conversation probe control", () => {
				ctx.inject(["modelDirectories"], (scope) => {
					guardClientContribution("conversation probe control", () => {
						scope.slots.inject("conversation.input.right", () => guardClientContribution("conversation probe control", () => scope.slots.register({
							name: "conversation.input.right",
							id: "workbuddy-pro-probe",
							order: 10,
							inject: (sessionId) => ({
								directory: scope.modelDirectories.directoryFor(sessionId).store,
								t
							})
						}, WorkBuddyProbeControl)) ?? NOOP_DISPOSER);
					});
				});
			});
		}
		//#endregion
		exports.BUNDLE_NAME = BUNDLE_NAME;
		exports.apply = apply;
		exports.inject = inject;
		exports.name = name;
		return module.exports;
	}
});
