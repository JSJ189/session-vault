import { createHash } from "node:crypto";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { definePlugin } from "./sdk/index.mjs";
import { ensureDir, isExistingDir, normalizePathKey, resolvePaths } from "./lib/paths.mjs";
import { archiveSession, inspectRestoreTarget, purgeArchive, rebuildIndexFromVault, restoreArchive } from "./lib/vault.mjs";
import { readRawArchiveStreamOrBuffer, renderSessionMarkdown } from "./lib/export.mjs";
import { scanAllActiveSummaries } from "./lib/adapters/index.mjs";
import { parsePiSessionBuffer } from "./lib/adapters/pi.mjs";
import { parseUniversalSessionBuffer } from "./lib/adapters/universal.mjs";
import { normalizeRuleInput, previewRule, seedDefaultRules } from "./lib/rules.mjs";
import { createShadowManager } from "./lib/shadow.mjs";
import { createAgentTools } from "./lib/agent-tools.mjs";
import { createBackgroundScheduler } from "./lib/worker.mjs";

const PLUGIN_ID = "session-vault";
const BADGE_ID = "session-vault-badge";
const RULE_INTERVAL_MS = 60 * 60 * 1000;
const SHADOW_SYNC_INTERVAL_MS = 5 * 60 * 1000;
const SHADOW_SWEEP_INTERVAL_MS = 60 * 60 * 1000;

let activeSession = null;

function clampNumber(value, fallback, min, max) {
	const n = Number(value);
	if (!Number.isFinite(n)) return fallback;
	return Math.min(Math.max(n, min), max);
}

function normalizeSettings(raw) {
	const input = raw && typeof raw === "object" ? raw : {};
	return {
		protectionMode: String(input.protectionMode ?? "manual") === "shadow" ? "shadow" : "manual",
		vaultDir: typeof input.vaultDir === "string" ? input.vaultDir.trim() : "",
		sessionsDir: typeof input.sessionsDir === "string" ? input.sessionsDir.trim() : "",
		trashRetentionDays: Math.trunc(clampNumber(input.trashRetentionDays, 30, 1, 365)),
		shadowMaxMb: clampNumber(input.shadowMaxMb, 500, 0, 1_000_000),
		includeSubagentsByDefault: input.includeSubagentsByDefault !== false,
		enableAutoRules: input.enableAutoRules === true,
	};
}

function sha256(buffer) {
	return createHash("sha256").update(buffer).digest("hex");
}

function decodeSegment(value) {
	try {
		return decodeURIComponent(value);
	} catch {
		return value;
	}
}

function queryParam(query, key) {
	if (!query) return "";
	if (typeof query.get === "function") return String(query.get(key) ?? "");
	return String(query[key] ?? "");
}

function getPathname(req) {
	const raw = String(req?.pluginPath || req?.path || req?.url || "/");
	return raw.split("?")[0].split("#")[0] || "/";
}

/** Parse `/api/v1/items/<id>/export` style paths regardless of host prefix. */
function apiSegments(req) {
	let pathname = getPathname(req);
	const prefixes = ["/plugins-api/session-vault/api/v1", "/api/v1"];
	let changed = true;
	while (changed) {
		changed = false;
		for (const prefix of prefixes) {
			if (pathname === prefix || pathname.startsWith(`${prefix}/`)) {
				pathname = pathname.slice(prefix.length) || "/";
				changed = true;
			}
		}
	}
	const itemsAt = pathname.indexOf("/items/");
	if (itemsAt > 0) pathname = pathname.slice(itemsAt);
	return pathname
		.split("/")
		.filter(Boolean)
		.map(decodeSegment);
}

function getQueryObject(req) {
	if (req?.query instanceof URLSearchParams) return req.query;
	if (req?.query && typeof req.query === "object" && Object.keys(req.query).length > 0) return req.query;
	const raw = String(req?.url || "");
	try {
		return new URL(raw, "http://localhost").searchParams;
	} catch {
		return new URLSearchParams();
	}
}

async function readRequestBody(req) {
	if (!req) return {};
	const cacheKey = "__sessionArchiveParsedBody";
	if (req[cacheKey] !== undefined) return req[cacheKey];
	const direct = req.body;
	if (
		direct &&
		typeof direct === "object" &&
		!Buffer.isBuffer(direct) &&
		!ArrayBuffer.isView(direct) &&
		typeof direct[Symbol.asyncIterator] !== "function"
	) {
		req[cacheKey] = direct;
		return direct;
	}
	let text = "";
	if (Buffer.isBuffer(direct)) text = direct.toString("utf8");
	else if (typeof direct === "string") text = direct;
	else if (direct && typeof direct[Symbol.asyncIterator] === "function") {
		for await (const chunk of direct) text += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
	} else if (typeof req[Symbol.asyncIterator] === "function") {
		for await (const chunk of req) text += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
	} else if (typeof req.on === "function") {
		text = await new Promise((resolve, reject) => {
			let buffer = "";
			req.on("data", (chunk) => {
				buffer += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
			});
			req.on("end", () => resolve(buffer));
			req.on("error", reject);
		});
	}
	if (!text.trim()) {
		req[cacheKey] = {};
		return {};
	}
	try {
		const parsed = JSON.parse(text);
		const body = parsed && typeof parsed === "object" ? parsed : {};
		req[cacheKey] = body;
		return body;
	} catch {
		const err = new Error("请求体不是合法 JSON");
		err.code = "invalid";
		throw err;
	}
}

function setHeader(res, name, value) {
	try {
		if (res && typeof res.setHeader === "function") res.setHeader(name, value);
		else {
			res.headers = res.headers && typeof res.headers === "object" ? res.headers : {};
			res.headers[name.toLowerCase()] = value;
		}
	} catch {}
}

function isEnded(res) {
	return res?.writableEnded === true || res?.finished === true || res?.__saEnded === true;
}

function finish(res, body) {
	if (!res) return;
	if (isEnded(res)) return;
	res.__saEnded = true;
	try {
		if (typeof res.end === "function") res.end(body);
		else res.body = body;
	} catch {
		res.body = body;
	}
}

function sendJson(res, payload) {
	setHeader(res, "Content-Type", "application/json; charset=utf-8");
	setHeader(res, "Cache-Control", "no-store");
	res.statusCode = 200;
	finish(res, JSON.stringify(payload));
}

function contentDisposition(filename, fallback) {
	const raw = String(filename || fallback || "archive");
	const ascii = raw.replace(/[^\x20-\x7E]/g, "_").replace(/["\\]/g, "_").slice(0, 150) || String(fallback || "archive");
	const encoded = encodeURIComponent(raw).replace(/['()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
	return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

function safeDownloadName(value, fallback) {
	const cleaned = String(value ?? "")
		.replace(/[\\/:*?"<>|\r\n]+/g, "_")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, 100);
	return cleaned || fallback;
}

function formatMb(bytes) {
	const n = Number(bytes) || 0;
	return `${(n / 1024 / 1024).toFixed(n >= 10 * 1024 * 1024 ? 0 : 1)} MB`;
}

async function loadArchivedSession(ctx, item) {
	const raw = gunzipSync(await readFile(join(ctx.paths.vaultDir, item.blobRelPath)));
	if (item.sha256 && sha256(raw) !== item.sha256) {
		const err = new Error("归档实体 SHA-256 校验失败");
		err.code = "sha-mismatch";
		throw err;
	}
	if (item.adapter === "pi") return parsePiSessionBuffer(raw, item.originalPath);
	return parseUniversalSessionBuffer(raw, item.originalPath, item.engine);
}

function sessionToActiveItem(session, isRunning) {
	return {
		id: session.sessionId,
		sessionId: session.sessionId,
		engine: session.engine,
		adapter: session.adapter,
		role: session.role,
		title: session.title,
		firstMessage: session.firstMessage,
		cwd: session.cwd,
		originalPath: session.originalPath,
		path: session.originalPath,
		createdAt: session.createdAt,
		updatedAt: session.updatedAt,
		messageCount: session.messageCount,
		branchCount: session.branchCount,
		rawBytes: session.rawBytes,
		pinned: session.pinned === true,
		isNativeCli: session.isNativeCli === true,
		parentSessionPath: session.parentSessionPath,
		parentConvId: session.parentConvId,
		driverSessionId: session.driverSessionId,
		isRunning: isRunning === true,
	};
}

function conversationKeys(conv) {
	const keys = [];
	for (const value of [
		conv?.id,
		conv?.sessionId,
		conv?.convId,
		conv?.path,
		conv?.filePath,
		conv?.sessionFile,
		conv?.originalPath,
		conv?.sourcePath,
	]) {
		if (value !== null && value !== undefined && String(value).trim()) keys.push(String(value));
	}
	return keys;
}

export default definePlugin({
	async activate(host) {
		if (!host || typeof host !== "object") throw new Error("[session-vault] activate 需要 host");
		if (activeSession) {
			try {
				await activeSession.cleanup();
			} catch {}
		}

		const settings = normalizeSettings(typeof host.getSettings === "function" ? host.getSettings() : {});
		const paths = resolvePaths(host, settings);
		const modeOverridePath = join(paths.vaultDir, "protection-mode.json");
		let hostProtectionMode = settings.protectionMode;
		try {
			const rawOverride = JSON.parse(await readFile(modeOverridePath, "utf8"));
			const mode = rawOverride?.mode === "shadow" ? "shadow" : rawOverride?.mode === "manual" ? "manual" : "";
			if (mode && rawOverride?.hostModeAtSet === hostProtectionMode) {
				settings.protectionMode = mode;
			}
		} catch {}
		const ctx = {
			host,
			paths,
			settings,
			store: null,
			shadowManager: null,
			scheduler: null,
			degraded: null,
		};

		const disposers = [];
		let cleaned = false;
		let backgroundTask = null;
		let scheduler = null;
		let shadowManager = null;

		async function streamingConversations() {
			const list = [];
			try {
				const rows = await host.conversations?.list?.();
				if (Array.isArray(rows)) {
					for (const conv of rows) if (conv?.isStreaming === true) list.push(conv);
				}
			} catch {}
			return list;
		}

		async function isRunning(filePath, sessionId) {
			const pathKey = filePath ? normalizePathKey(filePath) : "";
			const id = sessionId === undefined || sessionId === null ? "" : String(sessionId);
			let list = [];
			try {
				const active = typeof host.getActiveConversation === "function" ? host.getActiveConversation() : null;
				if (active && active.isStreaming === true) list.push(active);
			} catch {}
			list = list.concat(await streamingConversations());
			for (const conv of list) {
				if (conv?.isStreaming !== true) continue;
				for (const value of conversationKeys(conv)) {
					if (id && value === id) return true;
					if (pathKey && normalizePathKey(value) === pathKey) return true;
				}
			}
			return false;
		}
		ctx.isRunning = isRunning;

		try {
			await ensureDir(paths.stateDir);
			const { openArchiveStore } = await import("./lib/store.mjs");
			ctx.store = openArchiveStore(paths.dbPath);
		} catch (err) {
			const message = String(err?.message ?? err ?? "无法打开归档索引");
			const code = /node:sqlite|ERR_UNKNOWN_BUILTIN_MODULE|No such built-in module/i.test(message)
				? "no-sqlite"
				: "no-store";
			ctx.degraded = { code, error: message };
			try {
				host.log?.("warn", `[session-vault] 归档索引降级为 ${code}：${message}`);
			} catch {}
		}

		if (ctx.store) {
			try {
				seedDefaultRules(ctx.store);
			} catch (err) {
				try {
					host.log?.("warn", `[session-vault] 默认规则初始化失败：${err?.message ?? err}`);
				} catch {}
			}
		}

		shadowManager = createShadowManager(ctx);
		ctx.shadowManager = shadowManager;
		scheduler = createBackgroundScheduler(ctx);
		ctx.scheduler = scheduler;

		function notify(level, zh, en) {
			try {
				host.notify?.(level, zh, en);
			} catch {}
		}

		function badgeValue() {
			try {
				return String(ctx.store?.getStats?.().vaultCount ?? 0);
			} catch {
				return "0";
			}
		}

		function updateBadge(value) {
			try {
				host.ui?.update?.(BADGE_ID, { badge: String(value ?? "0") });
			} catch {}
			try {
				backgroundTask?.update?.({ status: `${value ?? 0} archived` });
			} catch {}
		}

		async function refreshBadgeAndBroadcast(reason) {
			let stats = null;
			try {
				stats = ctx.store?.getStats?.() ?? null;
			} catch {}
			const vaultCount = Number(stats?.vaultCount ?? 0);
			const trashCount = Number(stats?.trashCount ?? 0);
			updateBadge(vaultCount);
			try {
				host.broadcast?.({
					type: "changed",
					pluginId: PLUGIN_ID,
					reason,
					vaultCount,
					trashCount,
					at: Date.now(),
				});
			} catch {}
			return stats;
		}

		function configureTimers() {
			if (!scheduler || scheduler.stopped) return;
			scheduler.clear("rules");
			scheduler.clear("shadow-sync");
			scheduler.clear("shadow-sweep");
			scheduler.clear("shadow-initial");
			if (!ctx.store || ctx.degraded) return;
			if (ctx.settings.enableAutoRules) {
				scheduler.every(
					"rules",
					RULE_INTERVAL_MS,
					async () => {
						const result = await scheduler.runTask("rules");
						if ((result?.archivedCount ?? 0) > 0) {
							await refreshBadgeAndBroadcast("rules");
							notify(
								"info",
								`定时规则已归档 ${result.archivedCount} 个会话`,
								`Scheduled rules archived ${result.archivedCount} session(s)`,
							);
						}
					},
					{ runNow: false },
				);
			}
			if (ctx.settings.protectionMode === "shadow") {
				scheduler.every("shadow-sync", SHADOW_SYNC_INTERVAL_MS, async () => {
					const result = await scheduler.runTask("shadow-sync");
					if ((result?.captured ?? 0) > 0) {
						await refreshBadgeAndBroadcast("shadow-trash");
						notify(
							"warning",
							`影子保护捕获 ${result.captured} 个被误删的会话，已移入防误删回收站`,
							`Shadow protection caught ${result.captured} deleted session(s) and moved them to Trash`,
						);
					}
				});
				scheduler.every("shadow-sweep", SHADOW_SWEEP_INTERVAL_MS, async () => {
					await scheduler.runTask("shadow-sweep");
				});
				scheduler.later("shadow-initial", 20_000, async () => {
					await scheduler.runTask("shadow-sync");
				});
			}
		}

		function guard(handler) {
			return async (req, res) => {
				try {
					setHeader(res, "Cache-Control", "no-store");
					if (ctx.degraded) {
						sendJson(res, { ok: false, code: ctx.degraded.code, error: ctx.degraded.error });
						return;
					}
					let body;
					try {
						body = await readRequestBody(req);
					} catch (err) {
						sendJson(res, { ok: false, code: err?.code === "invalid" ? "invalid" : "internal", error: err?.message ?? String(err) });
						return;
					}
					const result = await handler({ req, res, body, query: getQueryObject(req) });
					if (result !== undefined && !isEnded(res)) sendJson(res, result);
				} catch (err) {
					if (!isEnded(res)) {
						sendJson(res, {
							ok: false,
							code: typeof err?.code === "string" && err.code ? err.code : "internal",
							error: err?.message ?? String(err),
						});
					}
				}
			};
		}

		async function collectCandidateProjects() {
			const currentCwdRaw = typeof host?.cwd === "string" ? host.cwd.trim() : "";
			const seen = new Set();
			const candidateProjects = [];
			const push = async (value) => {
				const candidate = typeof value === "string" ? value.trim() : "";
				if (!candidate || candidate.startsWith("ssh://")) return;
				const key = normalizePathKey(candidate);
				if (seen.has(key)) return;
				if (!(await isExistingDir(candidate))) return;
				seen.add(key);
				if (candidateProjects.length < 40) candidateProjects.push(candidate);
			};

			let currentCwd = "";
			if (currentCwdRaw && (await isExistingDir(currentCwdRaw))) {
				currentCwd = currentCwdRaw;
				await push(currentCwdRaw);
			}

			let projects = [];
			try {
				projects = await Promise.resolve(host.listProjects?.());
			} catch {}
			if (Array.isArray(projects)) {
				for (const row of projects) {
					if (candidateProjects.length >= 40) break;
					await push(typeof row === "string" ? row : row?.path);
				}
			}

			let statsProjects = [];
			try {
				const stats = ctx.store?.getStats?.();
				statsProjects = Array.isArray(stats?.projects)
					? stats.projects
					: Array.isArray(stats?.byCwd)
						? stats.byCwd
						: [];
			} catch {}
			for (const row of statsProjects) {
				if (candidateProjects.length >= 40) break;
				await push(typeof row === "string" ? row : row?.cwd ?? row?.path);
			}

			return { currentCwd, candidateProjects };
		}

		async function handleMeta() {
			const stats = ctx.store?.getStats?.() ?? {};
			const shadow = await shadowManager.status();
			const protectionMode = ctx.settings.protectionMode;
			let rulesEnabled = 0;
			try {
				rulesEnabled = ctx.store.listRules().filter((rule) => rule.enabled).length;
			} catch {}
			const meta = {
				...stats,
				stats,
				protectionMode,
				shadow: {
					enabled: protectionMode === "shadow",
					mode: protectionMode,
					...shadow,
				},
				shadowEnabled: protectionMode === "shadow",
				rulesEnabled,
				vaultDir: paths.vaultDir,
				degraded: ctx.degraded,
			};
			const { currentCwd, candidateProjects } = await collectCandidateProjects();
			return {
				ok: true,
				meta,
				...meta,
				currentCwd,
				candidateProjects,
				existingProjects: candidateProjects,
			};
		}

		async function handleActive({ query }) {
			const cwd = queryParam(query, "cwd");
			const engine = queryParam(query, "engine");
			const role = queryParam(query, "role");
			const q = queryParam(query, "q");
			const filter = {};
			// 不传 cwd 时默认只看当前项目（与左栏一致）；显式 cwd=all 才扫全盘 1000+ 会话。
			// projectDir 直接进项目会话目录，不再全盘遍历后过滤。
			const scope = cwd || (typeof host?.cwd === "string" ? host.cwd.trim() : "");
			if (scope && scope !== "all") filter.projectDir = scope;
			if (engine && engine !== "all") filter.engine = engine;
			if (role && role !== "all") filter.role = role;
			if (q) filter.q = q;
			const sessions = await scanAllActiveSummaries(paths, filter);
			const streaming = await streamingConversations();
			const items = [];
			for (const session of sessions) {
				let running = false;
				for (const conv of streaming) {
					for (const value of conversationKeys(conv)) {
						if (value === String(session.sessionId) || normalizePathKey(value) === normalizePathKey(session.originalPath)) {
							running = true;
							break;
						}
					}
					if (running) break;
				}
				items.push(sessionToActiveItem(session, running));
			}
			return { ok: true, items, total: items.length, scopeCwd: filter.projectDir || "all" };
		}

		async function handleItems({ query }) {
			const bucketRaw = queryParam(query, "bucket");
			const bucket = bucketRaw === "trash" ? "trash" : "vault";
			const q = queryParam(query, "q").trim();
			const cwd = queryParam(query, "cwd");
			const engine = queryParam(query, "engine");
			const role = queryParam(query, "role");
			const lineage = queryParam(query, "lineage");
			const limit = Math.trunc(clampNumber(queryParam(query, "limit") || 100, 100, 1, 500));
			const offset = Math.max(0, Math.trunc(clampNumber(queryParam(query, "offset") || 0, 0, 0, 10_000_000)));
			const options = { bucket, limit, offset };
			if (q) options.q = q;
			if (cwd && cwd !== "all") options.cwd = cwd;
			if (engine && engine !== "all") options.engine = engine;
			if (role && role !== "all") options.role = role;
			if (lineage) options.lineage = lineage;
			options.includeTrash = bucket === "trash";
			const result = q ? ctx.store.searchArchives(options) : ctx.store.listArchives(options);
			return {
				ok: true,
				bucket,
				items: result.items ?? [],
				total: Number(result.total ?? 0),
				limit,
				offset,
				mode: result.mode ?? (q ? "search" : "recent"),
			};
		}

		async function handleItemDetail(id) {
			const item = ctx.store.getArchiveById(id);
			if (!item) return { ok: false, code: "not-found", error: `归档不存在：${id}` };
			const session = await loadArchivedSession(ctx, item);
			const subagentRuns = ctx.store.getSubagentRunRefs(item.id);
			let linkedSubagents = [];
			try {
				linkedSubagents = ctx.store.getChildArchives(item.id);
			} catch {}
			const preflight = await inspectRestoreTarget(ctx, item.id);
			const { currentCwd, candidateProjects } = await collectCandidateProjects();
			const cwdExists = preflight.ok ? preflight.cwdExists : undefined;
			const isRemoteCwd = preflight.ok ? preflight.isRemoteCwd : undefined;
			return {
				ok: true,
				item: { ...item, cwdExists, isRemoteCwd },
				cwdExists,
				isRemoteCwd,
				currentCwd,
				candidateProjects,
				existingProjects: candidateProjects,
				session: {
					engine: session.engine,
					adapter: session.adapter,
					sessionId: session.sessionId,
					title: session.title,
					cwd: session.cwd,
					role: session.role,
					createdAt: session.createdAt,
					updatedAt: session.updatedAt,
					messageCount: session.messageCount,
					branchCount: session.branchCount,
					branches: session.branches,
					driverSessionId: session.driverSessionId,
					fingerprint: session.fingerprint,
				},
				turns: session.turns,
				branches: session.branches,
				subagentRuns,
				linkedSubagents,
				totalTurns: session.turns.length,
			};
		}

		async function handleExport(id, query, res) {
			const item = ctx.store.getArchiveById(id);
			if (!item) return { ok: false, code: "not-found", error: `归档不存在：${id}` };
			const format = queryParam(query, "format") === "raw" ? "raw" : "md";
			if (format === "raw") {
				const raw = await readRawArchiveStreamOrBuffer(paths.vaultDir, item);
				if (item.sha256 && sha256(raw.buffer) !== item.sha256) {
					return { ok: false, code: "sha-mismatch", error: "原始归档校验失败" };
				}
				const filename = safeDownloadName(raw.filename, `${item.id}.json`);
				setHeader(res, "Content-Type", raw.mime);
				setHeader(res, "Content-Disposition", contentDisposition(filename, `${item.id}.json`));
				setHeader(res, "Cache-Control", "no-store");
				setHeader(res, "Content-Length", String(raw.buffer.length));
				res.statusCode = 200;
				finish(res, raw.buffer);
				return undefined;
			}
			const session = await loadArchivedSession(ctx, item);
			const refs = ctx.store.getSubagentRunRefs(item.id);
			const markdown = renderSessionMarkdown(session, item, refs);
			const filename = safeDownloadName(`${item.title || item.sessionId}.md`, `${item.id}.md`);
			const buffer = Buffer.from(markdown, "utf8");
			setHeader(res, "Content-Type", "text/markdown; charset=utf-8");
			setHeader(res, "Content-Disposition", contentDisposition(filename, `${item.id}.md`));
			setHeader(res, "Cache-Control", "no-store");
			setHeader(res, "Content-Length", String(buffer.length));
			res.statusCode = 200;
			finish(res, buffer);
			return undefined;
		}

		async function handleSubagentRun(id, runId) {
			const item = ctx.store.getArchiveById(id);
			if (!item) return { ok: false, code: "not-found", error: `归档不存在：${id}` };
			if (!item.subagentBundleRelPath) {
				return { ok: false, code: "not-found", error: "该归档没有随附子代理运行快照" };
			}
			const refs = ctx.store.getSubagentRunRefs(item.id);
			const ref = refs.find((entry) => String(entry.runId) === String(runId));
			if (!ref) return { ok: false, code: "not-found", error: `找不到子代理运行：${runId}` };
			const { readBundledSubagentRun } = await import("./lib/adapters/subagent-runs.mjs");
			const snapshot = await readBundledSubagentRun(join(paths.vaultDir, item.subagentBundleRelPath), ref.bundleFile);
			if (!snapshot) return { ok: false, code: "bundle-missing", error: "子代理快照为空或损坏" };
			const status = snapshot.status && typeof snapshot.status === "object" ? snapshot.status : {};
			const events = Array.isArray(snapshot.events) ? snapshot.events : [];
			return {
				ok: true,
				run: {
					runId: ref.runId,
					id: ref.runId,
					title: String(status.title ?? ref.title ?? ref.runId),
					type: String(status.type ?? ref.type ?? "general"),
					state: String(status.state ?? ref.state ?? "done"),
					model: status.model ?? ref.model ?? null,
					template: status.template ?? ref.template ?? null,
					prompt: String(status.prompt ?? ref.promptPreview ?? ""),
					output: String(status.outputTail ?? status.error ?? ref.outputPreview ?? ""),
					events,
					eventsTruncated: snapshot.eventsTruncated === true,
					status,
				},
			};
		}

		async function handleItemMeta(id, body) {
			const item = ctx.store.getArchiveById(id);
			if (!item) return { ok: false, code: "not-found", error: `归档不存在：${id}` };
			const patch = {};
			if (body.title !== undefined) patch.title = String(body.title);
			if (body.tags !== undefined) {
				patch.tags = Array.isArray(body.tags)
					? body.tags.map((tag) => String(tag)).filter(Boolean)
					: String(body.tags)
							.split(/[,，]/)
							.map((tag) => tag.trim())
							.filter(Boolean);
			}
			if (body.note !== undefined) patch.summary = String(body.note);
			if (body.summary !== undefined) patch.summary = String(body.summary);
			if (body.pinned !== undefined) patch.pinned = body.pinned === true;
			const updated = ctx.store.updateArchiveMeta(id, patch);
			if (!updated) return { ok: false, code: "not-found", error: `归档不存在：${id}` };
			await refreshBadgeAndBroadcast("meta");
			return { ok: true, item: updated };
		}

		async function resolveConversationHint(hint) {
			if (!hint) return hint;
			try {
				const rows = await host.conversations?.list?.();
				if (Array.isArray(rows)) {
					for (const conv of rows) {
						if (!conv || typeof conv !== "object") continue;
						if (String(conv.id ?? "") === String(hint)) {
							const file = conv.sessionFile ?? conv.filePath ?? conv.originalPath ?? conv.sourcePath;
							if (typeof file === "string" && file.trim()) return file.trim();
							if (conv.sessionId) return String(conv.sessionId);
						}
					}
				}
			} catch {}
			return hint;
		}

		/**
		 * 归档源文件被本插件删掉后，宿主的左栏/统一索引仍会留着那一行；再点「归档此会话」只会得到
		 * 「找不到会话」。这里回查索引，把「其实已经在归档箱里」和「真的不存在」区分开。
		 */
		function findAlreadyArchived(hint, engine) {
			const raw = typeof hint === "string" ? hint.trim() : "";
			if (!raw) return null;
			try {
				const byPath = ctx.store?.getArchiveByOriginalPath?.(raw);
				if (byPath) return byPath;
				const stem = raw.replace(/\\/g, "/").split("/").pop().replace(/\.(jsonl|json)$/i, "");
				for (const candidate of [raw, stem]) {
					const hit = ctx.store?.getArchiveBySessionId?.(candidate, engine);
					if (hit) return hit;
					const anyHit = ctx.store?.getArchiveBySessionId?.(candidate);
					if (anyHit) return anyHit;
				}
			} catch {}
			return null;
		}

		async function handleArchive(body) {
			let targets = body.targets ?? body.target ?? body.sessions;
			if (!targets && body.pathOrId !== undefined) targets = [body.pathOrId];
			if (targets && !Array.isArray(targets)) targets = [targets];
			if (!Array.isArray(targets) || targets.length === 0) {
				return { ok: false, code: "no-target", error: "请至少选择一个要归档的会话" };
			}
			const includeFamily = body.includeFamily === true;
			const includeSubagents =
				body.includeSubagents === undefined ? ctx.settings.includeSubagentsByDefault : body.includeSubagents !== false;
			const tags = Array.isArray(body.tags) ? body.tags.map((tag) => String(tag)) : [];

			const results = [];
			const archived = [];
			const errors = [];
			const skippedRunningItems = [];
			const alreadyArchived = [];
			let skippedRunning = 0;
			let rawBytes = 0;
			let gzBytes = 0;

			for (const target of targets) {
				const rawHint = typeof target === "string" ? target : target?.pathOrId ?? target?.path ?? target?.id;
				const resolvedHint = typeof rawHint === "string" ? await resolveConversationHint(rawHint) : rawHint;
				const effectiveTarget =
					typeof target === "string"
						? resolvedHint
						: resolvedHint && resolvedHint !== rawHint
							? { ...target, pathOrId: resolvedHint }
							: target;
				const pathHint = resolvedHint;
				if (pathHint) shadowManager.markPluginManaged(pathHint);
				const result = await archiveSession(ctx, {
					target: effectiveTarget,
					engine: (typeof target === "object" && target.engine) || body.engine,
					includeFamily,
					includeSubagents,
					tags,
					reason: "manual",
				});
				results.push(result);
				if (result.ok) {
					archived.push(result.item);
					rawBytes += Number(result.rawBytes ?? 0);
					gzBytes += Number(result.gzBytes ?? 0);
					for (const item of [result.item, ...(result.archivedFamily ?? []), ...(result.archivedSubagents ?? [])]) {
						if (item?.originalPath) {
							shadowManager.markPluginManaged(item.originalPath);
							await shadowManager.forget(item.originalPath);
						}
					}
					for (const skipped of result.skippedRunning ?? []) skippedRunningItems.push(skipped);
					skippedRunning += (result.skippedRunning ?? []).length;
				} else {
					skippedRunning += (result.skippedRunning ?? []).length;
					skippedRunningItems.push(...(result.skippedRunning ?? []));
					const existing = result.code === "not-found" ? findAlreadyArchived(pathHint, result.engine) : null;
					if (existing) {
						alreadyArchived.push(existing);
						continue;
					}
					errors.push({
						target: pathHint ?? "",
						code: result.code ?? "archive-failed",
						error: result.error ?? "归档失败",
					});
				}
			}

			if (archived.length > 0) {
				await refreshBadgeAndBroadcast("archive");
				notify(
					"info",
					`已归档 ${archived.length} 个会话：原始 ${formatMb(rawBytes)} → 压缩 ${formatMb(gzBytes)}，可随时无损恢复`,
					`Archived ${archived.length} session(s): ${formatMb(rawBytes)} → ${formatMb(gzBytes)}, restorable anytime`,
				);
			}
			if (skippedRunning > 0) {
				notify(
					"warning",
					`有 ${skippedRunning} 个会话正在运行或刚更新，已自动跳过以保护数据`,
					`${skippedRunning} session(s) were running or just updated and were skipped`,
				);
			}
			if (alreadyArchived.length > 0) {
				const titles = alreadyArchived.slice(0, 3).map((item) => item.title || item.sessionId).join("、");
				notify(
					"info",
					`${alreadyArchived.length} 个会话已在归档箱（${titles}），源文件已归档，无需重复归档；左栏那行是宿主缓存，可用原生删除清掉`,
					`${alreadyArchived.length} session(s) already in the vault (${titles}); only the host's stale sidebar row remains`,
				);
			}
			if (errors.length > 0) {
				notify(
					"error",
					`${errors.length} 个会话归档失败：${errors[0]?.error ?? "未知错误"}`,
					`${errors.length} session(s) failed to archive: ${errors[0]?.error ?? "unknown error"}`,
				);
			}

			if (archived.length === 0) {
				if (alreadyArchived.length > 0 && errors.length === 0) {
					return {
						ok: true,
						code: "already-archived",
						archivedCount: 0,
						archived: [],
						alreadyArchived,
						results,
						skippedRunning,
						skippedRunningItems,
						errors,
					};
				}
				const first = errors[0] ?? { code: "archive-failed", error: "没有会话被归档" };
				return {
					ok: false,
					code: first.code,
					error: first.error,
					archivedCount: 0,
					archived: [],
					alreadyArchived,
					results,
					skippedRunning,
					skippedRunningItems,
					errors,
				};
			}
			return {
				ok: true,
				archivedCount: archived.length,
				archived,
				alreadyArchived,
				results,
				skippedRunning,
				skippedRunningItems,
				errors,
			};
		}

		async function handleRestore(body) {
			const archiveId = String(body.archiveId ?? body.id ?? "").trim();
			if (!archiveId) return { ok: false, code: "invalid", error: "缺少 archiveId" };
			const targetCwd =
				typeof body.targetCwd === "string" && body.targetCwd.trim() ? body.targetCwd.trim() : undefined;
			const result = await restoreArchive(ctx, archiveId, {
				conflictPolicy: body.conflictPolicy === "error" ? "error" : "rename",
				restoreSubagents: body.restoreSubagents === true,
				keepCopy: body.keepCopy === undefined ? undefined : body.keepCopy === true,
				targetCwd,
				requireExistingCwd: body.requireExistingCwd === true,
				clearDriverSessionId: body.clearDriverSessionId === false ? false : true,
			});
			if (result.ok) {
				shadowManager.markPluginManaged(result.restoredPath);
				await refreshBadgeAndBroadcast("restore");
				if (result.migrated) {
					notify(
						"info",
						`已迁移恢复到 ${result.restoredCwd}${result.keptCopy ? "（已保留归档副本）" : ""}`,
						`Migrated session to ${result.restoredCwd}${result.keptCopy ? " (archive copy kept)" : ""}`,
					);
				} else {
					notify(
						"info",
						`已无损恢复会话到 ${result.restoredPath}${result.keptCopy ? "（已保留归档副本）" : ""}${result.renamed ? "（目标同名，已自动重命名）" : ""}`,
						`Restored session to ${result.restoredPath}${result.keptCopy ? " (archive copy kept)" : ""}${result.renamed ? " (renamed to avoid overwrite)" : ""}`,
					);
				}
			} else {
				notify(
					"error",
					`恢复失败：${result.error ?? result.code ?? "未知错误"}`,
					`Restore failed: ${result.error ?? result.code ?? "unknown error"}`,
				);
			}
			return result;
		}

		async function handleRestorePreflight(body) {
			const rawIds = Array.isArray(body.archiveIds)
				? body.archiveIds
				: body.archiveId !== undefined
					? [body.archiveId]
					: [];
			const ids = rawIds.map((id) => String(id ?? "").trim()).filter(Boolean);
			if (!ids.length) return { ok: false, code: "invalid", error: "缺少 archiveId 或 archiveIds" };
			const { currentCwd, candidateProjects } = await collectCandidateProjects();
			const items = [];
			for (const id of ids) items.push(await inspectRestoreTarget(ctx, id));
			const missingCount = items.filter((entry) => entry.ok && entry.cwdExists === false).length;
			return {
				ok: true,
				currentCwd,
				candidateProjects,
				existingProjects: candidateProjects,
				items,
				missingCount,
				allCwdExist: missingCount === 0,
			};
		}

		async function handlePurge(body) {
			let ids = body.archiveIds ?? body.ids;
			if (!ids && body.archiveId !== undefined) ids = [body.archiveId];
			if (ids && !Array.isArray(ids)) ids = [ids];
			ids = (Array.isArray(ids) ? ids : []).map((id) => String(id)).filter(Boolean);
			if (ids.length === 0) return { ok: false, code: "invalid", error: "缺少 archiveIds" };
			const purged = [];
			const errors = [];
			for (const id of ids) {
				const result = await purgeArchive(ctx, id);
				if (result.ok) purged.push(id);
				else errors.push({ archiveId: id, code: result.code ?? "purge-failed", error: result.error ?? "清除失败" });
			}
			if (purged.length > 0) {
				await refreshBadgeAndBroadcast("purge");
				notify(
					"info",
					`已彻底清除 ${purged.length} 个归档条目`,
					`Permanently deleted ${purged.length} archive item(s)`,
				);
			}
			if (purged.length === 0 && errors.length > 0) {
				return { ok: false, code: errors[0].code, error: errors[0].error, purgedCount: 0, purged, errors };
			}
			return { ok: true, purgedCount: purged.length, purged, errors };
		}

		async function handleRebuild() {
			const result = await scheduler.runTask("rebuild");
			// Track A rebuild traverses every .gz under vault/, which also sees the
			// subagent-bundle snapshots stored under vault/subagent-bundles/. Those
			// are attachments, not standalone sessions, so drop the derived rows.
			let removedBundles = 0;
			try {
				const items = [];
				for (let offset = 0; offset < 5000; offset += 500) {
					const page = ctx.store.listArchives({ bucket: "all", limit: 500, offset });
					items.push(...page.items);
					if (items.length >= page.total || page.items.length === 0) break;
				}
				for (const item of items) {
					const rel = String(item.blobRelPath ?? "").replace(/\\/g, "/");
					if (rel.startsWith("vault/subagent-bundles/") || rel.includes("/subagent-bundles/")) {
						ctx.store.deleteArchive(item.id);
						removedBundles += 1;
					}
				}
			} catch {}
			if (result && typeof result === "object") {
				if (removedBundles > 0) {
					result.archives = Math.max(0, Number(result.archives ?? 0) - removedBundles);
					result.skippedBundles = removedBundles;
					try {
						result.stats = ctx.store.getStats();
					} catch {}
				}
			}
			await refreshBadgeAndBroadcast("rebuild");
			if (result?.ok) {
				notify(
					"info",
					`索引重建完成：已恢复 ${result.archives ?? 0} 条归档`,
					`Index rebuilt: ${result.archives ?? 0} archive(s) restored`,
				);
			} else if (result) {
				notify(
					"warning",
					`索引重建完成但有 ${result.errors?.length ?? 0} 个文件失败`,
					`Index rebuilt with ${result.errors?.length ?? 0} file error(s)`,
				);
			}
			return result && typeof result === "object" ? result : { ok: false, code: "internal", error: "重建失败" };
		}

		async function handleRulesGet() {
			return { ok: true, rules: ctx.store.listRules() };
		}

		async function handleRulesPost(body) {
			const action = String(body.action ?? "upsert").toLowerCase();
			const ruleInput = body.rule && typeof body.rule === "object" ? body.rule : null;
			const ruleId = String(body.ruleId ?? body.id ?? ruleInput?.id ?? "").trim();
			if (action === "list") return { ok: true, rules: ctx.store.listRules() };
			if (action === "delete") {
				if (!ruleId) return { ok: false, code: "invalid", error: "缺少 ruleId" };
				const deleted = ctx.store.deleteRule(ruleId);
				return { ok: true, deleted, ruleId };
			}
			if (action === "upsert") {
				if (!ruleInput) return { ok: false, code: "invalid", error: "缺少 rule" };
				const normalized = normalizeRuleInput(ruleInput);
				const rule = ctx.store.upsertRule(normalized);
				return { ok: true, rule };
			}
			if (action === "preview" || action === "run") {
				const target = ruleInput ?? ruleId;
				if (!target) return { ok: false, code: "invalid", error: "缺少规则或 ruleId" };
				if (action === "preview") {
					const preview = await previewRule(ctx, target);
					if (!preview.ok) return preview;
					return { ok: true, ...preview, preview };
				}
				const result = await scheduler.runTask("rule", { rule: target });
				if (!result?.ok) return result ?? { ok: false, code: "internal", error: "规则执行失败" };
				if ((result.archivedCount ?? 0) > 0) {
					await refreshBadgeAndBroadcast("rule");
					notify(
						"info",
						`规则已归档 ${result.archivedCount} 个会话${result.skippedRunning ? `，跳过 ${result.skippedRunning} 个运行中/刚更新会话` : ""}`,
						`Rule archived ${result.archivedCount} session(s)${result.skippedRunning ? `, skipped ${result.skippedRunning} running/recent` : ""}`,
					);
				}
				return result;
			}
			return { ok: false, code: "invalid", error: `未知规则操作：${action}` };
		}

		async function handleShadowPost(body) {
			const action = String(body.action ?? "status").toLowerCase();
			if (action === "setmode") {
				const mode = body.mode === "shadow" ? "shadow" : body.mode === "manual" ? "manual" : "";
				if (!mode) {
					return { ok: false, code: "invalid", error: "保护模式必须是 manual 或 shadow" };
				}
				ctx.settings = { ...ctx.settings, protectionMode: mode };
				try {
					await ensureDir(paths.vaultDir);
					await writeFile(
						modeOverridePath,
						JSON.stringify({ mode, hostModeAtSet: hostProtectionMode, updatedAt: Date.now() }, null, 2),
						"utf8",
					);
				} catch {}
				configureTimers();
				let syncResult = null;
				if (mode === "shadow") {
					try {
						syncResult = await scheduler.runTask("shadow-sync");
					} catch {}
				}
				await refreshBadgeAndBroadcast("mode");
				notify(
					"info",
					mode === "shadow"
						? "已开启防误删影子保护：活跃会话将由硬链接守护，误删后自动进回收站"
						: "已切回仅主动归档模式（后台零额外占用）",
					mode === "shadow"
						? "Shadow delete protection enabled: active sessions are guarded into Trash"
						: "Switched back to manual archive mode (zero background overhead)",
				);
				const status = await shadowManager.status();
				return {
					ok: true,
					protectionMode: mode,
					mode,
					sync: syncResult,
					shadow: { enabled: mode === "shadow", mode, ...status },
				};
			}
			if (action === "sync") {
				const result = await scheduler.runTask("shadow-sync");
				if ((result?.captured ?? 0) > 0) {
					notify(
						"warning",
						`影子保护捕获 ${result.captured} 个被误删的会话，已移入防误删回收站`,
						`Shadow protection caught ${result.captured} deleted session(s) and moved them to Trash`,
					);
				}
				await refreshBadgeAndBroadcast("shadow-sync");
				return { ok: result?.ok !== false, ...result, shadow: result };
			}
			if (action === "sweep") {
				const result = await scheduler.runTask("shadow-sweep");
				await refreshBadgeAndBroadcast("shadow-sweep");
				return { ok: result?.ok !== false, ...result, shadow: result };
			}
			if (action === "status") {
				const status = await shadowManager.status();
				return { ok: true, ...status, shadow: status };
			}
			return { ok: false, code: "invalid", error: `未知影子操作：${action}` };
		}

		const routes = [
			["GET", "/api/v1/meta", () => handleMeta()],
			["GET", "/api/v1/active", (payload) => handleActive(payload)],
			["GET", "/api/v1/items", (payload) => handleItems(payload)],
			[
				"GET",
				"/api/v1/items/*",
				async ({ req, res, query }) => {
					const segments = apiSegments(req);
					const id = segments[1];
					const rest = segments.slice(2);
					if (!id) return { ok: false, code: "invalid", error: "缺少归档 id" };
					if (rest.length === 0) return handleItemDetail(id);
					if (rest[0] === "export") return handleExport(id, query, res);
					if (rest[0] === "subagent" && rest[1]) return handleSubagentRun(id, rest[1]);
					return { ok: false, code: "not-found", error: `未知条目路径：/${rest.join("/")}` };
				},
			],
			["POST", "/api/v1/archive", ({ body }) => handleArchive(body)],
			["POST", "/api/v1/restore/preflight", ({ body }) => handleRestorePreflight(body)],
			["POST", "/api/v1/restore", ({ body }) => handleRestore(body)],
			["POST", "/api/v1/purge", ({ body }) => handlePurge(body)],
			[
				"POST",
				"/api/v1/items/*",
				({ req, body }) => {
					const segments = apiSegments(req);
					const id = segments[1];
					const rest = segments.slice(2);
					if (!id) return { ok: false, code: "invalid", error: "缺少归档 id" };
					if (rest[0] === "meta") return handleItemMeta(id, body);
					return { ok: false, code: "not-found", error: `未知条目路径：/${rest.join("/")}` };
				},
			],
			["POST", "/api/v1/rebuild", () => handleRebuild()],
			["GET", "/api/v1/rules", () => handleRulesGet()],
			["POST", "/api/v1/rules", ({ body }) => handleRulesPost(body)],
			["POST", "/api/v1/shadow", ({ body }) => handleShadowPost(body)],
		];

		// Mount every route even when degraded so the client always receives a
		// structured `{ok:false, code:"no-store"|"no-sqlite"}` response.
		for (const [method, routePath, handler] of routes) {
			const off = host.route?.(method, routePath, guard(handler));
			if (typeof off === "function") disposers.push(off);
		}

		try {
			const tools = createAgentTools(ctx);
			for (const tool of tools) {
				const off = host.registerAgentTool?.(tool);
				if (typeof off === "function") disposers.push(off);
			}
		} catch (err) {
			try {
				host.log?.("warn", `[session-vault] Agent 工具注册失败：${err?.message ?? err}`);
			} catch {}
		}

		try {
			backgroundTask = host.registerBackgroundTask?.({
				id: "session-vault",
				label: "会话归档箱 Session Archive",
				status: `${badgeValue()} archived`,
				check: () => ({ alive: true, status: `${badgeValue()} archived` }),
			});
		} catch {}

		updateBadge(badgeValue());

		let offSettings = null;
		if (typeof host.onSettingsChanged === "function") {
			offSettings = host.onSettingsChanged((next) => {
				const normalized = normalizeSettings(next);
				hostProtectionMode = normalized.protectionMode;
				ctx.settings = normalized;
				void rm(modeOverridePath, { force: true }).catch(() => {});
				configureTimers();
				void refreshBadgeAndBroadcast("settings");
			});
			if (typeof offSettings === "function") disposers.push(offSettings);
		}

		configureTimers();

		async function cleanup() {
			if (cleaned) return;
			cleaned = true;
			for (const off of disposers.splice(0)) {
				try {
					off();
				} catch {}
			}
			try {
				scheduler?.stop();
			} catch {}
			try {
				await shadowManager?.stop();
			} catch {}
			try {
				backgroundTask?.unregister?.();
			} catch {}
			try {
				ctx.store?.close?.();
			} catch {}
			ctx.store = null;
			if (activeSession?.cleanup === cleanup) activeSession = null;
		}

		// The host may dispose the plugin effect instead of calling deactivate().
		try {
			const offEffect = host.effect?.("session-vault:activate", () => {
				void cleanup();
			});
			if (typeof offEffect === "function") disposers.push(offEffect);
		} catch {}

		activeSession = { ctx, cleanup };
	},

	async deactivate() {
		if (!activeSession) return;
		const session = activeSession;
		activeSession = null;
		await session.cleanup();
	},
});
