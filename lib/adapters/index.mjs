import { gunzipSync } from "node:zlib";
import { readFile, stat } from "node:fs/promises";
import { basename, isAbsolute, resolve } from "node:path";
import { normalizePathKey } from "../paths.mjs";
import { parsePiSessionBuffer, parsePiSessionFile, scanPiSessionSummaries, scanPiSessions } from "./pi.mjs";
import {
	locateUniversalSession,
	parseUniversalSessionBuffer,
	parseUniversalSessionFile,
	scanUniversalSessionSummaries,
	scanUniversalSessions,
} from "./universal.mjs";

function matchesCwd(sessionCwd, wanted) {
	if (!wanted) return true;
	if (!sessionCwd) return false;
	return normalizePathKey(sessionCwd) === normalizePathKey(wanted);
}

function applySessionFilter(all, options) {
	const q = typeof options.q === "string" ? options.q.trim().toLowerCase() : "";
	const result = [];
	for (const session of all) {
		if (options.engine && options.engine !== "all" && session.engine !== options.engine) continue;
		if (options.role && options.role !== "all" && session.role !== options.role) continue;
		if (options.cwd && !matchesCwd(session.cwd, options.cwd)) continue;
		if (q) {
			const haystack = `${session.title}\n${session.firstMessage}`.toLowerCase();
			if (!haystack.includes(q)) continue;
		}
		result.push(session);
	}
	result.sort((a, b) => b.updatedAt - a.updatedAt);
	return result;
}

export async function scanAllActiveSessions(paths, filter) {
	const options = filter && typeof filter === "object" ? filter : {};
	const all = [];
	const piSessions = await scanPiSessions(paths?.sessionsDir);
	for (const session of piSessions) all.push(session);
	const universalSessions = await scanUniversalSessions(paths?.universalDir);
	for (const session of universalSessions) all.push(session);
	return applySessionFilter(all, options);
}

/**
 * 列表与血缘判定只需要摘要。走 mtime+size 缓存，命中时 1013 个会话从 ~9 秒降到 ~14 ms。
 * 需要 turns 完整内容的调用方（阅读器、归档打包、id 定位）继续用 scanAllActiveSessions。
 */
export async function scanAllActiveSummaries(paths, filter) {
	const options = filter && typeof filter === "object" ? filter : {};
	// projectDir 只用于收窄扫描目录（/active 的当前项目视图）；cwd 仍是解析后的头部比对条件。
	const projectDir = typeof options.projectDir === "string" ? options.projectDir : "";
	const piSessions = await scanPiSessionSummaries(paths?.sessionsDir, projectDir);
	const universalSessions = await scanUniversalSessionSummaries(paths?.universalDir, projectDir);
	return applySessionFilter([...piSessions, ...universalSessions], options);
}

async function fileExists(p) {
	try {
		const info = await stat(p);
		return info.isFile();
	} catch {
		return false;
	}
}

export async function locateActiveSession(paths, target, engineHint) {
	const descriptor = target && typeof target === "object" ? target : { pathOrId: target };
	const raw = String(
		descriptor.pathOrId ?? descriptor.originalPath ?? descriptor.filePath ?? descriptor.sessionId ?? descriptor.id ?? "",
	).trim();
	if (!raw) return null;
	const hint = engineHint || descriptor.engine || null;
	const looksJsonl = /\.jsonl$/i.test(raw);
	const looksJson = /\.json$/i.test(raw) && !looksJsonl;

	if (looksJsonl || hint === "pi") {
		const candidate = isAbsolute(raw) ? raw : resolve(raw);
		if (await fileExists(candidate)) return { filePath: candidate, engine: "pi", adapter: "pi" };
		const sessions = await scanPiSessions(paths?.sessionsDir);
		const key = normalizePathKey(raw);
		for (const session of sessions) {
			if (session.sessionId === raw) return { filePath: session.originalPath, engine: "pi", adapter: "pi", session };
			if (normalizePathKey(session.originalPath) === key) {
				return { filePath: session.originalPath, engine: "pi", adapter: "pi", session };
			}
			if (basename(session.originalPath).toLowerCase() === basename(raw).toLowerCase()) {
				return { filePath: session.originalPath, engine: "pi", adapter: "pi", session };
			}
		}
		if (looksJsonl) return null;
	}

	if (looksJson || hint === "universal" || (hint && hint !== "pi") || !hint) {
		const engineHint = hint && hint !== "pi" && hint !== "universal" ? hint : descriptor.engine;
		const located = await locateUniversalSession(paths?.universalDir, raw, engineHint);
		if (located) return { filePath: located.filePath, engine: located.engine, adapter: "universal", data: located.data };
	}

	if (!looksJson && !looksJsonl) {
		const sessions = await scanPiSessions(paths?.sessionsDir);
		for (const session of sessions) {
			if (session.sessionId === raw) return { filePath: session.originalPath, engine: "pi", adapter: "pi", session };
		}
	}
	return null;
}

export async function parseSessionFile(filePath, adapterHint, engineHint) {
	const adapter = adapterHint || (/\.jsonl$/i.test(String(filePath)) ? "pi" : "universal");
	if (adapter === "pi") return parsePiSessionFile(filePath);
	return parseUniversalSessionFile(filePath, engineHint);
}

export async function parseArchivedBlob(blobPath, adapter, engine, originalPath) {
	const raw = await readFile(String(blobPath));
	const buffer = gunzipSync(raw);
	const targetPath = originalPath || String(blobPath);
	if (adapter === "pi") return parsePiSessionBuffer(buffer, targetPath);
	return parseUniversalSessionBuffer(buffer, targetPath, engine);
}

export function findFamilyMembers(activeList, targetSession) {
	if (!Array.isArray(activeList) || !targetSession) return [];
	const targetPathKey = normalizePathKey(targetSession.originalPath);
	const targetParentPathKey = targetSession.parentSessionPath ? normalizePathKey(targetSession.parentSessionPath) : "";
	const targetCwdKey = normalizePathKey(targetSession.cwd || "");
	const members = [];
	for (const candidate of activeList) {
		if (!candidate || candidate === targetSession) continue;
		const candidatePathKey = normalizePathKey(candidate.originalPath);
		if (candidatePathKey === targetPathKey) continue;
		if (targetCwdKey && candidate.cwd && normalizePathKey(candidate.cwd) !== targetCwdKey) continue;
		const candidateParentPathKey = candidate.parentSessionPath ? normalizePathKey(candidate.parentSessionPath) : "";
		let related = false;
		if (candidateParentPathKey && candidateParentPathKey === targetPathKey) related = true;
		if (!related && targetParentPathKey && candidatePathKey === targetParentPathKey) related = true;
		if (!related && candidate.parentConvId && candidate.parentConvId === targetSession.sessionId) related = true;
		if (!related && targetSession.parentConvId && candidate.sessionId === targetSession.parentConvId) related = true;
		if (!related && targetSession.parentConvId && candidate.parentConvId === targetSession.parentConvId) related = true;
		if (
			!related &&
			candidate.fingerprint &&
			targetSession.fingerprint &&
			candidate.fingerprint === targetSession.fingerprint &&
			(candidate.role !== "main" || targetSession.role !== "main")
		) {
			related = true;
		}
		if (related) members.push(candidate);
	}
	return members;
}

export function findLinkedPersistedSubagents(activeList, parentSession) {
	if (!Array.isArray(activeList) || !parentSession) return [];
	const parentPathKey = normalizePathKey(parentSession.originalPath);
	const parentCwdKey = normalizePathKey(parentSession.cwd || "");
	const result = [];
	for (const candidate of activeList) {
		if (!candidate || candidate.role !== "subagent") continue;
		if (candidate.sessionId === parentSession.sessionId) continue;
		if (parentCwdKey && candidate.cwd && normalizePathKey(candidate.cwd) !== parentCwdKey) continue;
		let linked = false;
		if (candidate.parentConvId && candidate.parentConvId === parentSession.sessionId) linked = true;
		if (!linked && candidate.parentSessionPath && normalizePathKey(candidate.parentSessionPath) === parentPathKey) linked = true;
		if (linked) result.push(candidate);
	}
	return result;
}
