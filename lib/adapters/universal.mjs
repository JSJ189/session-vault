import { createHash } from "node:crypto";
import { readFile, readdir, stat } from "node:fs/promises";
import { basename, isAbsolute, join, resolve } from "node:path";
import { computeFingerprint, encodeUniversalSessionDir, normalizePathKey, safeSlug } from "../paths.mjs";
import { extractContent, normalizeRole, toTimestamp, truncateText } from "./pi.mjs";
import { cachedSummary } from "./summary-cache.mjs";

const TEXT_CAP = 20000;
const THINKING_CAP = 4000;

function inferEngineFromPath(filePath, fallback) {
	const parts = normalizePathKey(filePath).split("/");
	for (let i = 0; i < parts.length - 1; i += 1) {
		if (parts[i] === "universal-sessions" || parts[i] === "universal") return parts[i + 1] || fallback || "universal";
	}
	return fallback || "universal";
}

function forkFromValue(data) {
	const value = data?.forkFrom;
	if (typeof value === "string" && value.trim()) return value.trim();
	if (value && typeof value === "object" && typeof value.id === "string") return value.id;
	return null;
}

export function parseUniversalSessionBuffer(buf, originalPath, engineHint) {
	const buffer = Buffer.isBuffer(buf) ? buf : Buffer.from(buf ?? "");
	const filePath = originalPath ? resolve(String(originalPath)) : "";
	let data;
	try {
		data = JSON.parse(buffer.toString("utf8"));
	} catch (err) {
		throw new Error(`[session-archive] 无法解析 Universal 会话 JSON: ${err?.message ?? err}`);
	}
	if (!data || typeof data !== "object") throw new Error("[session-archive] Universal 会话 JSON 不是对象");
	const engine = String(data.engine || engineHint || inferEngineFromPath(filePath, "universal"));
	const messages = Array.isArray(data.messages) ? data.messages : [];
	const sessionId = String(data.id ?? basename(filePath).replace(/\.json$/i, ""));

	const turns = [];
	let previousId = null;
	for (let index = 0; index < messages.length; index += 1) {
		const message = messages[index];
		if (!message || typeof message !== "object") continue;
		const id = typeof message.id === "string" && message.id ? message.id : `${sessionId}-m${index}`;
		const extracted = extractContent(message.content);
		const role = normalizeRole(message.role);
		const toolCalls = [];
		for (const call of extracted.toolCalls) toolCalls.push(call);
		if (role === "tool" && message.toolName) {
			toolCalls.push({
				name: String(message.toolName),
				summary: truncateText(extracted.text, 240),
				isError: message.isError === true,
			});
		}
		const timestamp = toTimestamp(message.timestamp) || toTimestamp(data.createdAt);
		turns.push({
			id,
			parentId: typeof message.parentId === "string" ? message.parentId : previousId,
			branchId: "main",
			isMainBranch: true,
			role,
			timestamp,
			text: truncateText(extracted.text, TEXT_CAP),
			thinking: extracted.thinking ? truncateText(extracted.thinking, THINKING_CAP) : undefined,
			toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
			model: typeof message.model === "string" ? message.model : undefined,
		});
		previousId = id;
	}

	const visibleTurns = turns.filter((turn) => turn.role !== "system");
	let firstUser = "";
	for (const turn of turns) {
		if (turn.role === "user" && turn.text.trim()) {
			firstUser = turn.text.trim();
			break;
		}
	}
	let lastTimestamp = 0;
	for (const turn of turns) if (turn.timestamp > lastTimestamp) lastTimestamp = turn.timestamp;

	const cwd = String(data.cwd ?? data.projectCwd ?? data.cwdPath ?? data.workingDirectory ?? "");
	const title = String(data.title ?? "").trim() || truncateText(firstUser.replace(/\s+/g, " "), 120) || "未命名会话";
	const forkFrom = forkFromValue(data);
	let role = "main";
	if (data.isSubagent === true) role = "subagent";
	else if (forkFrom || /\((分支|fork)\)/i.test(title)) role = "fork";

	const createdAt = toTimestamp(data.createdAt) || turns[0]?.timestamp || Date.now();
	const updatedAt = toTimestamp(data.updatedAt) || lastTimestamp || createdAt;
	let template = null;
	if (typeof data.subagentTemplate === "string") template = data.subagentTemplate;
	else if (data.subagentTemplate && typeof data.subagentTemplate === "object") {
		template = String(data.subagentTemplate.name ?? data.subagentTemplate.id ?? "") || null;
	}
	const subagentMeta =
		role === "subagent"
			? {
					type: typeof data.subagentType === "string" ? data.subagentType : undefined,
					template: template ?? undefined,
					prompt: typeof data.subagentPrompt === "string" ? truncateText(data.subagentPrompt, 2000) : undefined,
					model: typeof data.subagentModel === "string" ? data.subagentModel : undefined,
				}
			: null;

	const parentConvId = data.subagentParentId ? String(data.subagentParentId) : forkFrom;
	const messageCount = visibleTurns.length;
	const branches = [
		{
			leafId: "main",
			isMain: true,
			messageCount,
			lastTimestamp,
			label: "主对话",
		},
	];

	return {
		engine,
		adapter: "universal",
		sessionId,
		originalPath: filePath,
		cwd,
		cwdSlug: safeSlug(cwd || sessionId),
		title,
		firstMessage: truncateText(firstUser.replace(/\s+/g, " ").trim(), 240),
		role,
		pinned: data.pinned === true,
		isNativeCli: data.isNativeCli === true || data.nativeCli === true || data.driverKind === "native-cli",
		parentSessionPath: null,
		parentConvId: parentConvId ?? null,
		driverSessionId: data.driverSessionId ? String(data.driverSessionId) : null,
		subagentMeta,
		createdAt,
		updatedAt,
		messageCount,
		branchCount: 1,
		branches,
		turns,
		rawBytes: buffer.length,
		sha256: createHash("sha256").update(buffer).digest("hex"),
		fingerprint: computeFingerprint(cwd, firstUser),
	};
}

export async function parseUniversalSessionFile(filePath, engineHint) {
	const fullPath = isAbsolute(String(filePath)) ? String(filePath) : resolve(String(filePath));
	const buffer = await readFile(fullPath);
	const engine = engineHint || inferEngineFromPath(fullPath, "universal");
	return parseUniversalSessionBuffer(buffer, fullPath, engine);
}

async function listDir(dir) {
	try {
		return await readdir(dir, { withFileTypes: true });
	} catch {
		return [];
	}
}

export async function scanUniversalSessions(universalDir, cwd) {
	if (!universalDir) return [];
	const sessions = [];
	for await (const { filePath, engine } of universalSessionFiles(universalDir, cwd)) {
		if (sessions.length >= 20000) break;
		try {
			sessions.push(await parseUniversalSessionFile(filePath, engine));
		} catch {}
	}
	sessions.sort((a, b) => b.updatedAt - a.updatedAt);
	return sessions;
}

/** 列表/血缘视图专用：命中摘要缓存时只花 stat。 */
export async function scanUniversalSessionSummaries(universalDir, cwd) {
	if (!universalDir) return [];
	const summaries = [];
	for await (const { filePath, engine } of universalSessionFiles(universalDir, cwd)) {
		if (summaries.length >= 20000) break;
		try {
			const info = await stat(filePath);
			summaries.push(await cachedSummary(filePath, info, () => parseUniversalSessionFile(filePath, engine)));
		} catch {}
	}
	summaries.sort((a, b) => b.updatedAt - a.updatedAt);
	return summaries;
}

async function* universalSessionFiles(universalDir, cwd) {
	if (!universalDir) return;
	const root = String(universalDir);
	const engineEntries = await listDir(root);
	for (const engineEntry of engineEntries) {
		if (!engineEntry.isDirectory() || engineEntry.name.startsWith(".")) continue;
		const engine = engineEntry.name;
		const engineDir = join(root, engine);
		// 有 cwd 时直接进 <engine>/<cwd-hash>，不遍历所有项目目录
		let cwdDirs;
		if (cwd) {
			cwdDirs = [encodeUniversalSessionDir(root, engine, cwd)];
		} else {
			cwdDirs = [];
			for (const cwdEntry of await listDir(engineDir)) {
				if (cwdEntry.isDirectory()) cwdDirs.push(join(engineDir, cwdEntry.name));
			}
		}
		for (const cwdDir of cwdDirs) {
			for (const file of await listDir(cwdDir)) {
				if (!file.isFile() || !file.name.toLowerCase().endsWith(".json")) continue;
				yield { filePath: join(cwdDir, file.name), engine };
			}
		}
	}
}

export async function locateUniversalSession(universalDir, pathOrConvId, engineHint) {
	const target = String(pathOrConvId ?? "").trim();
	if (!target) return null;
	const looksLikePath = /[\\/]/.test(target) || /\.json$/i.test(target);
	if (looksLikePath) {
		const full = isAbsolute(target) ? target : resolve(target);
		try {
			const buffer = await readFile(full);
			const data = JSON.parse(buffer.toString("utf8"));
			return {
				filePath: full,
				engine: String(data?.engine || engineHint || inferEngineFromPath(full, "universal")),
				data,
			};
		} catch {}
	}
	if (!universalDir) return null;
	const safeId = target.replace(/[^a-zA-Z0-9_-]/g, "_");
	const engineEntries = await listDir(String(universalDir));
	for (const engineEntry of engineEntries) {
		if (!engineEntry.isDirectory() || engineEntry.name.startsWith(".")) continue;
		if (engineHint && engineEntry.name !== engineHint) continue;
		const engineDir = join(String(universalDir), engineEntry.name);
		const cwdEntries = await listDir(engineDir);
		for (const cwdEntry of cwdEntries) {
			if (!cwdEntry.isDirectory()) continue;
			const cwdDir = join(engineDir, cwdEntry.name);
			const files = await listDir(cwdDir);
			for (const file of files) {
				if (!file.isFile() || !file.name.toLowerCase().endsWith(".json")) continue;
				const stem = file.name.replace(/\.json$/i, "");
				if (stem !== safeId && stem !== target) continue;
				const full = join(cwdDir, file.name);
				try {
					const buffer = await readFile(full);
					const data = JSON.parse(buffer.toString("utf8"));
					if (data && data.id && String(data.id) !== target) continue;
					return { filePath: full, engine: engineEntry.name, data };
				} catch {}
			}
		}
	}
	return null;
}

export { inferEngineFromPath };
