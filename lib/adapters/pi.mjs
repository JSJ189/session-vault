import { createHash } from "node:crypto";
import { readFile, readdir, stat } from "node:fs/promises";
import { basename, isAbsolute, join, resolve } from "node:path";
import { computeFingerprint, encodePiSessionDir, normalizePathKey, safeSlug } from "../paths.mjs";
import { cachedSummary } from "./summary-cache.mjs";

const TEXT_CAP = 20000;
const THINKING_CAP = 4000;
const MAX_SCAN_DEPTH = 8;
/** observation-pack/objects 里是工具输出的旁路账本，带 .jsonl 后缀但不是会话。 */
const NON_SESSION_DIRS = new Set(["node_modules", "plugin-data", "session-archives", "observation-pack", "objects"]);

export function truncateText(value, cap) {
	const text = typeof value === "string" ? value : String(value ?? "");
	if (text.length <= cap) return text;
	return `${text.slice(0, cap)}…`;
}

export function toTimestamp(value) {
	if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
	if (typeof value === "string" && value.trim()) {
		const parsed = Date.parse(value);
		if (!Number.isNaN(parsed)) return parsed;
	}
	return 0;
}

export function normalizeRole(role) {
	const value = String(role ?? "").toLowerCase();
	if (value === "user" || value === "assistant" || value === "system" || value === "tool" || value === "custom") return value;
	if (value === "toolresult" || value === "tool_result" || value === "tool-result") return "tool";
	return "custom";
}

function summarizeArguments(args) {
	if (args === undefined || args === null) return "";
	if (typeof args === "string") return truncateText(args, 240);
	if (typeof args === "object") {
		const keys = ["command", "cmd", "path", "file_path", "query", "pattern", "url", "task", "prompt"];
		for (const key of keys) {
			if (typeof args[key] === "string" && args[key].trim()) return truncateText(args[key], 240);
		}
		try {
			return truncateText(JSON.stringify(args), 240);
		} catch {
			return "";
		}
	}
	return truncateText(String(args), 240);
}

export function extractContent(content, depth = 0) {
	const result = { text: "", thinking: "", toolCalls: [] };
	if (content === undefined || content === null || depth > 4) return result;
	if (typeof content === "string") {
		result.text = content;
		return result;
	}
	if (typeof content === "object" && !Array.isArray(content)) {
		if (typeof content.text === "string") result.text = content.text;
		if (typeof content.thinking === "string") result.thinking = content.thinking;
		if (typeof content.type === "string" && content.type === "toolCall" && typeof content.name === "string") {
			result.toolCalls.push({ name: content.name, summary: summarizeArguments(content.arguments ?? content.args) });
		}
		if (Array.isArray(content.content)) {
			const nested = extractContent(content.content, depth + 1);
			result.text = result.text || nested.text;
			result.thinking = result.thinking || nested.thinking;
			for (const call of nested.toolCalls) result.toolCalls.push(call);
		}
		return result;
	}
	if (!Array.isArray(content)) return result;
	const textParts = [];
	for (const block of content) {
		if (!block || typeof block !== "object") {
			if (typeof block === "string") textParts.push(block);
			continue;
		}
		const type = String(block.type ?? "");
		if (type === "text" && typeof block.text === "string") {
			textParts.push(block.text);
		} else if (type === "thinking" || type === "reasoning") {
			let thinking = "";
			if (typeof block.thinking === "string") thinking = block.thinking;
			else if (typeof block.text === "string") thinking = block.text;
			if (thinking) result.thinking = result.thinking ? `${result.thinking}\n${thinking}` : thinking;
		} else if (type === "toolCall") {
			if (typeof block.name === "string") {
				result.toolCalls.push({ name: block.name, summary: summarizeArguments(block.arguments ?? block.args) });
			}
		} else if (type === "image") {
			textParts.push("[image]");
		} else if (type === "toolResult") {
			const nested = extractContent(block.content ?? block.text ?? "", depth + 1);
			if (nested.text.trim()) textParts.push(nested.text);
			if (typeof block.name === "string") {
				result.toolCalls.push({ name: block.name, summary: truncateText(nested.text, 240), isError: block.isError === true });
			}
		} else if (typeof block.text === "string") {
			textParts.push(block.text);
		}
	}
	result.text = textParts.join("\n");
	return result;
}

function entryTimestamp(entry) {
	if (!entry || typeof entry !== "object") return 0;
	const fromEntry = toTimestamp(entry.timestamp);
	if (fromEntry) return fromEntry;
	if (entry.message && typeof entry.message === "object") return toTimestamp(entry.message.timestamp);
	return 0;
}

function buildBranchCandidates(entries) {
	const valid = [];
	const byId = new Map();
	const childCount = new Map();
	for (const entry of entries) {
		if (!entry || typeof entry.id !== "string" || !entry.id || entry.type === "session") continue;
		// Standalone metadata entries (session name, nativeCli flags) are not tree branches.
		if (entry.type === "session_info") continue;
		if (entry.type === "custom" && !entry.parentId) continue;
		valid.push(entry);
		byId.set(entry.id, entry);
	}
	for (const entry of valid) {
		const parentId = typeof entry.parentId === "string" ? entry.parentId : null;
		if (parentId && byId.has(parentId)) childCount.set(parentId, (childCount.get(parentId) ?? 0) + 1);
	}
	const leaves = [];
	for (const entry of valid) {
		if ((childCount.get(entry.id) ?? 0) === 0) leaves.push(entry);
	}
	const candidates = [];
	for (const leaf of leaves) {
		const path = [];
		const visited = new Set();
		let cursor = leaf.id;
		while (cursor && byId.has(cursor) && !visited.has(cursor)) {
			visited.add(cursor);
			const node = byId.get(cursor);
			path.push(node);
			cursor = typeof node.parentId === "string" ? node.parentId : null;
		}
		path.reverse();
		let messageCount = 0;
		let lastMessageTimestamp = 0;
		for (const node of path) {
			if (node.type !== "message") continue;
			messageCount += 1;
			const ts = entryTimestamp(node);
			if (ts > lastMessageTimestamp) lastMessageTimestamp = ts;
		}
		candidates.push({
			leafId: leaf.id,
			leafEntry: leaf,
			pathIds: path.map((node) => node.id),
			path,
			totalEntries: path.length,
			messageCount,
			lastMessageTimestamp,
			tailTimestamp: entryTimestamp(leaf),
		});
	}
	return candidates;
}

export function selectMainBranch(candidates, entries) {
	if (!Array.isArray(candidates) || candidates.length === 0) return null;
	let pool = candidates;
	let reask = null;
	for (let i = entries.length - 1; i >= 0; i -= 1) {
		const entry = entries[i];
		if (entry && entry.type === "custom" && entry.customType === "pi-web-ui:reask" && typeof entry.id === "string") {
			reask = entry;
			break;
		}
	}
	if (reask) {
		const selected = [];
		for (const candidate of pool) {
			if (candidate.pathIds.includes(reask.id)) selected.push(candidate);
		}
		if (selected.length > 0) pool = selected;
	}
	let best = pool[0];
	for (const candidate of pool) {
		if (candidate.lastMessageTimestamp !== best.lastMessageTimestamp) {
			if (candidate.lastMessageTimestamp > best.lastMessageTimestamp) best = candidate;
			continue;
		}
		if (candidate.messageCount !== best.messageCount) {
			if (candidate.messageCount > best.messageCount) best = candidate;
			continue;
		}
		if (candidate.totalEntries !== best.totalEntries) {
			if (candidate.totalEntries > best.totalEntries) best = candidate;
			continue;
		}
		if (candidate.tailTimestamp > best.tailTimestamp) best = candidate;
	}
	return best;
}

function isSubagentPath(path) {
	const key = normalizePathKey(path);
	return /(^|\/)(subagent[-_]?sessions?|subagents)(\/|$)/.test(key) || /(^|\/)subagent-runs(\/|$)/.test(key);
}

function isNativeCliEntry(entry) {
	if (!entry || entry.type !== "custom") return false;
	const customType = String(entry.customType ?? "");
	if (/native.?cli/i.test(customType)) return true;
	const data = entry.data && typeof entry.data === "object" ? entry.data : entry;
	return data.nativeCli === true || data.isNativeCli === true;
}

function nameFromSessionInfo(entry) {
	if (!entry) return "";
	if (entry.type === "session_info") {
		if (typeof entry.name === "string" && entry.name.trim()) return entry.name.trim();
		if (entry.data && typeof entry.data.name === "string" && entry.data.name.trim()) return entry.data.name.trim();
		if (entry.message && typeof entry.message.name === "string" && entry.message.name.trim()) return entry.message.name.trim();
	}
	if (entry.type === "custom" && /title/i.test(String(entry.customType ?? ""))) {
		if (typeof entry.title === "string" && entry.title.trim()) return entry.title.trim();
		if (entry.data && typeof entry.data.title === "string" && entry.data.title.trim()) return entry.data.title.trim();
	}
	return "";
}

export function parsePiSessionBuffer(buf, originalPath) {
	const buffer = Buffer.isBuffer(buf) ? buf : Buffer.from(buf ?? "");
	const filePath = originalPath ? resolve(String(originalPath)) : "";
	const text = buffer.toString("utf8");
	const rawEntries = [];
	for (const line of text.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			const parsed = JSON.parse(trimmed);
			if (parsed && typeof parsed === "object") rawEntries.push(parsed);
		} catch {}
	}

	let header = null;
	for (const entry of rawEntries) {
		if (entry.type === "session") {
			header = entry;
			break;
		}
	}
	const entries = rawEntries.filter((entry) => entry && entry.type !== "session");
	const cwd = String(header?.cwd ?? "");
	const headerTimestamp = toTimestamp(header?.timestamp);
	const sessionId = String(header?.id ?? basename(filePath).replace(/\.jsonl$/i, "") ?? "unknown");

	let title = "";
	let isNativeCli = false;
	let subagentMarker = false;
	const customTitles = [];
	for (const entry of entries) {
		const name = nameFromSessionInfo(entry);
		if (name) customTitles.push(name);
		if (isNativeCliEntry(entry)) isNativeCli = true;
		if (entry.type === "custom" && /subagent/i.test(String(entry.customType ?? ""))) subagentMarker = true;
		if (entry.type === "session_info" && (entry.isSubagent === true || entry.subagent === true)) subagentMarker = true;
	}
	if (customTitles.length > 0) title = customTitles[customTitles.length - 1];

	const candidates = buildBranchCandidates(entries);
	const mainCandidate = selectMainBranch(candidates, entries);
	const mainSet = new Set(mainCandidate ? mainCandidate.pathIds : []);

	const orderedCandidates = [];
	if (mainCandidate) orderedCandidates.push(mainCandidate);
	const sideCandidates = [];
	for (const candidate of candidates) {
		if (candidate !== mainCandidate) sideCandidates.push(candidate);
	}
	sideCandidates.sort((a, b) => b.lastMessageTimestamp - a.lastMessageTimestamp || b.messageCount - a.messageCount);
	for (const candidate of sideCandidates) orderedCandidates.push(candidate);

	const branchIdOfLeaf = new Map();
	const branches = [];
	if (mainCandidate) {
		branches.push({
			leafId: "main",
			isMain: true,
			messageCount: mainCandidate.messageCount,
			lastTimestamp: mainCandidate.lastMessageTimestamp,
			label: "主对话",
		});
		branchIdOfLeaf.set(mainCandidate.leafId, "main");
	}
	let sideIndex = 0;
	for (const candidate of sideCandidates) {
		sideIndex += 1;
		branches.push({
			leafId: candidate.leafId,
			isMain: false,
			messageCount: candidate.messageCount,
			lastTimestamp: candidate.lastMessageTimestamp,
			label: `侧枝 ${sideIndex}`,
		});
		branchIdOfLeaf.set(candidate.leafId, candidate.leafId);
	}
	if (branches.length === 0) {
		branches.push({ leafId: "main", isMain: true, messageCount: 0, lastTimestamp: 0, label: "主对话" });
	}

	const turnById = new Map();
	for (const entry of entries) {
		if (entry.type !== "message" || !entry.message || typeof entry.id !== "string") continue;
		const message = entry.message;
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
		const timestamp = entryTimestamp(entry);
		turnById.set(entry.id, {
			id: entry.id,
			parentId: typeof entry.parentId === "string" ? entry.parentId : null,
			branchId: "main",
			isMainBranch: true,
			role,
			timestamp,
			text: truncateText(extracted.text, TEXT_CAP),
			thinking: extracted.thinking ? truncateText(extracted.thinking, THINKING_CAP) : undefined,
			toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
			model: typeof message.model === "string" ? message.model : undefined,
		});
	}

	const turns = [];
	const emitted = new Set();
	for (const candidate of orderedCandidates) {
		const branchId = branchIdOfLeaf.get(candidate.leafId) ?? "main";
		const isMain = candidate === mainCandidate;
		for (const id of candidate.pathIds) {
			const turn = turnById.get(id);
			if (!turn || emitted.has(id)) continue;
			if (!isMain && mainSet.has(id)) continue;
			emitted.add(id);
			turn.branchId = branchId;
			turn.isMainBranch = isMain;
			turns.push(turn);
		}
	}
	for (const [id, turn] of turnById) {
		if (emitted.has(id)) continue;
		emitted.add(id);
		turns.push(turn);
	}

	let firstUser = "";
	for (const turn of turns) {
		if (turn.role === "user" && turn.text.trim()) {
			firstUser = turn.text.trim();
			break;
		}
	}
	const firstMessage = truncateText(firstUser.replace(/\s+/g, " ").trim(), 240);
	if (!title) title = truncateText(firstUser.replace(/\s+/g, " ").trim(), 120) || "未命名会话";

	let createdAt = headerTimestamp;
	let updatedAt = headerTimestamp;
	for (const turn of turns) {
		if (turn.timestamp > 0) {
			if (!createdAt || turn.timestamp < createdAt) createdAt = turn.timestamp;
			if (turn.timestamp > updatedAt) updatedAt = turn.timestamp;
		}
	}
	if (!createdAt) createdAt = Date.now();
	if (!updatedAt) updatedAt = createdAt;

	const parentSessionPath = header && typeof header.parentSession === "string" ? header.parentSession : null;
	let role = "main";
	if (subagentMarker || (filePath && isSubagentPath(filePath)) || header?.isSubagent === true || header?.subagent === true) {
		role = "subagent";
	} else if (parentSessionPath || header?.parentSessionId) {
		role = "fork";
	}

	const messageCount = turns.filter((turn) => turn.role !== "system").length;
	return {
		engine: "pi",
		adapter: "pi",
		headerPresent: header !== null,
		sessionId,
		originalPath: filePath,
		cwd,
		cwdSlug: safeSlug(cwd || sessionId),
		title,
		firstMessage,
		role,
		pinned: header?.pinned === true,
		isNativeCli,
		parentSessionPath,
		parentConvId: null,
		driverSessionId: null,
		subagentMeta: null,
		createdAt,
		updatedAt,
		messageCount,
		branchCount: branches.length,
		branches,
		turns,
		rawBytes: buffer.length,
		sha256: createHash("sha256").update(buffer).digest("hex"),
		fingerprint: computeFingerprint(cwd, firstUser),
	};
}

export async function parsePiSessionFile(filePath) {
	const fullPath = isAbsolute(String(filePath)) ? String(filePath) : resolve(String(filePath));
	const buffer = await readFile(fullPath);
	return parsePiSessionBuffer(buffer, fullPath);
}

async function collectJsonl(dir, depth, out) {
	if (depth > MAX_SCAN_DEPTH) return;
	let entries = [];
	try {
		entries = await readdir(dir, { withFileTypes: true });
	} catch {
		return;
	}
	for (const entry of entries) {
		const name = entry.name;
		if (name.startsWith(".")) continue;
		const full = join(dir, name);
		if (entry.isDirectory()) {
			if ((NON_SESSION_DIRS.has(name))) continue;
			await collectJsonl(full, depth + 1, out);
		} else if (entry.isFile() && name.toLowerCase().endsWith(".jsonl")) {
			if (out.length >= 5000) return;
			out.push(full);
		}
	}
}

export async function scanPiSessions(sessionsDir, cwd) {
	if (!sessionsDir) return [];
	const files = [];
	await collectJsonl(sessionScanRoot(sessionsDir, cwd), 0, files);
	const sessions = [];
	for (const file of files) {
		try {
			const session = await parsePiSessionFile(file);
			if (session.headerPresent !== false) sessions.push(session);
		} catch {}
	}
	sessions.sort((a, b) => b.updatedAt - a.updatedAt);
	return sessions;
}

/** 列表/血缘视图专用：命中摘要缓存时只花 stat，不再逐文件完整解析。 */
export async function scanPiSessionSummaries(sessionsDir, cwd) {
	if (!sessionsDir) return [];
	const files = [];
	await collectJsonl(sessionScanRoot(sessionsDir, cwd), 0, files);
	const summaries = [];
	for (const file of files) {
		try {
			const info = await stat(file);
			const summary = await cachedSummary(file, info, () => parsePiSessionFile(file));
			if (summary.headerPresent !== false) summaries.push(summary);
		} catch {}
	}
	summaries.sort((a, b) => b.updatedAt - a.updatedAt);
	return summaries;
}

/** 有 cwd 时直接进该项目的会话目录，不再扫全盘 1000+ 文件。 */
function sessionScanRoot(sessionsDir, cwd) {
	const root = String(sessionsDir);
	return cwd ? encodePiSessionDir(root, cwd) : root;
}
