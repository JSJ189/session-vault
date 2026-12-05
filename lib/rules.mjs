import { stat } from "node:fs/promises";
import { normalizePathKey } from "./paths.mjs";
import { scanAllActiveSummaries } from "./adapters/index.mjs";
import { archiveSession } from "./vault.mjs";

const DAY_MS = 86_400_000;
const MAX_RULE_LIMIT = 2000;

/**
 * Built-in rule templates. Every rule ships disabled: the plugin never archives
 * anything without the user explicitly enabling a rule and confirming a dry-run.
 */
export const DEFAULT_RULES = [
	{
		id: "old-unpinned",
		name: "超过 30 天未活动的会话",
		nameEn: "Idle sessions older than 30 days",
		enabled: false,
		scopeCwd: "*",
		engines: ["*"],
		targetRole: "all",
		olderThanDays: 30,
		maxMessages: null,
		keepLatestPerProject: 0,
		skipPinned: true,
		includeSubagents: true,
	},
	{
		id: "short-noise",
		name: "超过 7 天的空白/测试短会话",
		nameEn: "Short test sessions older than 7 days",
		enabled: false,
		scopeCwd: "*",
		engines: ["*"],
		targetRole: "all",
		olderThanDays: 7,
		maxMessages: 2,
		keepLatestPerProject: 0,
		skipPinned: true,
		includeSubagents: false,
	},
	{
		id: "done-subagents",
		name: "超过 7 天且已结束的子代理会话",
		nameEn: "Finished subagent sessions older than 7 days",
		enabled: false,
		scopeCwd: "*",
		engines: ["*"],
		targetRole: "subagent",
		olderThanDays: 7,
		maxMessages: null,
		keepLatestPerProject: 0,
		skipPinned: true,
		includeSubagents: true,
	},
];

function asBool(value, fallback) {
	if (value === undefined || value === null) return fallback;
	if (typeof value === "boolean") return value;
	if (typeof value === "number") return value !== 0;
	const text = String(value).trim().toLowerCase();
	if (["1", "true", "yes", "on"].includes(text)) return true;
	if (["0", "false", "no", "off", ""].includes(text)) return false;
	return fallback;
}

function asInt(value, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
	const n = Number(value);
	if (!Number.isFinite(n)) return fallback;
	return Math.min(Math.max(Math.trunc(n), min), max);
}

function parseEngines(value) {
	if (Array.isArray(value)) {
		const list = value.map((item) => String(item).trim()).filter(Boolean);
		return list.length ? list : ["*"];
	}
	const raw = typeof value === "string" ? value.trim() : "";
	if (!raw) return ["*"];
	if (raw.startsWith("[")) {
		try {
			const parsed = JSON.parse(raw);
			if (Array.isArray(parsed)) {
				const list = parsed.map((item) => String(item).trim()).filter(Boolean);
				return list.length ? list : ["*"];
			}
		} catch {
			/* fall through to comma split */
		}
	}
	const list = raw
		.split(",")
		.map((item) => item.trim())
		.filter(Boolean);
	return list.length ? list : ["*"];
}

function slugify(value, fallback) {
	const text = String(value ?? "")
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9\-\u4e00-\u9fff]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 48);
	return text || fallback;
}

/** Normalize user/client input into the camelCase shape accepted by `store.upsertRule`. */
export function normalizeRuleInput(raw) {
	const input = raw && typeof raw === "object" ? raw : {};
	const name = String(input.name ?? input.label ?? input.id ?? "").trim();
	const id = String(input.id ?? "").trim() || slugify(name, `rule_${Date.now().toString(36)}`);
	const maxMessagesRaw = input.maxMessages ?? input.max_messages;
	const keepLatestRaw = input.keepLatestPerProject ?? input.keep_latest_per_project;
	const role = String(input.targetRole ?? input.target_role ?? "all").trim().toLowerCase();
	const scopeCwd = String(input.scopeCwd ?? input.scope_cwd ?? "*").trim() || "*";
	return {
		id,
		name: name || id,
		enabled: asBool(input.enabled, false),
		scopeCwd,
		engines: parseEngines(input.engines ?? input.engines_json ?? input.enginesJson),
		targetRole: ["all", "main", "fork", "subagent"].includes(role) ? role : "all",
		olderThanDays: asInt(input.olderThanDays ?? input.older_than_days, 30, { min: 0, max: 36500 }),
		maxMessages:
			maxMessagesRaw === null || maxMessagesRaw === undefined || String(maxMessagesRaw).trim() === ""
				? null
				: asInt(maxMessagesRaw, 0, { min: 0, max: 100000 }),
		keepLatestPerProject: asInt(keepLatestRaw, 0, { min: 0, max: 10000 }),
		skipPinned: asBool(input.skipPinned ?? input.skip_pinned, true),
		includeSubagents: asBool(input.includeSubagents ?? input.include_subagents, true),
	};
}

function mergeWithStoreRule(store, input) {
	if (!input || typeof input !== "object") return null;
	const id = String(input.id ?? "").trim();
	if (!id) return null;
	const existing = store.listRules().find((rule) => rule.id === id);
	if (!existing) return null;
	const meaningfulKeys = Object.keys(input).filter((key) => key !== "id" && input[key] !== undefined);
	if (meaningfulKeys.length > 2) return null;
	return normalizeRuleInput({ ...existing, ...input });
}

function resolveRule(ctx, ruleOrId) {
	if (typeof ruleOrId === "string" || typeof ruleOrId === "number") {
		const id = String(ruleOrId);
		return ctx.store.listRules().find((rule) => rule.id === id) ?? null;
	}
	if (ruleOrId && typeof ruleOrId === "object") {
		return mergeWithStoreRule(ctx.store, ruleOrId) ?? normalizeRuleInput(ruleOrId);
	}
	return null;
}

function engineMatches(rule, session) {
	if (!Array.isArray(rule.engines) || rule.engines.includes("*")) return true;
	return rule.engines.includes(String(session.engine ?? ""));
}

function roleMatches(rule, session) {
	if (rule.includeSubagents === false && rule.targetRole !== "subagent" && session.role === "subagent") return false;
	if (!rule.targetRole || rule.targetRole === "all") return true;
	return session.role === rule.targetRole;
}

function scopeMatches(rule, session) {
	const scope = String(rule.scopeCwd ?? "*").trim();
	if (!scope || scope === "*") return true;
	return normalizePathKey(scope) === normalizePathKey(session.cwd ?? "");
}

function isOlderThan(session, days, now) {
	const updatedAt = Number(session.updatedAt ?? 0);
	if (!updatedAt) return false;
	return now - updatedAt >= Math.max(0, Number(days) || 0) * DAY_MS;
}

async function fileSizeOf(filePath) {
	try {
		const info = await stat(filePath);
		return info.isFile() ? Number(info.size ?? 0) : 0;
	} catch {
		return null;
	}
}

export function seedDefaultRules(store) {
	if (!store || typeof store.listRules !== "function" || typeof store.upsertRule !== "function") {
		throw new Error("[session-vault] seedDefaultRules 需要 archive store");
	}
	const existing = store.listRules();
	if (existing.length > 0) return { seeded: false, rules: existing };
	const rules = [];
	for (const template of DEFAULT_RULES) {
		rules.push(store.upsertRule({ ...template }));
	}
	return { seeded: true, rules };
}

/**
 * Read-only dry-run. Scans currently active sessions, applies every filter and
 * returns the exact set that `executeRule` would archive.
 */
export async function previewRule(ctx, ruleOrId) {
	if (!ctx || !ctx.store || !ctx.paths) {
		return { ok: false, code: "no-store", error: "归档索引不可用", matchedCount: 0, totalBytes: 0, skippedRunning: 0, items: [] };
	}
	const rule = resolveRule(ctx, ruleOrId);
	if (!rule) {
		return { ok: false, code: "not-found", error: "规则不存在", matchedCount: 0, totalBytes: 0, skippedRunning: 0, items: [] };
	}

	let sessions = [];
	try {
		sessions = await scanAllActiveSummaries(ctx.paths, {});
	} catch (err) {
		return {
			ok: false,
			code: "scan-failed",
			error: err?.message ?? String(err),
			rule,
			matchedCount: 0,
			totalBytes: 0,
			skippedRunning: 0,
			items: [],
		};
	}

	const now = Date.now();
	const candidates = [];
	let skippedRunning = 0;
	for (const session of sessions) {
		if (!engineMatches(rule, session)) continue;
		if (!roleMatches(rule, session)) continue;
		if (!scopeMatches(rule, session)) continue;
		if (!isOlderThan(session, rule.olderThanDays, now)) continue;
		if (rule.maxMessages !== null && rule.maxMessages !== undefined) {
			if (Number(session.messageCount ?? 0) > Number(rule.maxMessages)) continue;
		}
		if (rule.skipPinned && session.pinned === true) continue;

		const bytes = await fileSizeOf(session.originalPath);
		if (bytes === null) continue;

		let running = false;
		try {
			running =
				typeof ctx.isRunning === "function"
					? await ctx.isRunning(session.originalPath, session.sessionId)
					: false;
		} catch {
			running = false;
		}
		if (running) {
			skippedRunning += 1;
			continue;
		}

		candidates.push({
			path: session.originalPath,
			engine: session.engine,
			role: session.role,
			title: session.title,
			cwd: session.cwd,
			updatedAt: Number(session.updatedAt ?? 0),
			messageCount: Number(session.messageCount ?? 0),
			bytes,
			sessionId: session.sessionId,
		});
	}

	const keepLatest = Math.max(0, Number(rule.keepLatestPerProject) || 0);
	let items = candidates;
	if (keepLatest > 0 && candidates.length > 0) {
		const byProject = new Map();
		for (const item of candidates) {
			const key = normalizePathKey(item.cwd ?? "");
			let list = byProject.get(key);
			if (!list) {
				list = [];
				byProject.set(key, list);
			}
			list.push(item);
		}
		const protectedPaths = new Set();
		for (const list of byProject.values()) {
			list.sort((a, b) => b.updatedAt - a.updatedAt || b.messageCount - a.messageCount);
			for (const item of list.slice(0, keepLatest)) protectedPaths.add(item.path);
		}
		items = candidates.filter((item) => !protectedPaths.has(item.path));
	}

	items.sort((a, b) => a.updatedAt - b.updatedAt || String(a.path).localeCompare(String(b.path)));
	items = items.slice(0, MAX_RULE_LIMIT);
	let totalBytes = 0;
	for (const item of items) totalBytes += item.bytes;

	return {
		ok: true,
		rule,
		matchedCount: items.length,
		totalBytes,
		skippedRunning,
		items,
	};
}

/**
 * Execute a rule: dry-run first, then archive each match with reason "rule".
 * Running sessions stay protected by both the preview and `archiveSession`.
 */
export async function executeRule(ctx, ruleOrId) {
	const preview = await previewRule(ctx, ruleOrId);
	if (!preview.ok) return { ...preview, archivedCount: 0, archived: [], errors: [] };
	const rule = preview.rule;
	const archived = [];
	const errors = [];
	let skippedRunning = preview.skippedRunning;
	const skippedRunningItems = [];

	for (const item of preview.items) {
		let result;
		try {
			result = await archiveSession(ctx, {
				target: { pathOrId: item.path, engine: item.engine },
				reason: "rule",
				includeFamily: false,
				includeSubagents: rule.includeSubagents !== false,
				forceMtime: false,
			});
		} catch (err) {
			errors.push({ path: item.path, code: "archive-failed", error: err?.message ?? String(err) });
			continue;
		}
		if (result.ok) {
			archived.push(result.item);
			for (const path of result.skippedRunning ?? []) skippedRunningItems.push(path);
			skippedRunning += (result.skippedRunning ?? []).length;
		} else if (result.code === "running" || result.code === "recently-modified") {
			skippedRunning += 1;
			skippedRunningItems.push({ path: item.path, reason: result.code });
		} else {
			errors.push({ path: item.path, code: result.code ?? "archive-failed", error: result.error ?? "归档失败" });
		}
	}

	const startedAt = Date.now();
	let updated = rule;
	try {
		updated = ctx.store.upsertRule({
			...rule,
			lastRunAt: startedAt,
			lastArchivedCount: archived.length,
		});
	} catch (err) {
		errors.push({ path: "", code: "rule-update-failed", error: err?.message ?? String(err) });
	}

	return {
		ok: true,
		rule: updated,
		archivedCount: archived.length,
		skippedRunning,
		skippedRunningItems,
		totalBytes: preview.totalBytes,
		archived,
		errors,
		startedAt,
		finishedAt: Date.now(),
	};
}

/** Run every enabled rule sequentially; used by the hourly background sweep. */
export async function runEnabledRules(ctx) {
	if (!ctx || !ctx.store) {
		return { ok: false, code: "no-store", error: "归档索引不可用", rules: [], archivedCount: 0, errors: [] };
	}
	const rules = ctx.store.listRules().filter((rule) => rule.enabled === true);
	const results = [];
	const errors = [];
	let archivedCount = 0;
	for (const rule of rules) {
		try {
			const result = await executeRule(ctx, rule);
			results.push(result);
			archivedCount += result.archivedCount ?? 0;
			for (const error of result.errors ?? []) errors.push({ ruleId: rule.id, ...error });
		} catch (err) {
			errors.push({ ruleId: rule.id, code: "rule-failed", error: err?.message ?? String(err) });
			results.push({ ok: false, code: "rule-failed", error: err?.message ?? String(err), rule, archivedCount: 0, errors: [] });
		}
	}
	return {
		ok: true,
		ruleCount: rules.length,
		archivedCount,
		results,
		errors,
		ranAt: Date.now(),
	};
}
