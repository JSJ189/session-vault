/**
 * session-vault · 只读对话阅读器
 *
 * `renderReader(container, state, handlers, i18n)` 是纯 DOM 组件：
 *  - 全部文本走 `textContent` / `createTextNode`，搜索命中用安全的 `<mark>` 节点切分；
 *  - 支持标题 / 标签 / 备注行内编辑（调用方持久化）；
 *  - 文件内分支切换（主分支 / 历史侧枝）；
 *  - thinking 与 toolCalls 折叠摘要；
 *  - 关联 subagent-runs 快照异步展开，已归档子代理一键跳转。
 */

import { h, clear, setText, formatBytes, formatTime, formatRelTime } from "./dom.mjs";

const ROLE_KEYS = {
	user: "msgRoleUser",
	assistant: "msgRoleAssistant",
	tool: "msgRoleTool",
	system: "msgRoleSystem",
	custom: "msgRoleCustom",
};

const ENGINE_LABEL_KEYS = {
	pi: "enginePi",
	agy: "engineAgy",
	claude: "engineClaude",
	codex: "engineCodex",
	opencode: "engineOpencode",
	dsh: "engineDsh",
};

const ROLE_LABEL_KEYS = {
	main: "roleBadgeMain",
	fork: "roleBadgeFork",
	subagent: "roleBadgeSubagent",
};

const REASON_KEYS = {
	manual: "reasonManual",
	rule: "reasonRule",
	cascade: "reasonCascade",
	shadow_deleted: "reasonShadow",
};

function t(i18n, key, vars) {
	try {
		return i18n?.t ? i18n.t(key, vars) : key;
	} catch {
		return key;
	}
}

function langOf(i18n) {
	try {
		return i18n?.lang === "en" ? "en" : "zh";
	} catch {
		return "zh";
	}
}

function asArray(value) {
	return Array.isArray(value) ? value : [];
}

function str(value) {
	return value === null || value === undefined ? "" : String(value);
}

function tagList(value) {
	if (Array.isArray(value)) return value.map((x) => str(x)).filter(Boolean);
	const raw = str(value).trim();
	if (!raw) return [];
	try {
		const parsed = JSON.parse(raw);
		if (Array.isArray(parsed)) return parsed.map((x) => str(x)).filter(Boolean);
	} catch {
		/* 不是 JSON：按逗号拆 */
	}
	return raw
		.split(/[,，]/)
		.map((x) => x.trim())
		.filter(Boolean);
}

function engineLabel(i18n, engine) {
	const key = ENGINE_LABEL_KEYS[String(engine ?? "").toLowerCase()];
	return key ? t(i18n, key) : str(engine) || t(i18n, "engineOther");
}

function roleLabel(i18n, role) {
	const key = ROLE_LABEL_KEYS[String(role ?? "").toLowerCase()];
	return key ? t(i18n, key) : str(role);
}

function reasonLabel(i18n, reason) {
	const key = REASON_KEYS[String(reason ?? "").toLowerCase()];
	return key ? t(i18n, key) : str(reason);
}

function compressionText(rawBytes, gzBytes) {
	const raw = Number(rawBytes) || 0;
	const gz = Number(gzBytes) || 0;
	if (raw <= 0 || gz <= 0 || gz > raw) return "—";
	return `${Math.max(0, Math.round((1 - gz / raw) * 100))}%`;
}

/** 安全高亮：把纯文本拆成 Text 与 `<mark>` 节点，绝不使用 innerHTML。 */
function appendHighlighted(parent, text, query) {
	const raw = str(text);
	const needle = str(query).trim();
	if (!needle) {
		parent.appendChild(document.createTextNode(raw));
		return 0;
	}
	const lower = raw.toLowerCase();
	const q = needle.toLowerCase();
	let from = 0;
	let count = 0;
	while (from <= raw.length) {
		const at = lower.indexOf(q, from);
		if (at < 0) {
			if (from < raw.length) parent.appendChild(document.createTextNode(raw.slice(from)));
			break;
		}
		if (at > from) parent.appendChild(document.createTextNode(raw.slice(from, at)));
		const mark = h("mark");
		mark.textContent = raw.slice(at, at + q.length);
		parent.appendChild(mark);
		count += 1;
		from = at + q.length;
	}
	return count;
}

function countMatches(text, query) {
	const needle = str(query).trim().toLowerCase();
	if (!needle) return 0;
	const hay = str(text).toLowerCase();
	let count = 0;
	let from = 0;
	while (from <= hay.length) {
		const at = hay.indexOf(needle, from);
		if (at < 0) break;
		count += 1;
		from = at + needle.length;
	}
	return count;
}

function metaItem(label, value) {
	const v = h("div", { class: "sa-meta-v" });
	if (value instanceof Node) v.appendChild(value);
	else v.textContent = str(value);
	return h("div", { class: "sa-meta-item" }, [h("div", { class: "sa-meta-k", text: label }), v]);
}

function badge(text, tone = "") {
	return h("span", { class: `sa-badge ${tone}`.trim(), text });
}

function actionButton(text, handler, tone = "") {
	return h("button", {
		class: `sa-btn ${tone}`.trim(),
		text,
		attrs: { type: "button" },
		on: { click: handler },
	});
}

function turnSort(a, b) {
	return (Number(a?.timestamp) || 0) - (Number(b?.timestamp) || 0);
}

/**
 * 渲染阅读器。
 * @param {HTMLElement} container 右栏容器
 * @param {{
 *   detail?: any,
 *   loading?: boolean,
 *   error?: string|null,
 *   selectedBranchId?: string|null,
 *   search?: string,
 *   editing?: boolean,
 *   draft?: { title?: string, tags?: string, note?: string },
 *   subagentDetails?: Record<string, any>,
 * }} state
 * @param {{
 *   onRestore?: (detail:any) => void,
 *   onExportMarkdown?: (detail:any) => void,
 *   onDownloadRaw?: (detail:any) => void,
 *   onPurge?: (detail:any) => void,
 *   onUpdateMeta?: (id:string, patch:{title?:string, tags?:string[], note?:string}) => void,
 *   onEditStart?: () => void,
 *   onEditCancel?: () => void,
 *   onLoadSubagent?: (runId:string) => void,
 *   onOpenArchive?: (archiveId:string) => void,
 *   onBranchChange?: (branchId:string) => void,
 * }} handlers
 * @param {{ t: Function, lang: string }} i18n
 */
export function renderReader(container, state = {}, handlers = {}, i18n = null) {
	if (!container) return;
	clear(container);

	const detail = state.detail ?? null;
	if (state.loading && !detail) {
		container.appendChild(
			h("div", { class: "sa-loading" }, [h("span", { class: "sa-spinner" }), h("span", { text: t(i18n, "loadingDetail") })]),
		);
		return;
	}
	if (state.error) {
		container.appendChild(h("div", { class: "sa-reader-error", text: str(state.error) }));
		if (!detail) return;
	}
	if (!detail) {
		container.appendChild(h("div", { class: "sa-empty", text: t(i18n, "emptyReader") }));
		return;
	}

	const lang = langOf(i18n);
	const inner = h("div", { class: "sa-reader-inner" });
	container.appendChild(inner);

	const view = {
		search: str(state.search),
		branchId: str(state.selectedBranchId),
	};

	const branches = asArray(detail.branches);
	const mainBranch = branches.find((b) => b && (b.isMain === true || b.isMain === 1)) ?? branches[0] ?? null;
	const mainId = str(mainBranch?.leafId) || "main";

	// ── 标题 + 行内编辑
	const titleRow = h("div", { class: "sa-reader-title-row" });
	const titleText = h("div", { class: "sa-reader-title", text: str(detail.title) || t(i18n, "readerTitle") });
	titleRow.appendChild(titleText);
	if (!state.editing) {
		titleRow.appendChild(actionButton(t(i18n, "readerEditMeta"), () => handlers.onEditStart?.(), "small ghost"));
	}
	inner.appendChild(titleRow);

	if (state.editing) {
		const titleInput = h("input", {
			class: "sa-input",
			value: str(state.draft?.title ?? detail.title),
			attrs: { type: "text", placeholder: t(i18n, "readerTitlePlaceholder") },
		});
		const tagsInput = h("input", {
			class: "sa-input",
			value: str(state.draft?.tags ?? tagList(detail.tags).join(", ")),
			attrs: { type: "text", placeholder: t(i18n, "readerTagsPlaceholder") },
		});
		const noteInput = h("textarea", {
			class: "sa-textarea",
			attrs: { placeholder: t(i18n, "readerNotePlaceholder") },
		});
		noteInput.value = str(state.draft?.note ?? detail.summary ?? detail.note ?? "");
		const form = h("div", { class: "sa-edit-form" }, [
			h("label", { class: "sa-form-row" }, [h("span", { class: "sa-label", text: t(i18n, "readerTitle") }), titleInput]),
			h("label", { class: "sa-form-row" }, [h("span", { class: "sa-label", text: t(i18n, "readerTags") }), tagsInput]),
			h("label", { class: "sa-form-row" }, [h("span", { class: "sa-label", text: t(i18n, "readerNote") }), noteInput]),
			h("div", { class: "sa-actions" }, [
				actionButton(t(i18n, "save"), () => {
					handlers.onUpdateMeta?.(detail.id, {
						title: String(titleInput.value ?? "").trim(),
						tags: String(tagsInput.value ?? "")
							.split(/[,，]/)
							.map((x) => x.trim())
							.filter(Boolean),
						note: String(noteInput.value ?? "").trim(),
					});
				}, "primary"),
				actionButton(t(i18n, "cancel"), () => handlers.onEditCancel?.(), "ghost"),
			]),
		]);
		inner.appendChild(form);
	}

	// ── 元信息
	const badges = h("div", { class: "sa-item-badges" }, [
		badge(engineLabel(i18n, detail.engine), "accent"),
		badge(roleLabel(i18n, detail.role), String(detail.role) === "main" ? "main" : String(detail.role) === "fork" ? "fork" : "subagent"),
	]);
	if (detail.pinned) badges.appendChild(badge("★", "amber"));
	if (detail.cwdExists === false) badges.appendChild(badge(t(i18n, "readerCwdMissingBadge"), "amber"));
	inner.appendChild(badges);

	const metaGrid = h("div", { class: "sa-meta-grid" }, [
		metaItem(t(i18n, "readerProject"), str(detail.cwd) || "—"),
		metaItem(t(i18n, "readerMessages"), String(Number(detail.messageCount) || asArray(detail.turns).length || 0)),
		metaItem(t(i18n, "readerBranches"), String(Number(detail.branchCount) || branches.length || 1)),
		metaItem(
			i18n?.t ? `${t(i18n, "readerOriginal")} → ${t(i18n, "readerCompressed")}` : "Original → Compressed",
			`${formatBytes(detail.rawBytes) || "—"} → ${formatBytes(detail.gzBytes) || "—"} · ${compressionText(detail.rawBytes, detail.gzBytes)}`,
		),
		metaItem(t(i18n, "readerSha"), str(detail.sha256).slice(0, 16) || "—"),
		metaItem(t(i18n, "readerReason"), reasonLabel(i18n, detail.reason)),
		metaItem(t(i18n, "readerArchivedAt"), `${formatTime(detail.archivedAt, lang) || "—"}${detail.archivedAt ? ` · ${formatRelTime(detail.archivedAt, lang)}` : ""}`),
		metaItem(t(i18n, "readerPath"), str(detail.originalPath) || "—"),
	]);
	inner.appendChild(metaGrid);
	if (detail.cwdExists === false) {
		inner.appendChild(
			h("div", { class: "sa-warn-banner", text: t(i18n, "readerCwdMissingBanner", { cwd: str(detail.cwd) }) }),
		);
	}

	// ── 操作条
	let purgeArmed = false;
	const purgeBtn = actionButton(t(i18n, "readerPurge"), () => {
		if (!purgeArmed) {
			purgeArmed = true;
			purgeBtn.textContent = t(i18n, "readerPurgeAgain");
			purgeBtn.classList.add("danger");
			setTimeout(() => {
				if (!purgeBtn.isConnected) return;
				purgeArmed = false;
				purgeBtn.textContent = t(i18n, "readerPurge");
			}, 5000);
			return;
		}
		handlers.onPurge?.(detail);
	}, "danger");
	const actions = h("div", { class: "sa-actions" }, [
		actionButton(t(i18n, "readerRestore"), () => handlers.onRestore?.(detail), "primary"),
		actionButton(t(i18n, "readerExportMd"), () => handlers.onExportMarkdown?.(detail)),
		actionButton(t(i18n, "readerDownloadRaw"), () => handlers.onDownloadRaw?.(detail)),
		purgeBtn,
	]);
	inner.appendChild(actions);

	// ── 分支切换器
	const branchTabs = h("div", { class: "sa-branch-tabs", attrs: { role: "tablist" } });
	inner.appendChild(branchTabs);

	function activeBranchId() {
		if (view.branchId) return view.branchId;
		return mainId;
	}

	function turnsForActiveBranch() {
		const all = asArray(detail.turns).slice();
		if (!branches.length || branches.length <= 1) return all.sort(turnSort);
		const active = activeBranchId();
		if (active === mainId) {
			const mainOnly = all.filter((turn) => turn?.isMainBranch !== false);
			return (mainOnly.length ? mainOnly : all).sort(turnSort);
		}
		// 侧枝 = 共享主路径 + 该叶子独有节点
		return all.filter((turn) => turn?.isMainBranch !== false || str(turn?.branchId) === active).sort(turnSort);
	}

	function renderBranchTabs() {
		clear(branchTabs);
		if (branches.length <= 1) {
			branchTabs.classList.add("sa-hidden");
			return;
		}
		branchTabs.classList.remove("sa-hidden");
		branches.forEach((branch, index) => {
			const id = str(branch?.leafId) || `branch-${index}`;
			const isMain = Boolean(branch?.isMain) || id === mainId;
			const label = str(branch?.label) || t(i18n, "readerBranchTab", { n: index + 1 });
			const tab = h("button", {
				class: `sa-branch-tab${activeBranchId() === id ? " on" : ""}`,
				attrs: { type: "button", role: "tab", "aria-selected": activeBranchId() === id ? "true" : "false" },
				on: {
					click: () => {
						view.branchId = id;
						renderBranchTabs();
						renderTimeline();
						handlers.onBranchChange?.(id);
					},
				},
			}, [
				h("span", { text: label }),
				badge(isMain ? t(i18n, "readerBranchMain") : t(i18n, "readerBranchSide"), isMain ? "green" : "amber"),
				h("span", { class: "sa-muted", text: `${Number(branch?.messageCount) || 0}` }),
			]);
			branchTabs.appendChild(tab);
		});
	}

	// ── 搜索
	const searchInput = h("input", {
		class: "sa-input",
		value: view.search,
		attrs: { type: "search", placeholder: t(i18n, "readerSearchPlaceholder"), spellcheck: "false" },
	});
	const matchNote = h("span", { class: "sa-muted", text: "" });
	const searchRow = h("div", { class: "sa-search" }, [searchInput, matchNote]);
	inner.appendChild(searchRow);

	const timeline = h("div", { class: "sa-timeline" });
	inner.appendChild(timeline);

	function renderTurn(turn) {
		const role = ["user", "assistant", "tool", "system", "custom"].includes(str(turn?.role)) ? str(turn.role) : "custom";
		const article = h("article", { class: `sa-turn ${role}` });
		const head = h("div", { class: "sa-turn-head" }, [
			h("span", { class: "sa-role", text: t(i18n, ROLE_KEYS[role] ?? "msgRoleCustom") }),
		]);
		if (turn?.timestamp) {
			head.appendChild(h("span", { class: "sa-turn-time", text: formatTime(turn.timestamp, lang) }));
		}
		if (turn?.model) head.appendChild(h("span", { class: "sa-turn-model", text: str(turn.model) }));
		if (turn?.isMainBranch === false) head.appendChild(badge(t(i18n, "readerBranchSide"), "amber"));
		article.appendChild(head);

		const body = h("div", { class: "sa-turn-body" });
		appendHighlighted(body, turn?.text ?? "", view.search);
		article.appendChild(body);

		const thinking = str(turn?.thinking).trim();
		if (thinking) {
			const details = h("details", { class: "sa-think" }, [
				h("summary", { text: t(i18n, "readerThinking") }),
				h("div", { text: thinking }),
			]);
			article.appendChild(details);
		}

		const toolCalls = asArray(turn?.toolCalls);
		if (toolCalls.length) {
			const tools = h("div", { class: "sa-tools" });
			for (const call of toolCalls) {
				const name = str(call?.name) || "tool";
				const summary = str(call?.summary);
				const line = h("div", { class: `sa-tool${call?.isError ? " err" : ""}` }, [h("b", { text: name })]);
				if (summary) line.appendChild(document.createTextNode(` — ${summary}`));
				tools.appendChild(line);
			}
			const details = h("details", { class: "sa-think" }, [
				h("summary", { text: `${t(i18n, "readerToolCalls")} (${toolCalls.length})` }),
				tools,
			]);
			article.appendChild(details);
		}
		return article;
	}

	function renderTimeline() {
		clear(timeline);
		const query = view.search.trim();
		const turns = turnsForActiveBranch();
		let matches = 0;
		if (!turns.length) {
			timeline.appendChild(h("div", { class: "sa-empty", text: t(i18n, "emptyReader") }));
		}
		for (const turn of turns) {
			if (query) {
				matches += countMatches(turn?.text, query);
				matches += countMatches(turn?.thinking, query);
			}
			timeline.appendChild(renderTurn(turn));
		}
		if (query) {
			setText(matchNote, matches ? t(i18n, "readerMatches", { n: matches }) : t(i18n, "readerNoMatches"));
		} else {
			setText(matchNote, "");
		}
	}

	searchInput.addEventListener("input", () => {
		view.search = searchInput.value;
		renderTimeline();
	});

	renderBranchTabs();
	renderTimeline();

	// ── 关联子代理
	const runs = asArray(detail.subagentRuns);
	const linked = [
		...asArray(detail.linkedSubagents),
		...asArray(detail.relatedArchives),
		...asArray(detail.subagentArchives),
	].filter((item) => item && item.id);

	if (runs.length || linked.length) {
		const section = h("section", { class: "sa-subagents" }, [h("h3", { class: "sa-section-title", text: t(i18n, "readerSubagents") })]);
		if (runs.length) {
			section.appendChild(h("div", { class: "sa-section-title sa-muted", text: t(i18n, "readerSubagentRuns") }));
			for (const run of runs) {
				const runId = str(run?.runId ?? run?.id);
				const row = h("div", { class: "sa-sub-row" });
				const head = h("div", { class: "sa-sub-head" }, [
					h("span", { class: "sa-sub-title", text: str(run?.title) || runId || "subagent" }),
					badge(str(run?.type) || "general", "accent"),
				]);
				if (run?.model) head.appendChild(badge(str(run.model), "plain"));
				if (run?.state) head.appendChild(badge(str(run.state)));
				row.appendChild(head);
				const preview = str(run?.outputPreview ?? run?.promptPreview);
				if (preview) row.appendChild(h("div", { class: "sa-sub-preview", text: preview }));

				const mark = h("div", { class: "sa-sub-body" });
				const detailState = state.subagentDetails?.[runId];
				if (detailState?.loading) {
					mark.appendChild(h("div", { class: "sa-loading", text: t(i18n, "readerSubagentLoading") }));
				} else if (detailState?.error) {
					mark.appendChild(h("div", { class: "sa-reader-error", text: t(i18n, "readerSubagentFailed", { error: str(detailState.error) }) }));
				} else if (detailState?.data) {
					const data = detailState.data?.run ?? detailState.data;
					const prompt = str(data?.prompt ?? data?.promptPreview);
					const output = str(data?.output ?? data?.outputPreview);
					if (prompt) {
						mark.appendChild(h("div", { class: "sa-label", text: t(i18n, "readerSubagentPrompt") }));
						mark.appendChild(h("pre", { text: prompt }));
					}
					if (output) {
						mark.appendChild(h("div", { class: "sa-label", text: t(i18n, "readerSubagentOutput") }));
						mark.appendChild(h("pre", { text: output }));
					}
					const events = asArray(data?.events);
					if (events.length) {
						mark.appendChild(h("div", { class: "sa-label", text: t(i18n, "readerSubagentEvents") }));
						const lines = events.map((event) =>
							typeof event === "string" ? event : `${str(event?.type ?? event?.kind ?? "event")} ${str(event?.text ?? event?.summary ?? "")}`.trim(),
						);
						mark.appendChild(h("pre", { text: lines.join("\n") }));
					}
				}
				row.appendChild(mark);
				row.appendChild(
					h("div", { class: "sa-actions" }, [
						actionButton(
							detailState?.data ? t(i18n, "readerSubagentClose") : t(i18n, "readerSubagentOpen"),
							() => handlers.onLoadSubagent?.(runId),
							"small",
						),
					]),
				);
				section.appendChild(row);
			}
		}
		if (linked.length) {
			section.appendChild(h("div", { class: "sa-section-title sa-muted", text: t(i18n, "readerSubagentLinked") }));
			for (const item of linked) {
				const open = h("button", {
					class: "sa-sub-link",
					attrs: { type: "button" },
					on: { click: () => handlers.onOpenArchive?.(str(item.id)) },
				}, [
					h("span", { class: "sa-ellipsis", text: str(item.title) || str(item.id) }),
					badge(engineLabel(i18n, item.engine), "accent"),
					badge(roleLabel(i18n, item.role || "subagent")),
				]);
				section.appendChild(open);
			}
		}
		inner.appendChild(section);
	}

	// ── 标签 / 备注（只读展示）
	const tags = tagList(detail.tags);
	if (tags.length) {
		const wrap = h("div", { class: "sa-item-badges" }, tags.map((tag) => badge(tag, "plain")));
		inner.appendChild(wrap);
	}
	const note = str(detail.summary ?? detail.note).trim();
	if (note) {
		inner.appendChild(h("div", { class: "sa-muted sa-break", text: note }));
	}
}
