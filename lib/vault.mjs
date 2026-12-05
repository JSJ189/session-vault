import { createHash, randomBytes } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import { appendFile, readFile, readdir, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import {
	encodePiSessionDir,
	encodeUniversalSessionDir,
	ensureDir,
	isExistingDir,
	normalizePathKey,
	safeSlug,
} from "./paths.mjs";
import {
	findFamilyMembers,
	findLinkedPersistedSubagents,
	locateActiveSession,
	parseArchivedBlob,
	parseSessionFile,
	scanAllActiveSummaries,
} from "./adapters/index.mjs";
import { parsePiSessionBuffer } from "./adapters/pi.mjs";
import { parseUniversalSessionBuffer } from "./adapters/universal.mjs";
import { findLinkedSubagentRuns, bundleSubagentRuns, readBundledSubagentRun } from "./adapters/subagent-runs.mjs";

const MTIME_GUARD_MS = 10000;

function sha256(buffer) {
	return createHash("sha256").update(buffer).digest("hex");
}

function newArchiveId() {
	return `arc_${Date.now().toString(36)}_${randomBytes(4).toString("hex")}`;
}

function shortId(archiveId) {
	const text = String(archiveId ?? "");
	return text.replace(/^arc_/, "").slice(-6).replace(/[^a-zA-Z0-9]/g, "") || randomBytes(3).toString("hex");
}

function safeFileName(value, fallback) {
	const cleaned = String(value ?? "")
		.replace(/[\\/:*?"<>|]+/g, "_")
		.replace(/\s+/g, "_")
		.slice(0, 120);
	return cleaned || fallback;
}

function requireContext(ctx) {
	if (!ctx || !ctx.paths || !ctx.store) throw new Error("[session-vault] vault 需要 ctx.paths 与 ctx.store");
	return ctx;
}

function isNormalizedSession(value) {
	return !!(
		value &&
		typeof value === "object" &&
		value.adapter &&
		value.sessionId &&
		value.originalPath &&
		Array.isArray(value.turns) &&
		Array.isArray(value.branches)
	);
}

function buildSummary(session) {
	let firstUser = "";
	let lastAssistant = "";
	for (const turn of session.turns) {
		if (!firstUser && turn.role === "user" && turn.text.trim()) firstUser = turn.text.trim();
		if (turn.role === "assistant" && turn.text.trim()) lastAssistant = turn.text.trim();
	}
	const parts = [];
	if (firstUser) parts.push(firstUser.replace(/\s+/g, " ").slice(0, 220));
	if (lastAssistant && lastAssistant !== firstUser) parts.push(lastAssistant.replace(/\s+/g, " ").slice(0, 220));
	return parts.join(" — ").slice(0, 480);
}

function buildChunks(session, subagentRefs) {
	const chunks = [];
	let index = 0;
	for (const turn of session.turns) {
		const parts = [];
		if (turn.text) parts.push(turn.text);
		if (turn.thinking) parts.push(`[思考] ${turn.thinking}`);
		if (Array.isArray(turn.toolCalls)) {
			for (const call of turn.toolCalls) parts.push(`[工具] ${call.name}: ${call.summary}`);
		}
		const content = parts.join("\n").trim();
		chunks.push({
			branchId: turn.branchId || "main",
			isMainBranch: turn.isMainBranch !== false,
			turnIndex: index,
			role: turn.role,
			title: index === 0 ? session.title : "",
			content: content || " ",
		});
		index += 1;
	}
	for (const ref of subagentRefs) {
		const content = [`[子代理] ${ref.title}`, ref.promptPreview, ref.outputPreview].filter(Boolean).join("\n");
		chunks.push({
			branchId: "subagents",
			isMainBranch: false,
			turnIndex: index,
			role: "subagent_run",
			title: ref.title,
			content: content || " ",
		});
		index += 1;
	}
	return chunks;
}

async function appendManifest(ctx, entry) {
	await ensureDir(ctx.paths.vaultDir);
	const payload = { ts: Date.now(), ...entry };
	await appendFile(join(ctx.paths.vaultDir, "vault-manifest.jsonl"), `${JSON.stringify(payload)}\n`, "utf8");
	return payload;
}

async function readManifest(ctx) {
	try {
		const text = await readFile(join(ctx.paths.vaultDir, "vault-manifest.jsonl"), "utf8");
		const entries = [];
		for (const line of text.split(/\r?\n/)) {
			if (!line.trim()) continue;
			try {
				const parsed = JSON.parse(line);
				if (parsed && typeof parsed === "object") entries.push(parsed);
			} catch {}
		}
		return entries;
	} catch {
		return [];
	}
}

async function pathExists(p) {
	try {
		await stat(p);
		return true;
	} catch {
		return false;
	}
}

async function uniqueBlobPath(finalPath) {
	if (!(await pathExists(finalPath))) return finalPath;
	const lower = finalPath.toLowerCase();
	let suffix = ".json.gz";
	if (lower.endsWith(".jsonl.gz")) suffix = ".jsonl.gz";
	else if (lower.endsWith(".json.gz")) suffix = ".json.gz";
	const base = finalPath.slice(0, finalPath.length - suffix.length);
	for (let i = 1; i <= 99; i += 1) {
		const candidate = `${base}-${i}${suffix}`;
		if (!(await pathExists(candidate))) return candidate;
	}
	return `${base}-${randomBytes(4).toString("hex")}${suffix}`;
}

function blobRelativePath(session, archiveId) {
	if (session.adapter === "pi") {
		const original = basename(session.originalPath || "");
		const fileName = /\.jsonl$/i.test(original) ? original : `${safeFileName(session.sessionId, "session")}.jsonl`;
		return `vault/pi/${safeSlug(session.cwdSlug || session.cwd || session.sessionId)}/${safeFileName(fileName, "session.jsonl")}.gz`;
	}
	const engine = safeFileName(session.engine || "universal", "universal");
	const cwdKey = normalizePathKey(session.cwd || dirname(session.originalPath || archiveId));
	const hash = createHash("sha256").update(cwdKey).digest("hex").slice(0, 16);
	const fileName = `${safeFileName(session.sessionId, "conversation")}.json.gz`;
	return `vault/universal/${engine}/${hash}/${fileName}`;
}

async function parseBufferFor(adapter, engine, buffer, filePath) {
	if (adapter === "pi") return parsePiSessionBuffer(buffer, filePath);
	return parseUniversalSessionBuffer(buffer, filePath, engine);
}

function reject(code, error, extra) {
	return { ok: false, code, error, ...(extra && typeof extra === "object" ? extra : {}) };
}

export async function archiveSession(ctx, req) {
	requireContext(ctx);
	const request = req && typeof req === "object" ? req : {};
	const target = request.target;
	const engineHint = request.engine || (target && typeof target === "object" ? target.engine : undefined);

	let session = null;
	let filePath = "";
	if (isNormalizedSession(target)) {
		session = target;
		filePath = target.originalPath;
	} else {
		const located = await locateActiveSession(ctx.paths, target, engineHint);
		if (!located) return reject("not-found", `找不到会话：${typeof target === "object" ? JSON.stringify(target) : target}`);
		filePath = located.filePath;
		session = located.session || (await parseSessionFile(filePath, located.adapter, located.engine));
	}
	if (!filePath) return reject("not-found", "会话缺少原始文件路径");

	let fileStat;
	try {
		fileStat = await stat(filePath);
	} catch {
		return reject("not-found", `源会话文件不存在：${filePath}`);
	}
	if (!fileStat.isFile()) return reject("not-found", `源会话不是文件：${filePath}`);

	const running =
		session.isRunning === true ||
		(typeof ctx.isRunning === "function" && (await ctx.isRunning(filePath, session.sessionId)));
	if (running) return reject("running", "会话正在运行，已拒绝归档", { skippedRunning: [{ path: filePath, reason: "running" }] });

	if (!request.forceMtime && Date.now() - Number(fileStat.mtimeMs ?? 0) < MTIME_GUARD_MS) {
		return reject("recently-modified", "会话文件 10 秒内仍在更新，已拒绝归档（可稍后重试）", {
			skippedRunning: [{ path: filePath, reason: "recently-modified" }],
		});
	}

	const raw = await readFile(filePath);
	let activeSession = session;
	if (session.sha256 && sha256(raw) !== session.sha256) {
		activeSession = await parseBufferFor(session.adapter, session.engine, raw, filePath);
	}
	session = activeSession;
	if (session.adapter === "pi" && session.headerPresent === false) {
		return reject("invalid-session", "文件缺少 Pi 会话头，疑似工具输出旁路账本，已拒绝归档");
	}

	const archiveId = newArchiveId();
	const blobRel = blobRelativePath(session, archiveId);
	const blobAbs = await uniqueBlobPath(join(ctx.paths.vaultDir, blobRel));
	const effectiveRel = relative(ctx.paths.vaultDir, blobAbs).replace(/\\/g, "/");
	await ensureDir(dirname(blobAbs));

	const gzBuffer = gzipSync(raw, { level: 9 });
	const tmpPath = `${blobAbs}.tmp-${randomBytes(4).toString("hex")}`;
	await writeFile(tmpPath, gzBuffer);
	try {
		const verify = gunzipSync(await readFile(tmpPath));
		if (sha256(verify) !== sha256(raw)) throw new Error("gzip 回读校验 SHA-256 不一致");
		await rename(tmpPath, blobAbs);
	} catch (err) {
		try {
			await unlink(tmpPath);
		} catch {}
		throw err;
	}

	const now = Date.now();
	const includeSubagents =
		request.includeSubagents === undefined
			? ctx.settings?.includeSubagentsByDefault !== false
			: request.includeSubagents !== false;
	const subagentRefs = [];
	let bundleRel = null;
	let linkedRuns = [];
	if (includeSubagents && session.role !== "subagent") {
		try {
			linkedRuns = await findLinkedSubagentRuns(ctx.paths.subagentRunsDir, { path: filePath, cwd: session.cwd });
			if (linkedRuns.length > 0) {
				const bundleAbs = join(ctx.paths.vaultDir, "vault", "subagent-bundles", archiveId);
				const refs = await bundleSubagentRuns(linkedRuns, bundleAbs);
				for (const ref of refs) subagentRefs.push(ref);
				bundleRel = relative(ctx.paths.vaultDir, bundleAbs).replace(/\\/g, "/");
			}
		} catch {}
	}

	const record = {
		id: archiveId,
		bucket: "vault",
		engine: session.engine,
		adapter: session.adapter,
		role: session.role,
		sessionId: session.sessionId,
		cwd: session.cwd,
		title: session.title,
		firstMessage: session.firstMessage,
		summary: buildSummary(session),
		tags: Array.isArray(request.tags) ? request.tags : [],
		pinned: session.pinned === true,
		isNativeCli: session.isNativeCli === true,
		originalPath: filePath,
		blobRelPath: effectiveRel,
		rawBytes: raw.length,
		gzBytes: gzBuffer.length,
		sha256: sha256(raw),
		messageCount: session.messageCount,
		branchCount: session.branchCount,
		parentSessionPath: session.parentSessionPath,
		parentConvId: session.parentConvId,
		parentArchiveId: null,
		lineageRootId: archiveId,
		driverSessionId: session.driverSessionId,
		subagentMeta: session.subagentMeta,
		subagentRunsCount: subagentRefs.length,
		subagentBundleRelPath: bundleRel,
		fingerprint: session.fingerprint,
		createdAt: session.createdAt,
		updatedAt: session.updatedAt,
		archivedAt: now,
		expiresAt: null,
		reason: request.reason || "manual",
	};

	const chunks = buildChunks(session, subagentRefs);

	await appendManifest(ctx, {
		op: "archive",
		archiveId,
		engine: session.engine,
		adapter: session.adapter,
		role: session.role,
		sessionId: session.sessionId,
		title: session.title,
		firstMessage: session.firstMessage,
		summary: record.summary,
		tags: record.tags,
		pinned: record.pinned,
		messageCount: record.messageCount,
		branchCount: record.branchCount,
		cwd: session.cwd,
		originalPath: filePath,
		blobRelPath: effectiveRel,
		sha256: record.sha256,
		rawBytes: record.rawBytes,
		gzBytes: record.gzBytes,
		createdAt: record.createdAt,
		updatedAt: record.updatedAt,
		reason: record.reason,
		lineageRootId: archiveId,
		parentSessionPath: session.parentSessionPath,
		parentConvId: session.parentConvId,
		driverSessionId: session.driverSessionId,
		fingerprint: session.fingerprint,
		subagentBundleRelPath: bundleRel,
		subagentRefs,
	});

	let item;
	try {
		item = ctx.store.insertArchive(record, chunks, subagentRefs);
	} catch (err) {
		try {
			await rm(blobAbs, { force: true });
		} catch {}
		if (bundleRel) {
			try {
				await rm(join(ctx.paths.vaultDir, bundleRel), { recursive: true, force: true });
			} catch {}
		}
		throw err;
	}

	try {
		await unlink(filePath);
	} catch {}

	const archivedFamily = [];
	const archivedSubagents = [];
	const skippedRunning = [];

	if (includeSubagents && session.role !== "subagent" && hasSubagentEvidence(session, linkedRuns)) {
		let active = [];
		try {
			active = await scanAllActiveSummaries(ctx.paths, { cwd: session.cwd || undefined });
		} catch {}
		const subagents = findLinkedPersistedSubagents(active, session);
		for (const subagent of subagents) {
			if (normalizePathKey(subagent.originalPath) === normalizePathKey(filePath)) continue;
			const subResult = await archiveSession(ctx, {
				target: { pathOrId: subagent.originalPath, engine: subagent.engine },
				includeSubagents: false,
				includeFamily: false,
				reason: "cascade",
				forceMtime: request.forceMtime === true,
				tags: request.tags,
			});
			if (subResult.ok) archivedSubagents.push(subResult.item);
			else if (subResult.code === "running" || subResult.code === "recently-modified") {
				skippedRunning.push({ path: subagent.originalPath, reason: subResult.code });
			}
		}
	}

	if (request.includeFamily === true) {
		let active = [];
		try {
			active = await scanAllActiveSummaries(ctx.paths, { cwd: session.cwd || undefined });
		} catch {}
		const members = findFamilyMembers(active, session);
		for (const member of members) {
			const memberResult = await archiveSession(ctx, {
				target: { pathOrId: member.originalPath, engine: member.engine },
				includeSubagents: includeSubagents,
				includeFamily: false,
				reason: request.reason || "manual",
				forceMtime: request.forceMtime === true,
				tags: request.tags,
			});
			if (memberResult.ok) archivedFamily.push(memberResult.item);
			else if (memberResult.code === "running" || memberResult.code === "recently-modified") {
				skippedRunning.push({ path: member.originalPath, reason: memberResult.code });
			}
		}
	}

	return {
		ok: true,
		archiveId,
		item,
		rawBytes: record.rawBytes,
		gzBytes: record.gzBytes,
		compressedRatio: record.rawBytes > 0 ? Math.round((record.gzBytes / record.rawBytes) * 1000) / 1000 : 0,
		subagentRuns: subagentRefs,
		linkedRunsCount: linkedRuns.length,
		archivedFamily,
		archivedSubagents,
		skippedRunning,
	};
}

/**
 * 全量扫描 1000+ 会话约 9 秒，只为主对话做子代理级联。只有确实可能产生过子代理时才值得付这个代价：
 * 运行账本里有命中，或本次会话的转录里出现过生成子代理的工具调用。
 */
const SUBAGENT_TOOL_PATTERN = /^(subagent|delegate|conversation)/i;

function hasSubagentEvidence(session, linkedRuns) {
	if (Array.isArray(linkedRuns) && linkedRuns.length > 0) return true;
	if (session?.subagentMeta) return true;
	for (const turn of Array.isArray(session?.turns) ? session.turns : []) {
		for (const call of Array.isArray(turn?.toolCalls) ? turn.toolCalls : []) {
			if (SUBAGENT_TOOL_PATTERN.test(String(call?.name ?? ""))) return true;
		}
	}
	return false;
}

async function resolvePathConflict(target, conflictPolicy, item) {
	if (!(await pathExists(target))) return { ok: true, target, renamed: false };
	if (conflictPolicy === "error") return { ok: false, code: "exists", target };
	const ext = extname(target);
	const base = target.slice(0, target.length - ext.length);
	let candidate = `${base}-restored-${shortId(item.id)}${ext}`;
	let counter = 1;
	while (await pathExists(candidate)) {
		counter += 1;
		candidate = `${base}-restored-${shortId(item.id)}-${counter}${ext}`;
	}
	return { ok: true, target: candidate, renamed: true };
}

async function resolveRestoreTarget(item, conflictPolicy) {
	const original = String(item.originalPath ?? "");
	const target = isAbsolute(original) ? original : resolve(original);
	return resolvePathConflict(target, conflictPolicy, item);
}

/** Rewrite only the first JSON line's `cwd`; every other byte stays untouched. */
function rewritePiHeaderCwd(buffer, cwd) {
	const text = buffer.toString("utf8");
	const parts = text.split(/(\r?\n)/);
	for (let i = 0; i < parts.length; i += 2) {
		const line = parts[i];
		if (!line.trim()) continue;
		let header;
		try {
			header = JSON.parse(line);
		} catch {
			return null;
		}
		if (!header || typeof header !== "object" || header.type !== "session") return null;
		header.cwd = cwd;
		parts[i] = JSON.stringify(header);
		return Buffer.from(parts.join(""), "utf8");
	}
	return null;
}

async function writeRestoredFile(targetPath, buffer) {
	await ensureDir(dirname(targetPath));
	const tmpPath = `${targetPath}.restore-${randomBytes(4).toString("hex")}.tmp`;
	await writeFile(tmpPath, buffer);
	try {
		await rename(tmpPath, targetPath);
	} catch (err) {
		try {
			await unlink(tmpPath);
		} catch {}
		throw err;
	}
}

async function restoreBundledSubagents(ctx, item, options, migration) {
	const restoredSubagents = [];
	if (options.restoreSubagents !== true || !item.subagentBundleRelPath) return restoredSubagents;
	const bundleDir = join(ctx.paths.vaultDir, item.subagentBundleRelPath);
	const refs = ctx.store.getSubagentRunRefs(item.id);
	for (const ref of refs) {
		try {
			const snapshot = await readBundledSubagentRun(bundleDir, ref.bundleFile);
			if (!snapshot) continue;
			const runDir = join(ctx.paths.subagentRunsDir, ref.runId.replace(/[^A-Za-z0-9._-]/g, "_"));
			await ensureDir(runDir);
			const statusPath = join(runDir, "status.json");
			const statusTarget = (await pathExists(statusPath))
				? join(runDir, `status.restored-${shortId(item.id)}.json`)
				: statusPath;
			const status = snapshot.status && typeof snapshot.status === "object" ? { ...snapshot.status } : {};
			if (migration) {
				status.cwd = migration.restoredCwd;
				status.parentSessionFile = migration.restoredPath;
			}
			await writeFile(statusTarget, JSON.stringify(status, null, 2), "utf8");
			const eventsPath = join(runDir, "events.jsonl");
			const eventsTarget = (await pathExists(eventsPath))
				? join(runDir, `events.restored-${shortId(item.id)}.jsonl`)
				: eventsPath;
			const events = Array.isArray(snapshot.events) ? snapshot.events : [];
			const lines = [];
			for (const event of events) lines.push(JSON.stringify(event));
			await writeFile(eventsTarget, lines.length ? `${lines.join("\n")}\n` : "", "utf8");
			restoredSubagents.push({ runId: ref.runId, statusPath: statusTarget, eventsPath: eventsTarget });
		} catch {}
	}
	return restoredSubagents;
}

export async function inspectRestoreTarget(ctx, archiveId) {
	requireContext(ctx);
	const item = ctx.store.getArchiveById(archiveId);
	if (!item) return reject("not-found", `归档不存在：${archiveId}`);
	const originalCwd = String(item.cwd ?? "").trim();
	const isRemoteCwd = originalCwd.startsWith("ssh://");
	const cwdExists = !originalCwd || isRemoteCwd ? true : await isExistingDir(originalCwd);
	const originalFileExists = item.originalPath ? await pathExists(item.originalPath) : false;
	return {
		ok: true,
		archiveId: item.id,
		title: item.title,
		engine: item.engine,
		adapter: item.adapter,
		role: item.role,
		originalCwd,
		originalPath: item.originalPath,
		cwdExists,
		isRemoteCwd,
		originalFileExists,
		driverSessionId: item.driverSessionId ?? null,
		subagentRunsCount: Number(item.subagentRunsCount ?? 0),
	};
}

export async function restoreArchive(ctx, archiveId, opts) {
	requireContext(ctx);
	const options = opts && typeof opts === "object" ? opts : {};
	const item = ctx.store.getArchiveById(archiveId);
	if (!item) return reject("not-found", `归档不存在：${archiveId}`);
	let gz;
	try {
		gz = await readFile(join(ctx.paths.vaultDir, item.blobRelPath));
	} catch {
		return reject("blob-missing", `归档实体文件缺失：${item.blobRelPath}`);
	}
	const raw = gunzipSync(gz);
	const digest = sha256(raw);
	if (item.sha256 && digest !== item.sha256) return reject("sha-mismatch", "归档实体 SHA-256 校验失败，已拒绝恢复");

	const conflictPolicy = options.conflictPolicy === "error" ? "error" : "rename";
	const originalCwd = String(item.cwd ?? "").trim();
	const isRemoteCwd = originalCwd.startsWith("ssh://");
	const cwdExists = !originalCwd || isRemoteCwd ? true : await isExistingDir(originalCwd);
	const requestedTarget = typeof options.targetCwd === "string" ? options.targetCwd.trim() : "";

	let resolvedTargetCwd = "";
	let migrated = false;
	if (requestedTarget) {
		resolvedTargetCwd = resolve(requestedTarget);
		if (!(await isExistingDir(resolvedTargetCwd))) {
			return reject("target-cwd-missing", `目标项目目录不存在或不是文件夹：${resolvedTargetCwd}`, {
				targetCwd: resolvedTargetCwd,
			});
		}
		migrated =
			!originalCwd || normalizePathKey(resolvedTargetCwd) !== normalizePathKey(originalCwd) || !cwdExists;
	} else if (options.requireExistingCwd === true && !cwdExists) {
		return reject("cwd-missing", "原项目目录不存在或已改名，请选择迁移到新项目目录或明确允许按原路径写回", {
			originalCwd,
			originalPath: item.originalPath,
		});
	}

	let payload = raw;
	let clearedDriverSessionId = false;
	let resolved;
	if (migrated) {
		const fallbackName =
			item.adapter === "pi"
				? `${item.sessionId}.jsonl`
				: `${String(item.sessionId).replace(/[^a-zA-Z0-9_-]/g, "_")}.json`;
		const baseName = basename(item.originalPath || fallbackName);
		const targetDir =
			item.adapter === "pi"
				? encodePiSessionDir(ctx.paths.sessionsDir, resolvedTargetCwd)
				: encodeUniversalSessionDir(ctx.paths.universalDir, item.engine, resolvedTargetCwd);
		resolved = await resolvePathConflict(join(targetDir, baseName), conflictPolicy, item);
		if (!resolved.ok) return reject("exists", `目标路径已存在：${resolved.target}`, { targetPath: resolved.target });

		if (item.adapter === "pi") {
			const rewritten = rewritePiHeaderCwd(raw, resolvedTargetCwd);
			if (!rewritten) return reject("invalid-session", "会话头部格式异常，无法迁移改写");
			payload = rewritten;
		} else {
			let data;
			try {
				data = JSON.parse(raw.toString("utf8"));
			} catch {
				return reject("invalid-session", "会话头部格式异常，无法迁移改写");
			}
			if (!data || typeof data !== "object" || Array.isArray(data)) {
				return reject("invalid-session", "会话头部格式异常，无法迁移改写");
			}
			data.cwd = resolvedTargetCwd;
			if (resolved.renamed === true) data.id = basename(resolved.target).replace(/\.json$/i, "");
			if (
				options.clearDriverSessionId !== false &&
				data.driverSessionId !== undefined &&
				data.driverSessionId !== null
			) {
				delete data.driverSessionId;
				clearedDriverSessionId = true;
			}
			payload = Buffer.from(JSON.stringify(data, null, 2), "utf8");
		}
		await writeRestoredFile(resolved.target, payload);
	} else {
		resolved = await resolveRestoreTarget(item, conflictPolicy);
		if (!resolved.ok) return reject("exists", `目标路径已存在：${resolved.target}`, { targetPath: resolved.target });
		await writeRestoredFile(resolved.target, raw);
	}

	const restoredSubagents = await restoreBundledSubagents(
		ctx,
		item,
		options,
		migrated ? { restoredCwd: resolvedTargetCwd, restoredPath: resolved.target } : null,
	);
	const keepCopy = migrated ? options.keepCopy !== false : options.keepCopy === true;

	await appendManifest(ctx, {
		op: "restore",
		archiveId: item.id,
		blobRelPath: item.blobRelPath,
		originalPath: item.originalPath,
		restoredPath: resolved.target,
		renamed: resolved.renamed === true,
		sha256: digest,
		restoredSubagents: restoredSubagents.length,
		migrated,
		originalCwd,
		targetCwd: migrated ? resolvedTargetCwd : originalCwd || null,
		clearedDriverSessionId,
		keepCopy,
	});

	if (!keepCopy) {
		ctx.store.deleteArchive(item.id);
		try {
			await rm(join(ctx.paths.vaultDir, item.blobRelPath), { force: true });
		} catch {}
		if (item.subagentBundleRelPath) {
			try {
				await rm(join(ctx.paths.vaultDir, item.subagentBundleRelPath), { recursive: true, force: true });
			} catch {}
		}
	}

	return {
		ok: true,
		archiveId: item.id,
		originalPath: item.originalPath,
		restoredPath: resolved.target,
		renamed: resolved.renamed === true,
		sha256: digest,
		restoredSubagents,
		keptCopy: keepCopy,
		originalCwd,
		restoredCwd: migrated ? resolvedTargetCwd : originalCwd,
		migrated,
		clearedDriverSessionId,
		originalSha256: digest,
	};
}

export async function purgeArchive(ctx, archiveId) {
	requireContext(ctx);
	const item = ctx.store.getArchiveById(archiveId);
	if (!item) return reject("not-found", `归档不存在：${archiveId}`);
	try {
		await rm(join(ctx.paths.vaultDir, item.blobRelPath), { force: true });
	} catch {}
	if (item.subagentBundleRelPath) {
		try {
			await rm(join(ctx.paths.vaultDir, item.subagentBundleRelPath), { recursive: true, force: true });
		} catch {}
	}
	ctx.store.deleteArchive(item.id);
	await appendManifest(ctx, {
		op: "purge",
		archiveId: item.id,
		blobRelPath: item.blobRelPath,
		originalPath: item.originalPath,
	});
	return { ok: true, archiveId: item.id, purged: true };
}

async function listGzFiles(root, skipDirs = null) {
	const out = [];
	let entries = [];
	try {
		entries = await readdir(root, { withFileTypes: true });
	} catch {
		return out;
	}
	for (const entry of entries) {
		const full = join(root, entry.name);
		if (entry.isDirectory()) {
			if (skipDirs && skipDirs.has(entry.name)) continue;
			const nested = await listGzFiles(full, skipDirs);
			for (const file of nested) out.push(file);
		} else if (entry.isFile() && entry.name.toLowerCase().endsWith(".gz")) {
			out.push(full);
		}
	}
	return out;
}

function refsFromManifest(entry) {
	if (!entry || !Array.isArray(entry.subagentRefs)) return null;
	const refs = [];
	for (const ref of entry.subagentRefs) {
		if (!ref || typeof ref !== "object") continue;
		refs.push({
			runId: String(ref.runId ?? ""),
			title: String(ref.title ?? ""),
			template: ref.template ? String(ref.template) : null,
			type: String(ref.type ?? "general"),
			model: ref.model ? String(ref.model) : null,
			state: String(ref.state ?? "done"),
			promptPreview: String(ref.promptPreview ?? ""),
			outputPreview: String(ref.outputPreview ?? ""),
			createdAt: Number(ref.createdAt ?? 0),
			finishedAt: Number(ref.finishedAt ?? 0),
			bundleFile: String(ref.bundleFile ?? ""),
		});
	}
	return refs;
}

async function refsFromBundle(bundleDir) {
	const refs = [];
	let files = [];
	try {
		files = await readdir(bundleDir);
	} catch {
		return refs;
	}
	for (const file of files) {
		if (!file.toLowerCase().endsWith(".json.gz")) continue;
		try {
			const snapshot = await readBundledSubagentRun(bundleDir, file);
			if (!snapshot) continue;
			const status = snapshot.status && typeof snapshot.status === "object" ? snapshot.status : {};
			refs.push({
				runId: String(snapshot.runId ?? status.runId ?? file.replace(/\.json\.gz$/i, "")),
				title: String(status.title ?? ""),
				template: status.template ? String(status.template) : null,
				type: String(status.type ?? "general"),
				model: status.model ? String(status.model) : null,
				state: String(status.state ?? "done"),
				promptPreview: String(status.prompt ?? "").slice(0, 500),
				outputPreview: String(status.outputTail ?? status.error ?? "").slice(0, 500),
				createdAt: Number(status.createdAt ?? 0),
				finishedAt: Number(status.finishedAt ?? 0),
				bundleFile: file,
			});
		} catch {}
	}
	refs.sort((a, b) => a.createdAt - b.createdAt);
	return refs;
}

export async function rebuildIndexFromVault(ctx) {
	requireContext(ctx);
	const vaultDir = ctx.paths.vaultDir;
	await ensureDir(vaultDir);
	const manifest = await readManifest(ctx);
	const byBlob = new Map();
	const latestByArchive = new Map();
	for (const entry of manifest) {
		if (!entry || typeof entry !== "object") continue;
		if (entry.blobRelPath && (entry.op === "archive" || (entry.engine && entry.adapter))) {
			byBlob.set(String(entry.blobRelPath), entry);
		}
		if (entry.archiveId) latestByArchive.set(String(entry.archiveId), entry);
	}

	const files = [];
	const vaultFiles = await listGzFiles(join(vaultDir, "vault"), new Set(["subagent-bundles"]));
	for (const file of vaultFiles) files.push(file);
	const trashFiles = await listGzFiles(join(vaultDir, "trash"));
	for (const file of trashFiles) files.push(file);

	ctx.store.clearAll();
	let archives = 0;
	const errors = [];
	for (const file of files) {
		const rel = relative(vaultDir, file).replace(/\\/g, "/");
		const entry = byBlob.get(rel) || null;
		const latest = entry?.archiveId ? latestByArchive.get(String(entry.archiveId)) : null;
		if (latest && latest.op === "purge") continue;
		if (latest && latest.op === "restore" && latest.keepCopy !== true) continue;
		const bucket = rel.startsWith("trash/") ? "trash" : "vault";
		const adapter = rel.includes("/pi/") || rel.startsWith("vault/pi/") || bucket === "trash" ? entry?.adapter || (rel.endsWith(".jsonl.gz") ? "pi" : "universal") : "universal";
		let engine = entry?.engine;
		if (!engine) {
			if (adapter === "pi") engine = "pi";
			else {
				const parts = rel.split("/");
				engine = parts.length > 2 ? parts[2] : "universal";
			}
		}
		const originalPath = entry?.originalPath || rel;
		try {
			const raw = gunzipSync(await readFile(file));
			const digest = sha256(raw);
			const session = await parseArchivedBlob(file, adapter, engine, originalPath);
			let bundleRel = entry?.subagentBundleRelPath || null;
			if (!bundleRel && entry?.archiveId) {
				const guess = `vault/subagent-bundles/${entry.archiveId}`;
				if (await pathExists(join(vaultDir, guess))) bundleRel = guess;
			}
			let refs = refsFromManifest(entry);
			if (!refs && bundleRel) refs = await refsFromBundle(join(vaultDir, bundleRel));
			if (!refs) refs = [];
			const archiveId = String(entry?.archiveId || `arc_rebuild_${digest.slice(0, 12)}`);
			let mtimeMs = Date.now();
			try {
				mtimeMs = (await stat(file)).mtimeMs;
			} catch {}
			const record = {
				id: archiveId,
				bucket,
				engine: session.engine || engine,
				adapter: session.adapter || adapter,
				role: entry?.role || session.role,
				sessionId: session.sessionId,
				cwd: entry?.cwd || session.cwd,
				title: entry?.title || session.title,
				firstMessage: entry?.firstMessage || session.firstMessage,
				summary: entry?.summary || buildSummary(session),
				tags: Array.isArray(entry?.tags) ? entry.tags : [],
				pinned: entry?.pinned === true || session.pinned === true,
				isNativeCli: session.isNativeCli === true,
				originalPath,
				blobRelPath: rel,
				rawBytes: raw.length,
				gzBytes: (await stat(file)).size,
				sha256: entry?.sha256 || digest,
				messageCount: Number(entry?.messageCount ?? session.messageCount),
				branchCount: Number(entry?.branchCount ?? session.branchCount),
				parentSessionPath: entry?.parentSessionPath || session.parentSessionPath,
				parentConvId: entry?.parentConvId || session.parentConvId,
				parentArchiveId: null,
				lineageRootId: entry?.lineageRootId || archiveId,
				driverSessionId: entry?.driverSessionId || session.driverSessionId,
				subagentMeta: session.subagentMeta,
				subagentRunsCount: refs.length,
				subagentBundleRelPath: bundleRel,
				fingerprint: entry?.fingerprint || session.fingerprint,
				createdAt: session.createdAt,
				updatedAt: session.updatedAt,
				archivedAt: Number(entry?.ts ?? mtimeMs),
				expiresAt: entry?.expiresAt === undefined || entry?.expiresAt === null ? null : Number(entry.expiresAt),
				reason: entry?.reason || (bucket === "trash" ? "shadow_deleted" : "manual"),
			};
			ctx.store.insertArchive(record, buildChunks(session, refs), refs);
			archives += 1;
		} catch (err) {
			errors.push({ path: rel, error: err?.message ?? String(err) });
		}
	}
	const stats = ctx.store.getStats();
	if (typeof ctx.store.relinkFamilies === "function") {
		ctx.store.relinkFamilies();
	}
	return { ok: errors.length === 0, archives, trash: stats.trashCount, errors, stats };
}

export async function readArchiveDetail(ctx, archiveId, opts) {
	requireContext(ctx);
	const options = opts && typeof opts === "object" ? opts : {};
	const item = ctx.store.getArchiveById(archiveId);
	if (!item) return reject("not-found", `归档不存在：${archiveId}`);
	let raw;
	try {
		raw = gunzipSync(await readFile(join(ctx.paths.vaultDir, item.blobRelPath)));
	} catch {
		return reject("blob-missing", `归档实体文件缺失或损坏：${item.blobRelPath}`);
	}
	if (item.sha256 && sha256(raw) !== item.sha256) return reject("sha-mismatch", "归档实体校验失败");
	const session =
		item.adapter === "pi"
			? parsePiSessionBuffer(raw, item.originalPath)
			: parseUniversalSessionBuffer(raw, item.originalPath, item.engine);
	let turns = session.turns;
	if (options.branchId && options.branchId !== "all") {
		const branchId = String(options.branchId);
		turns = turns.filter((turn) => turn.branchId === branchId);
	}
	if (options.includeToolResults === false) turns = turns.filter((turn) => turn.role !== "tool");
	const offset = Math.max(Number(options.offset ?? 0) || 0, 0);
	const limit = Math.min(Math.max(Number(options.limit ?? 50) || 50, 1), 200);
	const paged = [];
	const end = Math.min(turns.length, offset + limit);
	for (let i = offset; i < end; i += 1) {
		const turn = turns[i];
		paged.push({
			...turn,
			text: turn.text && turn.text.length > 8000 ? `${turn.text.slice(0, 8000)}…` : turn.text,
			thinking: turn.thinking && turn.thinking.length > 2000 ? `${turn.thinking.slice(0, 2000)}…` : turn.thinking,
		});
	}
	const subagentRefs = ctx.store.getSubagentRunRefs(item.id);
	return {
		ok: true,
		item,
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
		turns: paged,
		totalTurns: turns.length,
		offset,
		limit,
		subagentRefs,
	};
}
