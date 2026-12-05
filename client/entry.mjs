/**
 * session-vault · 客户端入口
 *
 * 顶层（preload 阶段即生效）：
 *  - `session-vault:open` → 切到插件视图；
 *  - `session-vault:archive-one` → 右键「归档此会话」，读 `target.id`（Pi 路径或 Universal convId）
 *    调 `POST /api/v1/archive`，服务端负责 toast，工作台已挂载时自动刷新。
 *
 * 视图：三栏工作台（导航 / 列表 / 阅读器）+ 批量归档 + 智能规则（Dry-run 后才能执行）+ 重建索引。
 */

import { defineView, onUiAction } from "./sdk/client.mjs";
import { createDict } from "./dict.mjs";
import { h, clear, setText, debounce, formatBytes, formatRelTime, formatTime } from "./dom.mjs";
import { ensureStyles, buildShell } from "./layout.mjs";
import { renderReader } from "./reader.mjs";
import * as api from "./api.mjs";

const PLUGIN_ID = "session-vault";
const VIEW_NAME = `plugin:${PLUGIN_ID}`;
const ACTION_OPEN = "session-vault:open";
const ACTION_ARCHIVE_ONE = "session-vault:archive-one";
const PAGE_SIZE = 50;
const SEARCH_DEBOUNCE_MS = 250;
const TOAST_MS = 4500;

const ENGINE_LABEL_KEYS = {
	pi: "enginePi",
	agy: "engineAgy",
	claude: "engineClaude",
	codex: "engineCodex",
	opencode: "engineOpencode",
	dsh: "engineDsh",
};
const ROLE_LABEL_KEYS = { main: "roleBadgeMain", fork: "roleBadgeFork", subagent: "roleBadgeSubagent" };
const CODE_KEYS = {
	"no-target": "errNoTarget",
	"request-failed": "errRequestFailed",
	timeout: "errTimeout",
	aborted: "errAborted",
	"not-found": "errNotFound",
	invalid: "errInvalid",
	busy: "errBusy",
	internal: "errInternal",
	"no-db": "errNoDb",
	"no-fs": "errNoFs",
	"cwd-missing": "errCwdMissing",
	"target-cwd-missing": "errTargetCwdMissing",
	"invalid-session": "errInvalidSession",
	unknown: "errUnknown",
};
const ROLES = ["all", "main", "fork", "subagent"];
const DEFAULT_ENGINES = ["pi", "agy", "claude", "codex", "opencode", "dsh"];

const str = (value) => (value === null || value === undefined ? "" : String(value));
const num = (value) => {
	const n = Number(value);
	return Number.isFinite(n) ? n : 0;
};
const bool = (value) => value === true || value === 1 || value === "1" || value === "true";
const asArray = (value) => (Array.isArray(value) ? value : []);
/** 浏览器端路径比较：服务端 normalizePathKey 依赖 node:path，不能进客户端包。 */
const pathKey = (value) =>
	String(value ?? "")
		.replace(/\\/g, "/")
		.replace(/\/+/g, "/")
		.replace(/\/$/, "")
		.toLowerCase();

// ──────────────────────────────────────────────────────────── preload 桥

let activeInstance = null;
let preloadI18n = null;

function preText(key, vars) {
	if (!preloadI18n) preloadI18n = createDict();
	return preloadI18n.t(key, vars);
}

function hostNotify(level, text) {
	try {
		window.__piWebUiHost?.notify?.(level, text);
	} catch {
		/* 旧宿主没有 notify */
	}
}

function openView() {
	try {
		window.__piWebUiHost?.setView?.(VIEW_NAME);
	} catch {
		/* 旧宿主没有 setView：静默失败 */
	}
}

let staleListHintShown = false;

/**
 * 宿主 0.130.1 的插件桥没有 sessions.refresh（服务端 host 也没有），归档后左栏缓存行不会自己消失。
 * 那一行指向已删除的源文件，点开会由 SessionManager 在原路径重建一个空会话，所以必须显式提示用户刷新。
 */
function notifyHostListStale(targetId) {
	const bridge = typeof window !== "undefined" ? window.__piWebUiHost : null;
	try {
		if (typeof bridge?.sessions?.refresh === "function") {
			bridge.sessions.refresh();
			return;
		}
	} catch {
		/* 旧宿主没有 refresh：继续走提示 */
	}
	if (staleListHintShown) return;
	try {
		const rows = bridge?.sessions?.list?.();
		if (Array.isArray(rows)) {
			const key = pathKey(targetId);
			const stillListed = rows.some((row) => {
				const value = row?.id ?? row?.path ?? row?.sessionFile;
				return value !== undefined && pathKey(value) === key;
			});
			if (!stillListed) return;
		}
	} catch {
		/* 列表不可读时照样提示，宁多勿漏 */
	}
	staleListHintShown = true;
	const notice = preText("toastHostListStale");
	try {
		if (typeof bridge?.notifyAction === "function") {
			Promise.resolve(
				bridge.notifyAction({
					text: notice,
					actions: [
						{ id: "reload", label: preText("noticeReloadNow") },
						{ id: "later", label: preText("noticeLater") },
					],
				}),
			)
				.then((choice) => {
					if (choice !== "reload") return;
					try {
						window.location.reload();
					} catch {
						/* 宿主禁止 reload 时保留提示本身 */
					}
				})
				.catch(() => {});
			return;
		}
	} catch {
		/* 旧宿主没有 notifyAction：降级为普通 toast */
	}
	hostNotify("warning", notice);
}

async function archiveOne(target) {
	const id = target?.id;
	if (id === null || id === undefined || str(id).trim() === "") {
		const message = preText("toastNoTarget");
		hostNotify("error", message);
		activeInstance?.toast(message, "error");
		return;
	}
	const pending = preText("toastArchiving");
	hostNotify("info", pending);
	activeInstance?.toast(pending, "info");
	const result = await api.archiveSessions({
		targets: [{ pathOrId: str(id) }],
		includeSubagents: true,
	});
	if (result.ok) {
		activeInstance?.refreshAll();
		notifyHostListStale(id);
		return;
	}
	const message = preText("toastArchiveFailed", { error: preText(CODE_KEYS[result.code] ?? "errUnknown") });
	hostNotify("error", message);
	activeInstance?.toast(message, "error");
}

onUiAction(ACTION_OPEN, () => openView());
onUiAction(ACTION_ARCHIVE_ONE, (_itemId, _value, target) => {
	void archiveOne(target);
});

// ──────────────────────────────────────────────────────────── 数据规范化

function itemId(item) {
	return str(item?.id ?? item?.archiveId ?? item?.archive_id);
}

function itemTitle(item) {
	return str(item?.title ?? item?.name) || itemId(item) || "—";
}

function itemPath(item) {
	return str(item?.path ?? item?.originalPath ?? item?.original_path ?? item?.convId ?? item?.id);
}

function itemEngine(item) {
	return str(item?.engine) || "pi";
}

function itemTime(item) {
	return num(item?.updatedAt ?? item?.updated_at ?? item?.archivedAt ?? item?.archived_at ?? item?.createdAt);
}

function isRunning(item) {
	return Boolean(item?.isRunning ?? item?.running ?? item?.isStreaming);
}

function metaStats(meta) {
	const s = meta?.stats ?? meta ?? {};
	return {
		vault: num(s.vaultCount ?? s.vault ?? s.counts?.vault ?? meta?.vaultCount),
		trash: num(s.trashCount ?? s.trash ?? s.counts?.trash ?? meta?.trashCount),
		raw: num(s.rawBytes ?? s.totalRawBytes ?? s.originalBytes ?? s.bytesRaw),
		gz: num(s.gzBytes ?? s.totalGzBytes ?? s.compressedBytes ?? s.bytesGz),
	};
}

function metaList(meta, keys) {
	for (const key of keys) {
		const value = meta?.[key] ?? meta?.stats?.[key];
		if (Array.isArray(value)) {
			return value
				.map((row) => (typeof row === "string" ? row : str(row?.engine ?? row?.name ?? row?.id ?? row?.cwd ?? row?.path)))
				.filter(Boolean);
		}
		if (value && typeof value === "object") return Object.keys(value).filter(Boolean);
	}
	return [];
}

function normalizeDetail(res) {
	const payload = res?.item ?? res?.detail ?? res?.data ?? res;
	if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
	return {
		...payload,
		id: str(payload.id ?? payload.archiveId ?? res?.archiveId ?? res?.id),
		turns: asArray(res?.turns ?? payload.turns),
		branches: asArray(res?.branches ?? payload.branches),
		subagentRuns: asArray(res?.subagentRuns ?? payload.subagentRuns),
		linkedSubagents: asArray(
			res?.linkedSubagents ?? res?.relatedArchives ?? payload.linkedSubagents ?? payload.relatedArchives,
		),
		cwdExists: payload.cwdExists ?? res?.cwdExists,
		isRemoteCwd: payload.isRemoteCwd ?? res?.isRemoteCwd,
		currentCwd: str(res?.currentCwd ?? payload.currentCwd),
		candidateProjects: asArray(res?.candidateProjects ?? payload.candidateProjects),
	};
}

function normalizeList(res) {
	const items = asArray(res?.items ?? res?.archives ?? res?.records ?? res?.list ?? res?.data);
	const total = res?.total === undefined ? items.length : num(res.total);
	return { items, total };
}

function parseEngines(value) {
	if (Array.isArray(value)) return value.map((x) => str(x)).filter(Boolean);
	const raw = str(value).trim();
	if (!raw) return ["*"];
	try {
		const parsed = JSON.parse(raw);
		if (Array.isArray(parsed)) return parsed.map((x) => str(x)).filter(Boolean);
	} catch {
		/* 非 JSON：按逗号拆 */
	}
	return raw
		.split(",")
		.map((x) => x.trim())
		.filter(Boolean);
}

function normalizeRule(rule) {
	return {
		...rule,
		id: str(rule?.id),
		name: str(rule?.name),
		enabled: bool(rule?.enabled),
		scopeCwd: str(rule?.scopeCwd ?? rule?.scope_cwd ?? "*") || "*",
		engines: parseEngines(rule?.engines ?? rule?.engines_json ?? rule?.enginesJson),
		targetRole: str(rule?.targetRole ?? rule?.target_role ?? "all") || "all",
		olderThanDays: num(rule?.olderThanDays ?? rule?.older_than_days ?? 30),
		maxMessages: rule?.maxMessages ?? rule?.max_messages ?? "",
		keepLatestPerProject: bool(rule?.keepLatestPerProject ?? rule?.keep_latest_per_project),
		skipPinned: rule?.skipPinned === undefined && rule?.skip_pinned === undefined ? true : bool(rule?.skipPinned ?? rule?.skip_pinned),
		includeSubagents: rule?.includeSubagents === undefined && rule?.include_subagents === undefined ? true : bool(rule?.includeSubagents ?? rule?.include_subagents),
		lastRunAt: num(rule?.lastRunAt ?? rule?.last_run_at),
		lastArchivedCount: num(rule?.lastArchivedCount ?? rule?.last_archived_count),
	};
}

function rulePayload(rule) {
	const normalized = normalizeRule(rule);
	const maxMessages = normalized.maxMessages === "" || normalized.maxMessages === null ? null : num(normalized.maxMessages);
	return {
		id: normalized.id || undefined,
		name: normalized.name,
		enabled: normalized.enabled,
		scopeCwd: normalized.scopeCwd,
		scope_cwd: normalized.scopeCwd,
		engines: normalized.engines,
		engines_json: JSON.stringify(normalized.engines),
		targetRole: normalized.targetRole,
		target_role: normalized.targetRole,
		olderThanDays: normalized.olderThanDays,
		older_than_days: normalized.olderThanDays,
		maxMessages,
		max_messages: maxMessages,
		keepLatestPerProject: normalized.keepLatestPerProject ? 1 : 0,
		keep_latest_per_project: normalized.keepLatestPerProject ? 1 : 0,
		skipPinned: normalized.skipPinned ? 1 : 0,
		skip_pinned: normalized.skipPinned ? 1 : 0,
		includeSubagents: normalized.includeSubagents ? 1 : 0,
		include_subagents: normalized.includeSubagents ? 1 : 0,
	};
}

function ruleKey(rule) {
	const payload = rulePayload(rule);
	return JSON.stringify([
		payload.id ?? "",
		payload.name,
		payload.scopeCwd,
		payload.engines.join(","),
		payload.targetRole,
		payload.olderThanDays,
		payload.maxMessages,
		payload.keepLatestPerProject,
		payload.skipPinned,
		payload.includeSubagents,
	]);
}

function normalizePreview(res) {
	const payload = res?.preview ?? res?.result ?? res;
	return {
		matchedCount: num(payload?.matchedCount ?? payload?.matched ?? payload?.count),
		totalBytes: num(payload?.totalBytes ?? payload?.bytes),
		skippedRunning: num(payload?.skippedRunning ?? payload?.skipped),
		items: asArray(payload?.items ?? payload?.matches),
	};
}

// ──────────────────────────────────────────────────────────── 视图

/**
 * 挂载工作台。
 * @param {HTMLElement} container
 * @param {{ onData?: (handler: () => void) => (() => void) | void }} [ctx]
 */
export function mount(container, ctx = {}) {
	if (!container) return () => {};
	if (activeInstance?.cleanup) {
		try {
			activeInstance.cleanup();
		} catch {
			/* 旧实例已坏：继续挂新的 */
		}
	}

	ensureStyles();
	const i18n = createDict();
	const t = (key, vars) => i18n.t(key, vars);
	const lang = () => (i18n.lang === "en" ? "en" : "zh");
	const refs = buildShell(container);
	const cleanups = [];
	const on = (target, type, handler, options) => {
		if (!target) return;
		target.addEventListener(type, handler, options);
		cleanups.push(() => target.removeEventListener(type, handler, options));
	};

	const state = {
		bucket: "vault",
		role: "all",
		engine: "all",
		cwd: "all",
		q: "",
		items: [],
		total: 0,
		offset: 0,
		limit: PAGE_SIZE,
		loading: false,
		errorCode: null,
		meta: null,
		selected: new Set(),
		reader: {
			detail: null,
			loading: false,
			error: null,
			selectedBranchId: null,
			search: "",
			editing: false,
			draft: null,
			subagentDetails: {},
		},
		modal: null,
		confirm: null,
		restorePlan: null,
		activeItems: null,
		activeSelected: new Set(),
		activeLoading: false,
		batchIncludeSubagents: true,
		batchIncludeFamily: false,
		batchScopeAll: false,
		batchScopeCwd: "",
		rules: [],
		rulesLoading: false,
		rulesLoaded: false,
		ruleDraft: null,
		rulePreview: null,
		rulePreviewFor: "",
		toastTimer: null,
		rebuildTimer: null,
		listCtl: null,
		metaCtl: null,
		detailCtl: null,
		subagentCtl: null,
	};

	let mounted = true;
	let offData = null;
	let offI18n = null;

	function errorText(code, vars) {
		const key = CODE_KEYS[str(code)];
		if (key) return t(key, vars);
		if (str(code).startsWith("http-")) return t("errHttp", { status: str(code).slice(5) });
		return t("errUnknown");
	}

	function engineLabel(engine) {
		const key = ENGINE_LABEL_KEYS[str(engine).toLowerCase()];
		return key ? t(key) : str(engine) || t("engineOther");
	}

	function roleLabel(role) {
		const key = ROLE_LABEL_KEYS[str(role).toLowerCase()];
		return key ? t(key) : str(role);
	}

	function toast(message, level = "") {
		if (!mounted) return;
		setText(refs.toast, message);
		refs.toast.classList.remove("sa-hidden", "error", "success");
		if (level === "error" || level === "success") refs.toast.classList.add(level);
		if (state.toastTimer) clearTimeout(state.toastTimer);
		state.toastTimer = setTimeout(() => {
			state.toastTimer = null;
			if (refs.toast) refs.toast.classList.add("sa-hidden");
		}, TOAST_MS);
	}

	function resetReader() {
		state.reader.detail = null;
		state.reader.loading = false;
		state.reader.error = null;
		state.reader.selectedBranchId = null;
		state.reader.search = "";
		state.reader.editing = false;
		state.reader.draft = null;
		state.reader.subagentDetails = {};
		renderReaderPane();
	}

	// ── 顶栏
	function renderTop() {
		setText(refs.title, t("appTitle"));
		setText(refs.subtitle, t("appSubtitle"));
		const counts = metaStats(state.meta);
		clear(refs.stats);
		refs.stats.appendChild(h("span", { text: t("statArchived", { n: counts.vault }) }));
		if (counts.trash > 0) refs.stats.appendChild(h("span", { text: t("statTrash", { n: counts.trash }) }));
		if (counts.raw > 0) {
			const pct = counts.gz > 0 && counts.gz <= counts.raw ? `${Math.round((1 - counts.gz / counts.raw) * 100)}%` : "—";
			refs.stats.appendChild(
				h("span", {
					text: `${t("statOriginal", { size: formatBytes(counts.raw) || "—" })} → ${t("statCompressed", {
						size: formatBytes(counts.gz) || "—",
					})} · ${t("statSaved", { pct })}`,
				}),
			);
		}

		const mode = str(state.meta?.protectionMode ?? state.meta?.stats?.protectionMode ?? state.meta?.shadow?.mode);
		const shadow = mode === "shadow" || bool(state.meta?.shadow?.enabled ?? state.meta?.shadowEnabled);
		setText(refs.modeText, shadow ? t("protectionShadow") : t("protectionManual"));
		refs.modeText.className = shadow ? "sa-badge green plain" : "sa-badge plain";
		refs.modeText.setAttribute("title", t(shadow ? "protectionHintShadow" : "protectionHintManual"));
		if (refs.modeBtn) {
			setText(refs.modeBtn, t(shadow ? "protectionSwitchToManual" : "protectionSwitchToShadow"));
			refs.modeBtn.className = shadow ? "sa-btn small ghost" : "sa-btn small primary";
			refs.modeBtn.setAttribute("title", t(shadow ? "protectionHintShadow" : "protectionHintManual"));
			refs.modeBtn.disabled = false;
		}
		refs.syncBtn.classList.toggle("sa-hidden", !shadow);
		setText(refs.syncBtn, t("syncNow"));
		refs.syncBtn.disabled = false;

		setText(refs.refreshBtn, t("refresh"));
		setText(refs.batchBtn, t("batchArchive"));
		setText(refs.rulesBtn, t("rules"));
		setText(refs.rebuildBtn, t("rebuild"));
		refs.rebuildBtn.setAttribute("title", t("rebuildHint"));
	}

	// ── 左栏
	function engineOptions() {
		const fromMeta = metaList(state.meta, ["engines", "byEngine", "engineStats"]);
		const set = new Set(DEFAULT_ENGINES);
		for (const engine of fromMeta) set.add(engine);
		for (const item of state.items) set.add(itemEngine(item));
		return [...set].filter(Boolean);
	}

	function projectOptions() {
		const values = metaList(state.meta, ["projects", "cwds", "byProject", "projectStats"]);
		return [...new Set(values)].filter(Boolean).slice(0, 80);
	}

	function pill(label, active, handler, title) {
		return h("button", {
			class: `sa-pill${active ? " on" : ""}`,
			text: label,
			title,
			attrs: { type: "button", "aria-pressed": active ? "true" : "false" },
			on: { click: handler },
		});
	}

	function renderLeft() {
		clear(refs.buckets);
		const counts = metaStats(state.meta);
		for (const bucket of ["vault", "trash"]) {
			const count = bucket === "vault" ? counts.vault : counts.trash;
			const active = state.bucket === bucket;
			refs.buckets.appendChild(
				h("button", {
					class: `sa-bucket${active ? " on" : ""}`,
					attrs: { type: "button", role: "tab", "aria-selected": active ? "true" : "false" },
					on: {
						click: () => {
							if (state.bucket === bucket) return;
							state.bucket = bucket;
							state.selected.clear();
							state.offset = 0;
							resetReader();
							renderLeft();
							renderList();
							void loadList(true);
						},
					},
				}, [h("span", { text: t(bucket) }), h("span", { class: "sa-count", text: String(count) })]),
			);
		}

		clear(refs.filters);
		const roleGroup = h("div", { class: "sa-filter-group" }, [h("div", { class: "sa-filter-label", text: t("filterRole") })]);
		const rolePills = h("div", { class: "sa-pills" });
		for (const role of ROLES) {
			rolePills.appendChild(
				pill(t(role === "all" ? "roleAll" : `role${role[0].toUpperCase()}${role.slice(1)}`), state.role === role, () => {
					if (state.role === role) return;
					state.role = role;
					state.selected.clear();
					state.offset = 0;
					resetReader();
					renderLeft();
					renderList();
					void loadList(true);
				}),
			);
		}
		roleGroup.appendChild(rolePills);
		refs.filters.appendChild(roleGroup);

		const engineGroup = h("div", { class: "sa-filter-group" }, [h("div", { class: "sa-filter-label", text: t("filterEngine") })]);
		const enginePills = h("div", { class: "sa-pills" });
		enginePills.appendChild(
			pill(t("engineAll"), state.engine === "all", () => {
				if (state.engine === "all") return;
				state.engine = "all";
				state.selected.clear();
				state.offset = 0;
				resetReader();
				renderLeft();
				renderList();
				void loadList(true);
			}),
		);
		for (const engine of engineOptions()) {
			enginePills.appendChild(
				pill(engineLabel(engine), state.engine === engine, () => {
					if (state.engine === engine) return;
					state.engine = engine;
					state.selected.clear();
					state.offset = 0;
					resetReader();
					renderLeft();
					renderList();
					void loadList(true);
				}),
			);
		}
		engineGroup.appendChild(enginePills);
		refs.filters.appendChild(engineGroup);

		const projectGroup = h("div", { class: "sa-filter-group" }, [h("div", { class: "sa-filter-label", text: t("filterProject") })]);
		const projects = projectOptions();
		const list = h("div", { class: "sa-side-list" });
		list.appendChild(
			h("button", {
				class: `sa-project${state.cwd === "all" ? " on" : ""}`,
				text: t("allProjects"),
				attrs: { type: "button" },
				on: {
					click: () => {
						if (state.cwd === "all") return;
						state.cwd = "all";
						state.selected.clear();
						state.offset = 0;
						resetReader();
						renderLeft();
						renderList();
						void loadList(true);
					},
				},
			}),
		);
		for (const cwd of projects) {
			list.appendChild(
				h("button", {
					class: `sa-project${state.cwd === cwd ? " on" : ""}`,
					text: cwd,
					title: cwd,
					attrs: { type: "button" },
					on: {
						click: () => {
							if (state.cwd === cwd) return;
							state.cwd = cwd;
							state.selected.clear();
							state.offset = 0;
							resetReader();
							renderLeft();
							renderList();
							void loadList(true);
						},
					},
				}),
			);
		}
		if (!projects.length) list.appendChild(h("div", { class: "sa-rule-meta", text: "—" }));
		projectGroup.appendChild(list);
		refs.filters.appendChild(projectGroup);
	}

	// ── 中栏
	function itemBadges(item) {
		const badges = h("div", { class: "sa-item-badges" }, [
			h("span", { class: `sa-badge ${itemEngine(item) === "pi" ? "accent" : "plain"}`, text: engineLabel(itemEngine(item)) }),
			h("span", { class: `sa-badge ${str(item.role) === "main" ? "main" : str(item.role) === "fork" ? "fork" : "subagent"}`, text: roleLabel(item.role) }),
		]);
		if (num(item.branchCount ?? item.branch_count) > 1) {
			badges.appendChild(h("span", { class: "sa-badge amber plain", text: `${t("lineageBranch")} ${num(item.branchCount ?? item.branch_count)}` }));
		}
		const subagents = num(item.subagentRunsCount ?? item.subagent_runs_count ?? item.subagentCount);
		if (subagents > 0) badges.appendChild(h("span", { class: "sa-badge accent plain", text: t("lineageSubagents", { n: subagents }) }));
		return badges;
	}

	function renderItem(item) {
		const id = itemId(item);
		const selected = state.selected.has(id);
		const card = h("div", {
			class: `sa-item${selected ? " on" : ""}`,
			attrs: { role: "button", tabindex: "0", "aria-label": itemTitle(item) },
			on: {
				click: () => {
					if (id) void loadDetail(id);
				},
				keydown: (event) => {
					if (event.key === "Enter" || event.key === " ") {
						event.preventDefault();
						if (id) void loadDetail(id);
					}
				},
			},
		});
		const checkbox = h("input", {
			class: "sa-check",
			attrs: { type: "checkbox", "aria-label": itemTitle(item) },
			checked: selected,
		});
		checkbox.addEventListener("click", (event) => event.stopPropagation());
		checkbox.addEventListener("change", () => {
			if (checkbox.checked) state.selected.add(id);
			else state.selected.delete(id);
			renderList();
		});
		card.appendChild(checkbox);

		const title = h("div", { class: "sa-item-title", text: itemTitle(item), title: itemTitle(item) });
		const time = h("span", { class: "sa-item-time", text: formatRelTime(itemTime(item), lang()) });
		const head = h("div", { class: "sa-item-head" }, [title, time]);
		const meta = h("div", { class: "sa-item-meta" }, [
			h("span", { text: t("itemMessages", { n: num(item.messageCount ?? item.message_count) }) }),
			formatBytes(item.gzBytes ?? item.gz_bytes ?? item.rawBytes ?? item.raw_bytes)
				? h("span", { text: formatBytes(item.gzBytes ?? item.gz_bytes ?? item.rawBytes ?? item.raw_bytes) })
				: h("span"),
		]);
		const snippetText = str(item.snippet ?? item.summary ?? item.firstMessage ?? item.first_message);
		const body = h("div", { class: "sa-item-body" }, [head, itemBadges(item), meta]);
		if (snippetText) body.appendChild(h("div", { class: "sa-item-snippet", text: snippetText }));
		card.appendChild(body);
		return card;
	}

	function renderList() {
		const searchFocused = document.activeElement === refs.searchInput;
		if (!searchFocused && refs.searchInput.value !== state.q) refs.searchInput.value = state.q;

		clear(refs.list);
		if (state.loading && !state.items.length) {
			refs.list.appendChild(h("div", { class: "sa-loading" }, [h("span", { class: "sa-spinner" }), h("span", { text: t("loading") })]));
		} else if (state.errorCode && !state.items.length) {
			refs.list.appendChild(
				h("div", { class: "sa-list-empty" }, [
					h("div", { text: errorText(state.errorCode) }),
					h("div", { class: "sa-actions", style: { justifyContent: "center", marginTop: "8px" } }, [
						h("button", { class: "sa-btn", text: t("retry"), attrs: { type: "button" }, on: { click: () => void loadList(true) } }),
					]),
				]),
			);
		} else if (!state.items.length) {
			const message = state.q ? t("emptySearch", { q: state.q }) : state.bucket === "trash" ? t("emptyTrash") : t("emptyVault");
			refs.list.appendChild(h("div", { class: "sa-list-empty", text: message }));
		} else {
			for (const item of state.items) refs.list.appendChild(renderItem(item));
			if (state.loading) {
				refs.list.appendChild(h("div", { class: "sa-loading" }, [h("span", { class: "sa-spinner" }), h("span", { text: t("loadingMore") })]));
			}
		}

		clear(refs.listStatus);
		if (state.loading) {
			refs.listStatus.appendChild(h("span", { class: "sa-spinner" }));
		}
		refs.listStatus.appendChild(h("span", { text: `${state.items.length} / ${state.total}` }));
		if (state.items.length) {
			const allSelected = state.items.every((item) => state.selected.has(itemId(item)));
			refs.listStatus.appendChild(h("span", { class: "sa-spacer", style: { flex: "1 1 auto" } }));
			refs.listStatus.appendChild(
				h("button", {
					class: "sa-btn small ghost",
					text: allSelected ? t("deselectAll") : t("selectAll"),
					attrs: { type: "button" },
					on: {
						click: () => {
							if (allSelected) {
								for (const item of state.items) state.selected.delete(itemId(item));
							} else {
								for (const item of state.items) {
									const id = itemId(item);
									if (id) state.selected.add(id);
								}
							}
							renderList();
						},
					},
				}),
			);
		}

		// 批量操作条
		clear(refs.batchBar);
		if (state.selected.size) {
			refs.batchBar.classList.remove("sa-hidden");
			const ids = [...state.selected];
			refs.batchBar.appendChild(h("span", { text: t("selectedCount", { n: ids.length }) }));
			refs.batchBar.appendChild(h("span", { class: "sa-spacer" }));
			refs.batchBar.appendChild(
				h("button", {
					class: "sa-btn small primary",
					text: t("batchRestore"),
					attrs: { type: "button" },
					on: { click: () => void doBatchRestore(ids) },
				}),
			);
			refs.batchBar.appendChild(
				h("button", {
					class: "sa-btn small danger",
					text: t("batchPurge"),
					attrs: { type: "button" },
					on: {
						click: () =>
							openConfirm(t("confirmBatchPurgeTitle"), t("confirmBatchPurgeBody", { n: ids.length }), () => doPurge(ids)),
					},
				}),
			);
			refs.batchBar.appendChild(
				h("button", {
					class: "sa-btn small ghost",
					text: t("clearSelection"),
					attrs: { type: "button" },
					on: {
						click: () => {
							state.selected.clear();
							renderList();
						},
					},
				}),
			);
		} else {
			refs.batchBar.classList.add("sa-hidden");
		}

		// 分页
		const more = state.items.length < state.total && state.items.length > 0;
		refs.listFoot.classList.toggle("sa-hidden", !more);
		setText(refs.loadMoreBtn, state.loading ? t("loadingMore") : t("loadMore"));
		refs.loadMoreBtn.disabled = state.loading;
	}

	// ── 右栏
	function renderReaderPane() {
		renderReader(refs.readerHost, state.reader, readerHandlers, i18n);
	}

	const readerHandlers = {
		onRestore: (detail) => void doRestore(detail),
		onExportMarkdown: (detail) => triggerDownload(api.exportItemUrl(itemId(detail), "md"), detail),
		onDownloadRaw: (detail) => triggerDownload(api.exportItemUrl(itemId(detail), "raw"), detail),
		onPurge: (detail) => openConfirm(t("confirmPurgeTitle"), t("confirmPurgeBody"), () => doPurge([itemId(detail)])),
		onUpdateMeta: (id, patch) => void doUpdateMeta(id, patch),
		onEditStart: () => {
			if (!state.reader.detail) return;
			state.reader.editing = true;
			state.reader.draft = {
				title: str(state.reader.detail.title),
				tags: asArray(state.reader.detail.tags).join(", "),
				note: str(state.reader.detail.summary ?? state.reader.detail.note),
			};
			renderReaderPane();
		},
		onEditCancel: () => {
			state.reader.editing = false;
			state.reader.draft = null;
			renderReaderPane();
		},
		onLoadSubagent: (runId) => void loadSubagentRun(runId),
		onOpenArchive: (id) => void loadDetail(id),
		onBranchChange: (branchId) => {
			state.reader.selectedBranchId = branchId;
		},
	};

	// ── 弹窗
	function openModal(kind) {
		state.modal = kind;
		renderModal();
	}

	function closeModal() {
		state.modal = null;
		state.confirm = null;
		state.restorePlan = null;
		state.ruleDraft = null;
		state.rulePreview = null;
		state.rulePreviewFor = "";
		renderModal();
	}

	function openConfirm(title, body, action) {
		state.confirm = { title, body, action };
		state.modal = "confirm";
		renderModal();
	}

	function modalButton(text, handler, tone = "") {
		return h("button", { class: `sa-btn ${tone}`.trim(), text, attrs: { type: "button" }, on: { click: handler } });
	}

	function renderConfirmModal() {
		const confirm = state.confirm ?? { title: "", body: "" };
		setText(refs.modalTitle, confirm.title);
		clear(refs.modalBody);
		refs.modalBody.appendChild(h("p", { class: "sa-muted sa-break", text: confirm.body }));
		clear(refs.modalFoot);
		refs.modalFoot.appendChild(modalButton(t("cancel"), closeModal, "ghost"));
		refs.modalFoot.appendChild(
			modalButton(t("confirm"), () => {
				const action = state.confirm?.action;
				closeModal();
				if (typeof action === "function") {
					Promise.resolve()
						.then(action)
						.catch(() => toast(t("errUnknown"), "error"));
				}
			}, "danger"),
		);
	}

	function renderBatchModal() {
		setText(refs.modalTitle, t("batchTitle"));
		clear(refs.modalBody);
		refs.modalBody.appendChild(h("p", { class: "sa-muted sa-break", text: t("batchHint") }));
		const options = h("div", { class: "sa-actions" });
		const subCheckbox = h("input", { attrs: { type: "checkbox" }, checked: state.batchIncludeSubagents });
		subCheckbox.addEventListener("change", () => {
			state.batchIncludeSubagents = subCheckbox.checked;
		});
		const familyCheckbox = h("input", { attrs: { type: "checkbox" }, checked: state.batchIncludeFamily });
		familyCheckbox.addEventListener("change", () => {
			state.batchIncludeFamily = familyCheckbox.checked;
		});
		const scopeCheckbox = h("input", { attrs: { type: "checkbox" }, checked: state.batchScopeAll });
		scopeCheckbox.addEventListener("change", () => {
			state.batchScopeAll = scopeCheckbox.checked;
			void loadActive();
		});
		options.append(
			h("label", { class: "sa-form-row inline" }, [subCheckbox, h("span", { text: t("batchIncludeSubagents") })]),
			h("label", { class: "sa-form-row inline" }, [familyCheckbox, h("span", { text: t("batchIncludeFamily") })]),
			h("label", { class: "sa-form-row inline" }, [scopeCheckbox, h("span", { text: t("batchScopeAll") })]),
			modalButton(t("batchScan"), () => void loadActive(), "small"),
		);
		refs.modalBody.appendChild(options);

		if (state.activeLoading) {
			refs.modalBody.appendChild(h("div", { class: "sa-loading" }, [h("span", { class: "sa-spinner" }), h("span", { text: t("batchScanning") })]));
		} else if (!state.activeItems) {
			refs.modalBody.appendChild(h("div", { class: "sa-loading" }, [h("span", { class: "sa-spinner" }), h("span", { text: t("batchScanning") })]));
		} else if (!state.activeItems.length) {
			refs.modalBody.appendChild(h("div", { class: "sa-list-empty", text: t("batchNoActive") }));
		} else {
			for (const item of state.activeItems) {
				const key = itemPath(item) || itemId(item);
				const running = isRunning(item);
				const checkbox = h("input", { class: "sa-check", attrs: { type: "checkbox" }, disabled: running, checked: state.activeSelected.has(key) });
				checkbox.addEventListener("change", () => {
					if (checkbox.checked) state.activeSelected.add(key);
					else state.activeSelected.delete(key);
					renderModalFooter();
				});
				const row = h("div", { class: "sa-active-row" }, [
					checkbox,
					h("div", { class: "sa-active-body" }, [
						h("div", { class: "sa-active-title", text: itemTitle(item) }),
						h("div", { class: "sa-active-meta" }, [
							h("span", { text: `${engineLabel(itemEngine(item))} · ${roleLabel(item.role)}` }),
							h("span", { text: ` · ${t("itemMessages", { n: num(item.messageCount ?? item.message_count) })}` }),
							h("span", { text: ` · ${str(item.cwd)}` }),
						]),
					]),
					running ? h("span", { class: "sa-badge amber", text: t("batchRunning") }) : h("span"),
				]);
				refs.modalBody.appendChild(row);
			}
		}
		renderModalFooter();

		function renderModalFooter() {
			clear(refs.modalFoot);
			refs.modalFoot.appendChild(modalButton(t("close"), closeModal, "ghost"));
			const count = state.activeSelected.size;
			refs.modalFoot.appendChild(
				modalButton(t("batchArchiveSelected", { n: count }), () => void doBatchArchive(), count ? "primary" : ""),
			);
			refs.modalFoot.lastChild.disabled = count === 0;
		}
	}

	function ruleFormValues(form) {
		return {
			id: form.dataset.ruleId || undefined,
			name: form.querySelector('[data-field="name"]').value,
			enabled: form.querySelector('[data-field="enabled"]').checked,
			scopeCwd: form.querySelector('[data-field="scope"]').value || "*",
			engines: form.querySelector('[data-field="engines"]').value,
			targetRole: form.querySelector('[data-field="role"]').value,
			olderThanDays: form.querySelector('[data-field="days"]').value,
			maxMessages: form.querySelector('[data-field="maxMessages"]').value,
			keepLatestPerProject: form.querySelector('[data-field="keepLatest"]').checked,
			skipPinned: form.querySelector('[data-field="skipPinned"]').checked,
			includeSubagents: form.querySelector('[data-field="includeSubagents"]').checked,
		};
	}

	function buildRuleForm(draft) {
		const form = h("div", { class: "sa-rule-card", data: { ruleId: draft.id ?? "" } });
		const name = h("input", { class: "sa-input", value: draft.name, attrs: { type: "text", "data-field": "name", placeholder: t("rulesNamePlaceholder") } });
		const enabled = h("input", { attrs: { type: "checkbox", "data-field": "enabled" }, checked: draft.enabled });
		const scope = h("input", { class: "sa-input", value: draft.scopeCwd, attrs: { type: "text", "data-field": "scope", placeholder: "*" } });
		const engines = h("input", { class: "sa-input", value: draft.engines.join(","), attrs: { type: "text", "data-field": "engines", placeholder: "*, pi, claude" } });
		const role = h("select", { class: "sa-select", attrs: { "data-field": "role" } });
		for (const value of ["all", "main", "fork", "subagent"]) {
			const option = h("option", { value, text: value === "all" ? t("rulesTargetAll") : roleLabel(value) });
			if (draft.targetRole === value) option.selected = true;
			role.appendChild(option);
		}
		const days = h("input", { class: "sa-input", value: String(draft.olderThanDays), attrs: { type: "number", min: "0", "data-field": "days" } });
		const maxMessages = h("input", {
			class: "sa-input",
			value: draft.maxMessages === null || draft.maxMessages === undefined ? "" : String(draft.maxMessages),
			attrs: { type: "number", min: "0", "data-field": "maxMessages" },
		});
		const keepLatest = h("input", { attrs: { type: "checkbox", "data-field": "keepLatest" }, checked: draft.keepLatestPerProject });
		const skipPinned = h("input", { attrs: { type: "checkbox", "data-field": "skipPinned" }, checked: draft.skipPinned });
		const includeSubagents = h("input", { attrs: { type: "checkbox", "data-field": "includeSubagents" }, checked: draft.includeSubagents });

		form.append(
			h("div", { class: "sa-rule-head" }, [
				h("span", { class: "sa-rule-name", text: draft.id ? t("rulesEdit") : t("rulesNew") }),
				h("label", { class: "sa-form-row inline" }, [enabled, h("span", { text: t("rulesEnabled") })]),
			]),
			h("label", { class: "sa-form-row" }, [h("span", { class: "sa-label", text: t("rulesName") }), name]),
			h("div", { class: "sa-meta-grid" }, [
				h("label", { class: "sa-form-row" }, [h("span", { class: "sa-label", text: t("rulesScope") }), scope]),
				h("label", { class: "sa-form-row" }, [h("span", { class: "sa-label", text: t("rulesEngines") }), engines]),
				h("label", { class: "sa-form-row" }, [h("span", { class: "sa-label", text: t("rulesTargetRole") }), role]),
				h("label", { class: "sa-form-row" }, [h("span", { class: "sa-label", text: t("rulesOlderThan") }), days]),
				h("label", { class: "sa-form-row" }, [h("span", { class: "sa-label", text: t("rulesMaxMessages") }), maxMessages]),
			]),
			h("p", { class: "sa-rule-meta", text: t("rulesMaxMessagesHint") }),
			h("div", { class: "sa-actions" }, [
				h("label", { class: "sa-form-row inline" }, [keepLatest, h("span", { text: t("rulesKeepLatest") })]),
				h("label", { class: "sa-form-row inline" }, [skipPinned, h("span", { text: t("rulesSkipPinned") })]),
				h("label", { class: "sa-form-row inline" }, [includeSubagents, h("span", { text: t("rulesIncludeSubagents") })]),
			]),
			h("div", { class: "sa-actions" }, [
				modalButton(t("rulesSave"), () => void saveRule({ ...ruleFormValues(form), id: draft.id }), "primary"),
				modalButton(t("rulesPreview"), () => void previewRule({ ...ruleFormValues(form), id: draft.id })),
				modalButton(t("cancel"), () => {
					state.ruleDraft = null;
					state.rulePreview = null;
					state.rulePreviewFor = "";
					renderModal();
				}, "ghost"),
			]),
		);
		return form;
	}

	function previewBox(preview) {
		const box = h("div", { class: "sa-rule-card" });
		box.appendChild(
			h("div", { class: "sa-rule-head" }, [
				h("span", { class: "sa-rule-name", text: t("rulesPreviewTitle") }),
				h("span", { class: "sa-badge accent plain", text: t("rulesPreviewMatched", { n: preview.matchedCount }) }),
				h("span", { class: "sa-badge plain", text: t("rulesPreviewBytes", { size: formatBytes(preview.totalBytes) || "0 B" }) }),
				preview.skippedRunning
					? h("span", { class: "sa-badge amber plain", text: t("rulesPreviewSkipped", { n: preview.skippedRunning }) })
					: h("span"),
			]),
		);
		if (!preview.items.length) {
			box.appendChild(h("div", { class: "sa-rule-meta", text: t("rulesPreviewEmpty") }));
			return box;
		}
		const list = h("div", { class: "sa-preview-list" });
		for (const row of preview.items) {
			list.appendChild(
				h("div", { class: "sa-preview-row" }, [
					h("span", { class: "sa-preview-title", text: str(row?.title) || str(row?.path) || "—", title: str(row?.path) }),
					h("span", { class: "sa-preview-meta" }, [
						h("span", { text: `${engineLabel(row?.engine)} · ${roleLabel(row?.role)}` }),
						h("span", { text: ` · ${formatBytes(row?.bytes) || "—"} · ${t("itemMessages", { n: num(row?.messageCount) })}` }),
					]),
				]),
			);
		}
		box.appendChild(list);
		return box;
	}

	function renderRulesModal() {
		setText(refs.modalTitle, t("rulesTitle"));
		clear(refs.modalBody);
		refs.modalBody.appendChild(
			h("div", { class: "sa-actions" }, [
				modalButton(t("rulesNew"), () => {
					state.ruleDraft = { name: "", enabled: false, scopeCwd: "*", engines: ["*"], targetRole: "all", olderThanDays: 30, maxMessages: "", keepLatestPerProject: false, skipPinned: true, includeSubagents: true };
					renderModal();
				}, "primary"),
			]),
		);
		if (state.ruleDraft) refs.modalBody.appendChild(buildRuleForm(state.ruleDraft));

		if (state.rulesLoading && !state.rules.length) {
			refs.modalBody.appendChild(h("div", { class: "sa-loading" }, [h("span", { class: "sa-spinner" }), h("span", { text: t("loading") })]));
		} else if (!state.rules.length) {
			refs.modalBody.appendChild(h("div", { class: "sa-list-empty", text: t("rulesEmpty") }));
		} else {
			for (const raw of state.rules) {
				const rule = normalizeRule(raw);
				const card = h("div", { class: "sa-rule-card" });
				const toggle = h("input", { attrs: { type: "checkbox" }, checked: rule.enabled });
				toggle.addEventListener("change", () => void toggleRule(rule));
				card.appendChild(
					h("div", { class: "sa-rule-head" }, [
						toggle,
						h("span", { class: "sa-rule-name", text: rule.name || rule.id || "—" }),
						h("span", { class: `sa-badge ${rule.enabled ? "green" : "plain"}`, text: rule.enabled ? t("rulesEnabled") : t("none") }),
					]),
				);
				card.appendChild(
					h("div", { class: "sa-rule-meta" }, [
						h("span", { text: `${t("rulesScope")}: ${rule.scopeCwd === "*" ? t("rulesScopeAll") : rule.scopeCwd}` }),
						h("span", { text: ` · ${t("rulesEngines")}: ${rule.engines.join(", ")}` }),
						h("span", { text: ` · ${t("rulesTargetRole")}: ${rule.targetRole === "all" ? t("rulesTargetAll") : roleLabel(rule.targetRole)}` }),
						h("span", { text: ` · ${t("rulesOlderThan")}: ${t("rulesDays", { n: rule.olderThanDays })}` }),
						rule.maxMessages !== "" && rule.maxMessages !== null
							? h("span", { text: ` · ${t("rulesMaxMessages")}: ${rule.maxMessages}` })
							: h("span"),
					]),
				);
				if (rule.lastRunAt) {
					card.appendChild(
						h("div", { class: "sa-rule-meta", text: `${t("rulesLastRun", { time: formatTime(rule.lastRunAt, lang()) })} · ${t("rulesArchivedCount", { n: rule.lastArchivedCount })}` }),
					);
				}
				const previewReady = state.rulePreview && state.rulePreviewFor === ruleKey(rule);
				const runButton = modalButton(t("rulesRun"), () => void runRule(rule), "primary");
				runButton.disabled = !previewReady;
				if (!previewReady) runButton.setAttribute("title", t("rulesPreviewRequired"));
				card.appendChild(
					h("div", { class: "sa-actions" }, [
						modalButton(t("edit"), () => {
							state.ruleDraft = { ...rule };
							renderModal();
						}, "small"),
						modalButton(t("rulesPreview"), () => void previewRule(rule), "small"),
						runButton,
						modalButton(t("delete"), () => {
							openConfirm(t("confirmRuleDeleteTitle"), t("confirmRuleDeleteBody"), () => deleteRule(rule));
						}, "small danger"),
					]),
				);
				if (previewReady) card.appendChild(previewBox(state.rulePreview));
				refs.modalBody.appendChild(card);
			}
		}

		clear(refs.modalFoot);
		refs.modalFoot.appendChild(modalButton(t("close"), closeModal, "ghost"));
	}

	function openRestoreModal(ids, preflight) {
		const candidates = asArray(preflight?.candidateProjects);
		state.restorePlan = {
			ids: [...ids],
			preflight,
			mode: "migrate",
			targetCwd: str(preflight?.currentCwd) || str(candidates[0]) || "",
			keepCopy: true,
			error: "",
			busy: false,
		};
		state.modal = "restore";
		renderModal();
	}

	function renderRestoreModal() {
		setText(refs.modalTitle, t("restoreModalTitle"));
		clear(refs.modalBody);
		clear(refs.modalFoot);
		const plan = state.restorePlan;
		if (!plan) return;
		const preflightItems = asArray(plan.preflight?.items);
		const missing = preflightItems.filter((row) => row?.ok && row.cwdExists === false);
		refs.modalBody.appendChild(
			h("p", { class: "sa-muted sa-break", text: t("restoreModalIntro", { n: missing.length || plan.ids.length }) }),
		);
		if (missing.length) {
			const list = h("div", { class: "sa-restore-missing" });
			for (const row of missing.slice(0, 5)) {
				list.appendChild(
					h("div", {
						class: "sa-restore-missing-row",
						text: `${str(row.title) || str(row.archiveId)} · ${str(row.originalCwd) || "—"}`,
					}),
				);
			}
			if (missing.length > 5) list.appendChild(h("div", { class: "sa-muted", text: `+${missing.length - 5}` }));
			refs.modalBody.appendChild(list);
		}

		const options = [
			["migrate", "restoreModeMigrate", "restoreModeMigrateDesc"],
			["original", "restoreModeOriginal", "restoreModeOriginalDesc"],
			["keep", "restoreModeKeepInVault", "restoreModeKeepInVaultDesc"],
		];
		for (const [mode, titleKey, descKey] of options) {
			refs.modalBody.appendChild(
				h(
					"button",
					{
						class: `sa-restore-option${plan.mode === mode ? " on" : ""}`,
						attrs: { type: "button", "aria-pressed": plan.mode === mode ? "true" : "false" },
						on: {
							click: () => {
								if (mode === "keep") {
									closeModal();
									return;
								}
								plan.mode = mode;
								plan.error = "";
								renderModal();
							},
						},
					},
					[h("span", { class: "sa-restore-opt-title", text: t(titleKey) }), h("span", { class: "sa-restore-opt-desc", text: t(descKey) })],
				),
			);
		}

		const keepCopyRow = () => {
			const checkbox = h("input", { attrs: { type: "checkbox" }, checked: plan.keepCopy });
			checkbox.addEventListener("change", () => {
				plan.keepCopy = checkbox.checked;
			});
			return h("label", { class: "sa-form-row inline" }, [checkbox, h("span", { text: t("restoreKeepCopy") })]);
		};

		if (plan.mode === "migrate") {
			const candidates = asArray(plan.preflight?.candidateProjects);
			if (candidates.length) {
				const select = h("select", { class: "sa-select" });
				select.appendChild(h("option", { value: "", text: t("restoreTargetPick") }));
				for (const cwd of candidates) select.appendChild(h("option", { value: cwd, text: cwd }));
				select.value = candidates.includes(plan.targetCwd) ? plan.targetCwd : "";
				select.addEventListener("change", () => {
					if (select.value) plan.targetCwd = select.value;
					renderModal();
				});
				refs.modalBody.appendChild(
					h("label", { class: "sa-form-row" }, [h("span", { class: "sa-label", text: t("restoreTargetPick") }), select]),
				);
			}
			const input = h("input", {
				class: "sa-input",
				value: plan.targetCwd,
				attrs: { type: "text", placeholder: t("restoreTargetPlaceholder"), spellcheck: "false" },
			});
			input.addEventListener("input", () => {
				plan.targetCwd = input.value;
			});
			refs.modalBody.appendChild(
				h("label", { class: "sa-form-row" }, [h("span", { class: "sa-label", text: t("restoreTargetCustom") }), input]),
			);
			if (plan.preflight?.currentCwd) {
				refs.modalBody.appendChild(
					h("div", { class: "sa-rule-meta", text: t("restoreTargetCurrent", { cwd: plan.preflight.currentCwd }) }),
				);
			}
			refs.modalBody.appendChild(keepCopyRow());
			const hasUniversal = preflightItems.some(
				(row) => row?.ok && row.adapter === "universal" && row.driverSessionId,
			);
			if (hasUniversal) {
				refs.modalBody.appendChild(h("div", { class: "sa-warn-banner", text: t("restoreUniversalNotice") }));
			}
		} else if (plan.mode === "original") {
			refs.modalBody.appendChild(keepCopyRow());
		}

		if (plan.error) refs.modalBody.appendChild(h("div", { class: "sa-restore-err", text: plan.error }));
		if (plan.busy) {
			refs.modalBody.appendChild(
				h("div", { class: "sa-loading" }, [h("span", { class: "sa-spinner" }), h("span", { text: t("loading") })]),
			);
		}

		refs.modalFoot.appendChild(modalButton(t("restoreActionClose"), closeModal, "ghost"));
		if (plan.mode !== "keep") {
			const run = modalButton(
				plan.mode === "migrate" ? t("restoreActionMigrate") : t("restoreActionOriginal"),
				() => void executeRestorePlan(),
				"primary",
			);
			run.disabled = plan.busy;
			refs.modalFoot.appendChild(run);
		}
	}

	function renderModal() {
		const open = Boolean(state.modal);
		refs.overlay.classList.toggle("sa-hidden", !open);
		if (!open) return;
		if (state.modal === "confirm") renderConfirmModal();
		else if (state.modal === "batch") renderBatchModal();
		else if (state.modal === "rules") renderRulesModal();
		else if (state.modal === "restore") renderRestoreModal();
	}

	// ── 数据加载
	async function loadMeta() {
		try {
			state.metaCtl?.abort();
		} catch {
			/* ignore */
		}
		const ctl = new AbortController();
		state.metaCtl = ctl;
		const res = await api.getMeta(ctl.signal);
		if (!mounted || state.metaCtl !== ctl) return;
		state.metaCtl = null;
		if (res.ok) state.meta = res.meta ?? res;
		renderTop();
		renderLeft();
	}

	async function loadList(reset) {
		const ctl = new AbortController();
		try {
			state.listCtl?.abort();
		} catch {
			/* ignore */
		}
		state.listCtl = ctl;
		if (reset) {
			state.offset = 0;
			state.items = [];
			state.total = 0;
			state.selected.clear();
		}
		state.loading = true;
		state.errorCode = null;
		renderList();
		const params = {
			bucket: state.bucket,
			q: state.q || undefined,
			cwd: state.cwd !== "all" ? state.cwd : undefined,
			engine: state.engine !== "all" ? state.engine : undefined,
			role: state.role !== "all" ? state.role : undefined,
			limit: state.limit,
			offset: state.offset,
		};
		const res = await api.listItems(params, ctl.signal);
		if (!mounted || state.listCtl !== ctl) return;
		state.listCtl = null;
		state.loading = false;
		if (res.ok) {
			const { items, total } = normalizeList(res);
			state.items = reset ? items : [...state.items, ...items];
			state.total = total;
			state.offset = state.items.length;
			state.errorCode = null;
		} else if (res.code !== "aborted") {
			state.errorCode = res.code ?? "request-failed";
		}
		renderList();
		renderLeft();
	}

	async function loadDetail(id) {
		if (!id) return;
		try {
			state.detailCtl?.abort();
		} catch {
			/* ignore */
		}
		const ctl = new AbortController();
		state.detailCtl = ctl;
		state.reader.loading = true;
		state.reader.error = null;
		state.reader.subagentDetails = {};
		renderReaderPane();
		const res = await api.getItemDetail(id, null, ctl.signal);
		if (!mounted || state.detailCtl !== ctl) return;
		state.detailCtl = null;
		state.reader.loading = false;
		if (!res.ok) {
			state.reader.error = errorText(res.code);
			renderReaderPane();
			return;
		}
		const detail = normalizeDetail(res);
		if (!detail) {
			state.reader.error = errorText("not-found");
			renderReaderPane();
			return;
		}
		const main = detail.branches.find((branch) => branch && (branch.isMain === true || branch.isMain === 1));
		state.reader.detail = detail;
		state.reader.selectedBranchId = str(main?.leafId) || null;
		state.reader.search = "";
		state.reader.editing = false;
		state.reader.draft = null;
		state.reader.error = null;
		renderReaderPane();
	}

	async function loadSubagentRun(runId) {
		const detail = state.reader.detail;
		if (!detail || !runId) return;
		if (state.reader.subagentDetails[runId]?.data) {
			delete state.reader.subagentDetails[runId];
			renderReaderPane();
			return;
		}
		state.reader.subagentDetails[runId] = { loading: true };
		renderReaderPane();
		const res = await api.getSubagentRun(itemId(detail), runId);
		if (!mounted) return;
		if (res.ok) state.reader.subagentDetails[runId] = { data: res.run ?? res.data ?? res };
		else state.reader.subagentDetails[runId] = { error: errorText(res.code) };
		renderReaderPane();
	}

	async function loadActive() {
		state.activeLoading = true;
		state.activeItems = null;
		state.activeSelected.clear();
		if (state.modal === "batch") renderModal();
		const res = await api.listActive(state.batchScopeAll ? { cwd: "all" } : {});
		if (!mounted) return;
		state.activeLoading = false;
		if (res.ok) {
			state.batchScopeCwd = str(res.scopeCwd);
			state.activeItems = asArray(res.items ?? res.active ?? res.sessions ?? res.data);
		} else {
			state.activeItems = [];
			toast(t("toastArchiveFailed", { error: errorText(res.code) }), "error");
		}
		if (state.modal === "batch") renderModal();
	}

	async function loadRules() {
		state.rulesLoading = true;
		if (state.modal === "rules") renderModal();
		const res = await api.listRules();
		if (!mounted) return;
		state.rulesLoading = false;
		state.rulesLoaded = true;
		if (res.ok) state.rules = asArray(res.rules ?? res.items ?? res.data);
		else toast(errorText(res.code), "error");
		if (state.modal === "rules") renderModal();
	}

	// ── 操作
	function triggerDownload(url, detail) {
		const link = document.createElement("a");
		link.href = url;
		link.rel = "noopener";
		link.download = "";
		link.style.display = "none";
		(document.body ?? document.documentElement).appendChild(link);
		link.click();
		link.remove();
		toast(t("toastExportStarted"));
		if (detail) state.reader.lastExported = itemId(detail);
	}

	async function performRestore(ids, plan) {
		const preflightItems = asArray(plan?.preflight?.items);
		const orderedIds =
			plan?.mode === "migrate"
				? [...ids].sort((a, b) => {
						const rowA = preflightItems.find((entry) => str(entry?.archiveId) === str(a));
						const rowB = preflightItems.find((entry) => str(entry?.archiveId) === str(b));
						const missA = rowA?.ok === true && rowA.cwdExists === false ? 0 : 1;
						const missB = rowB?.ok === true && rowB.cwdExists === false ? 0 : 1;
						return missA - missB;
					})
				: [...ids];
		const results = [];
		for (const id of orderedIds) {
			const row = preflightItems.find((entry) => str(entry?.archiveId) === str(id));
			const body = { archiveId: id, conflictPolicy: "rename", restoreSubagents: true };
			if (plan) body.keepCopy = plan.keepCopy === true;
			if (plan?.mode === "migrate" && row?.ok === true && row.cwdExists === false) {
				body.targetCwd = str(plan.targetCwd).trim();
			}
			const res = await api.restoreArchive(body);
			if (!mounted) return { ok: false, error: t("errAborted"), results };
			if (!res.ok) {
				const code = str(res.code) || "unknown";
				const detail = res.targetCwd ? `${errorText(code)}（${res.targetCwd}）` : errorText(code);
				return { ok: false, error: detail, code, results };
			}
			results.push(res);
		}
		return { ok: true, results };
	}

	function afterRestore(result) {
		const migrated = result.results.find((entry) => entry.migrated === true);
		const keptAny = result.results.some((entry) => entry.keptCopy === true);
		if (migrated) {
			const cwd = str(migrated.restoredCwd) || str(migrated.restoredPath);
			toast(
				t(migrated.keptCopy === true ? "toastRestoreMigrated" : "toastRestoreMigratedMoved", { cwd }),
				"success",
			);
		} else if (keptAny) {
			toast(t("toastRestoreKeptCopy"), "success");
		} else {
			toast(t("toastRestoreDone"), "success");
		}
		state.selected.clear();
		const readerId = state.reader.detail ? itemId(state.reader.detail) : "";
		if (readerId) {
			const forReader = result.results.find((entry) => str(entry.archiveId) === readerId);
			if (forReader && forReader.keptCopy !== true) resetReader();
		}
		refreshAll();
	}

	async function executeRestorePlan() {
		const plan = state.restorePlan;
		if (!plan || plan.busy) return;
		if (plan.mode === "keep") {
			closeModal();
			return;
		}
		if (plan.mode === "migrate" && !str(plan.targetCwd).trim()) {
			plan.error = t("errTargetCwdMissing");
			renderModal();
			return;
		}
		plan.busy = true;
		plan.error = "";
		renderModal();
		const result = await performRestore(plan.ids, plan);
		if (!mounted) return;
		if (!result.ok) {
			if (result.results.length) {
				const done = new Set(result.results.map((entry) => str(entry?.archiveId)));
				plan.ids = plan.ids.filter((id) => !done.has(str(id)));
				refreshAll();
			}
			plan.busy = false;
			plan.error = result.error;
			renderModal();
			return;
		}
		closeModal();
		afterRestore(result);
	}

	async function doRestore(detail) {
		const id = itemId(detail);
		if (!id) return;
		const preflight = await api.preflightRestore({ archiveId: id });
		if (!mounted) return;
		if (!preflight.ok) {
			toast(t("toastRestoreFailed", { error: errorText(preflight.code) }), "error");
			return;
		}
		if (preflight.allCwdExist === true) {
			const result = await performRestore([id], null);
			if (!mounted) return;
			if (!result.ok) {
				toast(t("toastRestoreFailed", { error: result.error }), "error");
				return;
			}
			afterRestore(result);
			return;
		}
		openRestoreModal([id], preflight);
	}

	async function doBatchRestore(ids) {
		if (!ids.length) return;
		const preflight = await api.preflightRestore({ archiveIds: ids });
		if (!mounted) return;
		if (!preflight.ok) {
			toast(t("toastRestoreFailed", { error: errorText(preflight.code) }), "error");
			return;
		}
		if (preflight.allCwdExist === true) {
			const result = await performRestore(ids, null);
			if (!mounted) return;
			if (!result.ok) {
				toast(t("toastRestoreFailed", { error: result.error }), "error");
				return;
			}
			afterRestore(result);
			return;
		}
		openRestoreModal(ids, preflight);
	}

	async function doPurge(ids) {
		if (!ids.length) {
			toast(t("toastNoSelection"), "error");
			return;
		}
		const res = await api.purgeArchives({ archiveIds: ids });
		if (!mounted) return;
		if (res.ok) {
			toast(t("toastPurgeDone", { n: ids.length }), "success");
			for (const id of ids) state.selected.delete(id);
			if (state.reader.detail && ids.includes(itemId(state.reader.detail))) resetReader();
			refreshAll();
		} else {
			toast(t("toastPurgeFailed", { error: errorText(res.code) }), "error");
		}
	}

	async function doUpdateMeta(id, patch) {
		const res = await api.updateItemMeta(id, patch);
		if (!mounted) return;
		if (res.ok) {
			if (state.reader.detail && itemId(state.reader.detail) === id) {
				state.reader.detail = { ...state.reader.detail, ...patch, tags: patch.tags ?? state.reader.detail.tags };
				state.reader.editing = false;
				state.reader.draft = null;
				renderReaderPane();
			}
			toast(t("toastMetaSaved"), "success");
			void loadList(true);
		} else {
			toast(t("toastMetaFailed", { error: errorText(res.code) }), "error");
		}
	}

	async function doBatchArchive() {
		const keys = new Set(state.activeSelected);
		const rows = (state.activeItems ?? []).filter((item) => keys.has(itemPath(item) || itemId(item)));
		if (!rows.length) {
			toast(t("toastNoSelection"), "error");
			return;
		}
		const res = await api.archiveSessions({
			targets: rows.map((item) => ({ pathOrId: itemPath(item), engine: itemEngine(item) })),
			includeFamily: state.batchIncludeFamily,
			includeSubagents: state.batchIncludeSubagents,
		});
		if (!mounted) return;
		if (res.ok) {
			toast(t("toastArchived"), "success");
			state.activeSelected.clear();
			refreshAll();
			void loadActive();
		} else {
			toast(t("toastArchiveFailed", { error: errorText(res.code) }), "error");
		}
	}

	async function doToggleMode() {
		if (!refs.modeBtn || refs.modeBtn.disabled) return;
		const currentMode = str(state.meta?.protectionMode ?? state.meta?.stats?.protectionMode ?? state.meta?.shadow?.mode);
		const isShadow = currentMode === "shadow" || bool(state.meta?.shadow?.enabled ?? state.meta?.shadowEnabled);
		const nextMode = isShadow ? "manual" : "shadow";
		refs.modeBtn.disabled = true;
		setText(refs.modeBtn, t("protectionSwitching"));
		const res = await api.callShadowAction({ action: "setMode", mode: nextMode });
		if (!mounted) return;
		refs.modeBtn.disabled = false;
		if (res.ok) {
			toast(t(nextMode === "shadow" ? "toastProtectionShadowOn" : "toastProtectionManualOn"), "success");
			refreshAll();
		} else {
			renderTop();
			toast(errorText(res.code), "error");
		}
	}

	async function doSync() {
		setText(refs.syncBtn, t("syncing"));
		refs.syncBtn.disabled = true;
		const res = await api.callShadowAction({ action: "sync" });
		if (!mounted) return;
		refs.syncBtn.disabled = false;
		setText(refs.syncBtn, t("syncNow"));
		if (res.ok) {
			toast(t("toastShadowSynced"), "success");
			refreshAll();
		} else {
			toast(errorText(res.code), "error");
		}
	}

	async function doRebuild() {
		refs.rebuildBtn.disabled = true;
		const res = await api.rebuildIndex();
		if (!mounted) return;
		refs.rebuildBtn.disabled = false;
		if (!res.ok) {
			toast(errorText(res.code), "error");
			return;
		}
		toast(t("toastRebuilt"), "success");
		if (state.rebuildTimer) clearTimeout(state.rebuildTimer);
		state.rebuildTimer = setTimeout(() => {
			state.rebuildTimer = null;
			refreshAll();
		}, 1200);
	}

	async function toggleRule(rule) {
		const res = await api.callRulesAction({ action: "upsert", rule: rulePayload({ ...rule, enabled: !rule.enabled }) });
		if (!mounted) return;
		if (res.ok) {
			toast(t("toastRulesSaved"), "success");
			void loadRules();
		} else {
			toast(errorText(res.code), "error");
		}
	}

	async function saveRule(values) {
		const payload = rulePayload(values);
		const res = await api.callRulesAction({ action: "upsert", rule: payload });
		if (!mounted) return;
		if (res.ok) {
			toast(t("toastRulesSaved"), "success");
			state.ruleDraft = null;
			void loadRules();
		} else {
			toast(errorText(res.code), "error");
		}
	}

	async function deleteRule(rule) {
		const id = rule.id;
		const res = await api.callRulesAction({ action: "delete", ruleId: id, id });
		if (!mounted) return;
		if (res.ok) {
			toast(t("toastRulesDeleted"), "success");
			if (state.rulePreviewFor === ruleKey(rule)) {
				state.rulePreview = null;
				state.rulePreviewFor = "";
			}
			void loadRules();
		} else {
			toast(errorText(res.code), "error");
		}
	}

	async function previewRule(values) {
		const payload = rulePayload(values);
		const res = await api.callRulesAction({ action: "preview", ruleId: payload.id, rule: payload });
		if (!mounted) return;
		if (res.ok) {
			state.rulePreview = normalizePreview(res);
			state.rulePreviewFor = ruleKey(values);
			toast(t("toastRulePreviewReady"));
			renderModal();
		} else {
			toast(errorText(res.code), "error");
		}
	}

	async function runRule(rule) {
		if (!state.rulePreview || state.rulePreviewFor !== ruleKey(rule)) {
			toast(t("rulesPreviewRequired"), "error");
			return;
		}
		openConfirm(t("confirmRuleRunTitle"), t("confirmRuleRunBody"), async () => {
			const res = await api.callRulesAction({ action: "run", ruleId: rule.id, rule: rulePayload(rule) });
			if (!mounted) return;
			if (res.ok) {
				const archived = num(res.archivedCount ?? res.archived ?? state.rulePreview.matchedCount);
				const skipped = num(res.skippedRunning ?? res.skipped ?? state.rulePreview.skippedRunning);
				toast(t("toastRuleRun", { archived, skipped }), "success");
				state.rulePreview = null;
				state.rulePreviewFor = "";
				state.modal = "rules";
				refreshAll();
				void loadRules();
			} else {
				toast(errorText(res.code), "error");
			}
		});
	}

	function refreshAll() {
		if (!mounted) return;
		void loadMeta();
		void loadList(true);
	}

	// ── 事件绑定
	on(refs.refreshBtn, "click", () => refreshAll());
	on(refs.batchBtn, "click", () => {
		state.activeItems = null;
		state.activeSelected.clear();
		openModal("batch");
		void loadActive();
	});
	on(refs.rulesBtn, "click", () => {
		openModal("rules");
		void loadRules();
	});
	on(refs.rebuildBtn, "click", () => void doRebuild());
	if (refs.modeBtn) on(refs.modeBtn, "click", () => void doToggleMode());
	on(refs.syncBtn, "click", () => void doSync());

	const debouncedSearch = debounce(() => {
		state.q = refs.searchInput.value.trim();
		state.selected.clear();
		state.offset = 0;
		resetReader();
		renderList();
		void loadList(true);
	}, SEARCH_DEBOUNCE_MS);
	on(refs.searchInput, "input", debouncedSearch);
	on(refs.searchClear, "click", () => {
		refs.searchInput.value = "";
		state.q = "";
		state.selected.clear();
		state.offset = 0;
		resetReader();
		renderList();
		void loadList(true);
		refs.searchInput.focus();
	});
	on(refs.loadMoreBtn, "click", () => {
		if (!state.loading) void loadList(false);
	});
	on(refs.overlay, "click", (event) => {
		if (event.target === refs.overlay) closeModal();
	});
	on(refs.modalClose, "click", closeModal);
	on(document, "keydown", (event) => {
		if (event.key === "Escape" && state.modal) closeModal();
	});

	// ── 生命周期 / 订阅
	offI18n = i18n.onChange(() => {
		if (!mounted) return;
		renderAll();
	});
	try {
		if (typeof ctx?.onData === "function") offData = ctx.onData(() => refreshAll());
	} catch {
		offData = null;
	}

	function renderAll() {
		renderTop();
		renderLeft();
		renderList();
		renderReaderPane();
		renderModal();
	}

	renderAll();
	void loadMeta();
	void loadList(true);

	activeInstance = {
		refreshAll,
		toast,
		cleanup,
	};

	function cleanup() {
		if (!mounted) return;
		mounted = false;
		for (const fn of cleanups.splice(0)) {
			try {
				fn();
			} catch {
				/* ignore */
			}
		}
		debouncedSearch.cancel();
		try {
			state.listCtl?.abort();
			state.metaCtl?.abort();
			state.detailCtl?.abort();
			state.subagentCtl?.abort();
		} catch {
			/* ignore */
		}
		if (state.toastTimer) clearTimeout(state.toastTimer);
		if (state.rebuildTimer) clearTimeout(state.rebuildTimer);
		state.toastTimer = null;
		state.rebuildTimer = null;
		try {
			offData?.();
		} catch {
			/* ignore */
		}
		try {
			offI18n?.();
		} catch {
			/* ignore */
		}
		try {
			i18n.destroy?.();
		} catch {
			/* ignore */
		}
		offData = null;
		offI18n = null;
		try {
			refs.overlay?.remove();
		} catch {
			/* ignore */
		}
		clear(container);
		if (activeInstance?.cleanup === cleanup) activeInstance = null;
	}

	return cleanup;
}

export default defineView({ mount });
