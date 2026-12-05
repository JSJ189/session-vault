import { join } from "node:path";
import { parseArchivedBlob } from "./adapters/index.mjs";
import { readBundledSubagentRun } from "./adapters/subagent-runs.mjs";

const SEARCH_DEFAULT_LIMIT = 10;
const SEARCH_MAX_LIMIT = 30;
const READ_DEFAULT_LIMIT = 20;
const READ_MAX_LIMIT = 50;
const TURN_TEXT_CAP = 4000;
const TURN_THINKING_CAP = 1000;
const TOOL_SUMMARY_CAP = 500;

function str(value) {
	return value === null || value === undefined ? "" : String(value);
}

function clampInt(value, fallback, min, max) {
	const n = Number(value);
	if (!Number.isFinite(n)) return fallback;
	return Math.min(Math.max(Math.trunc(n), min), max);
}

function truncate(value, cap) {
	const text = str(value);
	if (text.length <= cap) return text;
	return `${text.slice(0, cap)}…`;
}

function toolResult(payload) {
	return {
		content: [{ type: "text", text: JSON.stringify(payload) }],
		details: payload,
	};
}

function failure(code, error, extra) {
	return toolResult({ ok: false, code, error, ...(extra && typeof extra === "object" ? extra : {}) });
}

function publicItem(item) {
	if (!item) return null;
	return {
		archiveId: item.id,
		id: item.id,
		bucket: item.bucket,
		engine: item.engine,
		adapter: item.adapter,
		role: item.role,
		sessionId: item.sessionId,
		title: item.title,
		firstMessage: item.firstMessage,
		summary: item.summary,
		tags: item.tags,
		pinned: item.pinned,
		cwd: item.cwd,
		originalPath: item.originalPath,
		rawBytes: item.rawBytes,
		gzBytes: item.gzBytes,
		sha256: item.sha256,
		messageCount: item.messageCount,
		branchCount: item.branchCount,
		lineageRootId: item.lineageRootId,
		parentArchiveId: item.parentArchiveId,
		subagentRunsCount: item.subagentRunsCount,
		driverSessionId: item.driverSessionId,
		archivedAt: item.archivedAt,
		updatedAt: item.updatedAt,
		expiresAt: item.expiresAt,
		reason: item.reason,
	};
}

function branchList(branches) {
	return (Array.isArray(branches) ? branches : []).map((branch) => ({
		leafId: branch.leafId,
		isMain: branch.isMain === true,
		messageCount: Number(branch.messageCount ?? 0),
		lastTimestamp: Number(branch.lastTimestamp ?? 0),
		label: branch.label,
	}));
}

function normalizeTurn(turn, includeToolResults) {
	const toolCalls = [];
	if (Array.isArray(turn.toolCalls)) {
		for (const call of turn.toolCalls) {
			toolCalls.push({
				name: str(call?.name),
				summary: truncate(call?.summary, TOOL_SUMMARY_CAP),
				isError: call?.isError === true,
			});
		}
	}
	const normalized = {
		id: turn.id,
		role: turn.role,
		timestamp: Number(turn.timestamp ?? 0),
		branchId: turn.branchId,
		isMainBranch: turn.isMainBranch !== false,
		model: turn.model,
		text: truncate(turn.text, TURN_TEXT_CAP),
	};
	if (turn.thinking) normalized.thinking = truncate(turn.thinking, TURN_THINKING_CAP);
	if (includeToolResults && toolCalls.length) normalized.toolCalls = toolCalls;
	return normalized;
}

function turnHaystack(turn) {
	const parts = [str(turn.text), str(turn.thinking)];
	if (Array.isArray(turn.toolCalls)) {
		for (const call of turn.toolCalls) parts.push(str(call?.name), str(call?.summary));
	}
	return parts.join("\n").toLowerCase();
}

async function loadSession(ctx, item) {
	return parseArchivedBlob(
		join(ctx.paths.vaultDir, item.blobRelPath),
		item.adapter,
		item.engine,
		item.originalPath,
	);
}

async function archiveSearch(ctx, rawParams) {
	if (!ctx?.store) return { ok: false, code: "no-store", error: "归档索引不可用" };
	const params = rawParams && typeof rawParams === "object" ? rawParams : {};
	const query = str(params.query).trim();
	const cwd = str(params.cwd).trim();
	const scope = params.scope === "all" || params.scope === "project" ? params.scope : cwd ? "project" : "all";
	const engine = str(params.engine).trim();
	const role = ["main", "fork", "subagent", "all"].includes(str(params.role)) ? str(params.role) : "all";
	const includeSubagents = ["none", "linked", "all"].includes(str(params.includeSubagents))
		? str(params.includeSubagents)
		: "linked";
	const includeTrash = params.includeTrash === true;
	const limit = clampInt(params.limit, SEARCH_DEFAULT_LIMIT, 1, SEARCH_MAX_LIMIT);
	const fromTs = Number.isFinite(Number(params.fromTs)) ? Number(params.fromTs) : undefined;
	const toTs = Number.isFinite(Number(params.toTs)) ? Number(params.toTs) : undefined;

	const searchOptions = {
		q: query,
		limit: 100,
		offset: 0,
		includeTrash,
		bucket: includeTrash ? undefined : "vault",
	};
	if (scope === "project" && cwd) searchOptions.cwd = cwd;
	if (engine && engine !== "all") searchOptions.engine = engine;
	if (role !== "all") searchOptions.role = role;
	if (includeSubagents === "none") searchOptions.includeSubagents = "none";
	if (fromTs !== undefined) searchOptions.fromTs = fromTs;
	if (toTs !== undefined) searchOptions.toTs = toTs;

	let result;
	try {
		result = ctx.store.searchArchives(searchOptions);
	} catch (err) {
		return { ok: false, code: "search-failed", error: err?.message ?? String(err) };
	}
	let items = Array.isArray(result.items) ? result.items.slice() : [];
	if (fromTs !== undefined) items = items.filter((item) => Number(item.archivedAt ?? 0) >= fromTs);
	if (toTs !== undefined) items = items.filter((item) => Number(item.archivedAt ?? 0) <= toTs);
	const beforeFilter = items.length;

	if (includeSubagents === "none") {
		items = items.filter((item) => item.role !== "subagent");
	} else if (includeSubagents === "linked") {
		const mainIds = new Set();
		const lineages = new Set();
		for (const item of items) {
			if (item.role !== "subagent") {
				mainIds.add(item.id);
				if (item.lineageRootId) lineages.add(item.lineageRootId);
			}
		}
		const linked = items.filter(
			(item) =>
				item.role !== "subagent" ||
				(item.parentArchiveId && mainIds.has(item.parentArchiveId)) ||
				(item.lineageRootId && lineages.has(item.lineageRootId)),
		);
		items = linked.length > 0 ? linked : items;
	}

	if (query && items.length > 1) {
		items.sort((a, b) => Number(b.score ?? 0) - Number(a.score ?? 0) || Number(b.archivedAt) - Number(a.archivedAt));
	} else if (!query) {
		items.sort((a, b) => Number(b.archivedAt) - Number(a.archivedAt));
	}

	const total = items.length;
	items = items.slice(0, limit).map((item) => ({
		archiveId: item.id,
		id: item.id,
		title: item.title,
		engine: item.engine,
		role: item.role,
		cwd: item.cwd,
		archivedAt: item.archivedAt,
		updatedAt: item.updatedAt,
		messageCount: item.messageCount,
		branchCount: item.branchCount,
		subagentRunsCount: item.subagentRunsCount,
		snippet: truncate(item.snippet ?? item.summary ?? item.firstMessage, 600),
		inSideBranch: item.inSideBranch === true,
		lineageRootId: item.lineageRootId,
		parentArchiveId: item.parentArchiveId,
		pinned: item.pinned === true,
	}));

	return {
		ok: true,
		query,
		scope,
		limit,
		total,
		returned: items.length,
		filteredFrom: beforeFilter,
		mode: result.mode,
		items,
	};
}

async function readSubagentRun(ctx, item, runId) {
	if (!item.subagentBundleRelPath) {
		return { ok: false, code: "not-found", error: "该归档没有随附子代理运行快照" };
	}
	const refs = ctx.store.getSubagentRunRefs(item.id);
	let ref = refs.find((entry) => str(entry.runId) === str(runId));
	if (!ref) {
		// Bundle files may exist without an indexed ref when rebuilding older vaults.
		ref = refs.find((entry) => str(entry.bundleFile).startsWith(`${runId}.`));
	}
	if (!ref) {
		return {
			ok: false,
			code: "not-found",
			error: `找不到子代理运行：${runId}`,
			available: refs.map((entry) => entry.runId),
		};
	}
	const bundleDir = join(ctx.paths.vaultDir, item.subagentBundleRelPath);
	let snapshot;
	try {
		snapshot = await readBundledSubagentRun(bundleDir, ref.bundleFile);
	} catch (err) {
		return { ok: false, code: "bundle-missing", error: err?.message ?? String(err) };
	}
	if (!snapshot) return { ok: false, code: "bundle-missing", error: "子代理快照为空或损坏" };
	const status = snapshot.status && typeof snapshot.status === "object" ? snapshot.status : {};
	const events = Array.isArray(snapshot.events) ? snapshot.events.slice(0, 1000) : [];
	return {
		ok: true,
		mode: "subagent_run",
		archiveId: item.id,
		runId: ref.runId,
		title: str(status.title) || ref.title || ref.runId,
		type: str(status.type ?? ref.type) || "general",
		state: str(status.state ?? ref.state) || "done",
		model: str(status.model ?? ref.model) || undefined,
		template: status.template ?? ref.template ?? undefined,
		prompt: truncate(status.prompt ?? ref.promptPreview, 12000),
		output: truncate(status.outputTail ?? status.error ?? ref.outputPreview, 12000),
		events,
		eventsTruncated: snapshot.eventsTruncated === true || events.length !== (snapshot.events?.length ?? events.length),
		status,
		item: publicItem(item),
	};
}

async function archiveRead(ctx, rawParams) {
	if (!ctx?.store) return { ok: false, code: "no-store", error: "归档索引不可用" };
	const params = rawParams && typeof rawParams === "object" ? rawParams : {};
	const archiveId = str(params.archiveId).trim();
	if (!archiveId) return { ok: false, code: "invalid", error: "缺少 archiveId" };
	const item = ctx.store.getArchiveById(archiveId);
	if (!item) return { ok: false, code: "not-found", error: `归档不存在：${archiveId}` };
	const subagentRunId = str(params.subagentRunId).trim();
	if (subagentRunId) return readSubagentRun(ctx, item, subagentRunId);

	const mode = ["summary", "turns", "around_match"].includes(str(params.mode)) ? str(params.mode) : "turns";
	const branchId = str(params.branchId).trim() || "all";
	const includeToolResults = params.includeToolResults === true;
	const offset = clampInt(params.offset, 0, 0, 1_000_000);
	const limit = clampInt(params.limit, READ_DEFAULT_LIMIT, 1, READ_MAX_LIMIT);

	let session;
	try {
		session = await loadSession(ctx, item);
	} catch (err) {
		return { ok: false, code: "blob-missing", error: err?.message ?? String(err) };
	}
	const refs = ctx.store.getSubagentRunRefs(item.id);
	let turns = Array.isArray(session.turns) ? session.turns.slice() : [];
	if (branchId !== "all") turns = turns.filter((turn) => str(turn.branchId) === branchId);
	if (!includeToolResults) turns = turns.filter((turn) => turn.role !== "tool");
	turns.sort((a, b) => Number(a.timestamp ?? 0) - Number(b.timestamp ?? 0));

	const base = {
		ok: true,
		archiveId: item.id,
		title: item.title,
		item: publicItem(item),
		branches: branchList(session.branches),
		subagentRuns: refs,
		totalTurns: turns.length,
		branchId,
	};

	if (mode === "summary") {
		const firstTurns = turns.slice(0, 3).map((turn) => normalizeTurn(turn, false));
		const lastTurns = turns.slice(Math.max(0, turns.length - 3)).map((turn) => normalizeTurn(turn, false));
		return {
			...base,
			mode: "summary",
			engine: item.engine,
			adapter: item.adapter,
			role: item.role,
			cwd: item.cwd,
			messageCount: item.messageCount,
			branchCount: item.branchCount,
			subagentRunsCount: item.subagentRunsCount,
			rawBytes: item.rawBytes,
			gzBytes: item.gzBytes,
			sha256: item.sha256,
			archivedAt: item.archivedAt,
			updatedAt: item.updatedAt,
			firstTurns,
			lastTurns,
		};
	}

	if (mode === "around_match") {
		const query = str(params.query).trim();
		if (!query) return { ok: false, code: "invalid", error: "around_match 模式需要 query" };
		const needle = query.toLowerCase();
		let matchIndex = -1;
		for (let i = 0; i < turns.length; i += 1) {
			if (turnHaystack(turns[i]).includes(needle)) {
				matchIndex = i;
				break;
			}
		}
		if (matchIndex < 0) {
			return {
				...base,
				mode: "around_match",
				query,
				matched: false,
				matchIndex: -1,
				windowStart: 0,
				turns: [],
			};
		}
		const windowStart = Math.max(0, matchIndex - Math.floor(limit / 2));
		const windowTurns = turns
			.slice(windowStart, windowStart + limit)
			.map((turn) => normalizeTurn(turn, includeToolResults));
		return {
			...base,
			mode: "around_match",
			query,
			matched: true,
			matchIndex,
			windowStart,
			turns: windowTurns,
			hasMore: windowStart + windowTurns.length < turns.length,
		};
	}

	const page = turns.slice(offset, offset + limit).map((turn) => normalizeTurn(turn, includeToolResults));
	return {
		...base,
		mode: "turns",
		offset,
		limit,
		turns: page,
		hasMore: offset + page.length < turns.length,
	};
}

/** Create the two read-only agent tools. No write/delete tool is ever exposed. */
export function createAgentTools(ctx) {
	return [
		{
			name: "archive_search",
			label: "Search session archive",
			description:
				"只读检索会话归档箱（Pi 与 agy/claude/codex/opencode/dsh）。优先返回主对话与主枝；可过滤项目、引擎、角色与时间。不会修改或删除任何数据。",
			promptSnippet: "Search archived sessions by keyword, project, engine or role.",
			promptGuidelines: [
				"Use archive_search first to locate relevant archived conversations.",
				"Pass cwd to keep the search scoped to the current project.",
				"Set includeSubagents to \"all\" only when subagent runs are relevant.",
			],
			parameters: {
				type: "object",
				properties: {
					query: { type: "string", description: "Keyword or phrase; empty lists recent archives." },
					cwd: { type: "string", description: "Project cwd used when scope=project." },
					scope: { type: "string", enum: ["project", "all"] },
					engine: { type: "string" },
					role: { type: "string", enum: ["main", "fork", "subagent", "all"] },
					includeSubagents: { type: "string", enum: ["none", "linked", "all"] },
					includeTrash: { type: "boolean" },
					fromTs: { type: "number" },
					toTs: { type: "number" },
					limit: { type: "number", minimum: 1, maximum: SEARCH_MAX_LIMIT },
				},
				additionalProperties: false,
			},
			async execute(_toolCallId, params, _signal, onUpdate) {
				onUpdate?.({ status: "searching" });
				const payload = await archiveSearch(ctx, params);
				return toolResult(payload);
			},
		},
		{
			name: "archive_read",
			label: "Read archived session",
			description:
				"只读打开归档会话：summary 概览、turns 分页轮次、around_match 定位关键词窗口，或读取随附 subagent-runs 快照。输出会截断超长文本以保护上下文。",
			promptSnippet: "Read an archived conversation by archiveId, with summary or paged turns.",
			promptGuidelines: [
				"Call archive_read with mode=summary before reading many turns.",
				"Use branchId to inspect a side branch returned by the summary.",
				"Use subagentRunId to read a bundled subagent run snapshot.",
			],
			parameters: {
				type: "object",
				properties: {
					archiveId: { type: "string" },
					mode: { type: "string", enum: ["summary", "turns", "around_match"] },
					query: { type: "string" },
					branchId: { type: "string" },
					offset: { type: "number", minimum: 0 },
					limit: { type: "number", minimum: 1, maximum: READ_MAX_LIMIT },
					includeToolResults: { type: "boolean" },
					subagentRunId: { type: "string" },
				},
				required: ["archiveId"],
				additionalProperties: false,
			},
			async execute(_toolCallId, params, _signal, onUpdate) {
				onUpdate?.({ status: "reading" });
				const payload = await archiveRead(ctx, params);
				return toolResult(payload);
			},
		},
	];
}
