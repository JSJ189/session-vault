import { createHash, randomBytes } from "node:crypto";
import { appendFile, link, readFile, readdir, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { ensureDir, normalizePathKey } from "./paths.mjs";
import { parsePiSessionBuffer } from "./adapters/pi.mjs";
import { parseUniversalSessionBuffer } from "./adapters/universal.mjs";
import { purgeArchive } from "./vault.mjs";

const DAY_MS = 86_400_000;
const MANAGED_TTL_MS = 10 * 60 * 1000;
const STATE_VERSION = 1;

function sha256(buffer) {
	return createHash("sha256").update(buffer).digest("hex");
}

function newArchiveId() {
	return `arc_${Date.now().toString(36)}_${randomBytes(4).toString("hex")}`;
}

function shadowKeyFor(filePath) {
	return createHash("sha256").update(normalizePathKey(filePath)).digest("hex").slice(0, 32);
}

function retentionDaysOf(settings) {
	const n = Number(settings?.trashRetentionDays);
	return Number.isFinite(n) ? Math.min(Math.max(Math.trunc(n), 1), 365) : 30;
}

function shadowQuotaBytesOf(settings) {
	const n = Number(settings?.shadowMaxMb);
	const mb = Number.isFinite(n) ? Math.min(Math.max(n, 0), 1_000_000) : 500;
	return Math.trunc(mb * 1024 * 1024);
}

function protectionModeOf(settings) {
	return String(settings?.protectionMode ?? "manual") === "shadow" ? "shadow" : "manual";
}

function buildSummary(session) {
	let firstUser = "";
	let lastAssistant = "";
	for (const turn of Array.isArray(session?.turns) ? session.turns : []) {
		if (!firstUser && turn.role === "user" && String(turn.text ?? "").trim()) firstUser = turn.text.trim();
		if (turn.role === "assistant" && String(turn.text ?? "").trim()) lastAssistant = turn.text.trim();
	}
	const parts = [];
	if (firstUser) parts.push(firstUser.replace(/\s+/g, " ").slice(0, 220));
	if (lastAssistant && lastAssistant !== firstUser) parts.push(lastAssistant.replace(/\s+/g, " ").slice(0, 220));
	return parts.join(" — ").slice(0, 480);
}

function buildChunks(session) {
	const chunks = [];
	let index = 0;
	for (const turn of Array.isArray(session?.turns) ? session.turns : []) {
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
	return chunks;
}

function minimalSession(sourcePath, engine, adapter, raw, now) {
	const base = String(sourcePath).replace(/\\/g, "/").split("/").pop() || "session";
	const sessionId = base.replace(/\.(jsonl|json)$/i, "");
	return {
		engine,
		adapter,
		sessionId,
		originalPath: sourcePath,
		cwd: "",
		title: sessionId,
		firstMessage: "",
		role: "main",
		pinned: false,
		isNativeCli: false,
		parentSessionPath: null,
		parentConvId: null,
		driverSessionId: null,
		subagentMeta: null,
		createdAt: now,
		updatedAt: now,
		messageCount: 0,
		branchCount: 1,
		branches: [{ leafId: "main", isMain: true, messageCount: 0, lastTimestamp: 0, label: "主对话" }],
		turns: [],
		rawBytes: raw.length,
		sha256: sha256(raw),
		fingerprint: "",
	};
}

async function listFilesRecursive(root, extension, depth, out) {
	if (!root || depth > 8 || out.length >= 20000) return;
	let entries = [];
	try {
		entries = await readdir(root, { withFileTypes: true });
	} catch {
		return;
	}
	for (const entry of entries) {
		if (entry.name.startsWith(".")) continue;
		const full = join(root, entry.name);
		if (entry.isDirectory()) {
			if (["node_modules", "plugin-data", "session-archives", "shadow", "trash"].includes(entry.name)) continue;
			await listFilesRecursive(full, extension, depth + 1, out);
		} else if (entry.isFile() && entry.name.toLowerCase().endsWith(extension)) {
			out.push(full);
		}
	}
}

async function listActiveFiles(paths) {
	const files = [];
	await listFilesRecursive(paths?.sessionsDir, ".jsonl", 0, files);
	const universalRoot = paths?.universalDir;
	let engines = [];
	try {
		engines = await readdir(universalRoot, { withFileTypes: true });
	} catch {
		engines = [];
	}
	for (const engineEntry of engines) {
		if (!engineEntry.isDirectory() || engineEntry.name.startsWith(".")) continue;
		const engineDir = join(universalRoot, engineEntry.name);
		let cwdDirs = [];
		try {
			cwdDirs = await readdir(engineDir, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const cwdEntry of cwdDirs) {
			if (!cwdEntry.isDirectory()) continue;
			await listFilesRecursive(join(engineDir, cwdEntry.name), ".json", 0, files);
		}
	}
	return files;
}

function engineForPath(ctx, sourcePath) {
	const universalKey = normalizePathKey(ctx.paths?.universalDir ?? "");
	const key = normalizePathKey(sourcePath);
	if (universalKey && key.startsWith(`${universalKey}/`)) {
		const parts = key.slice(universalKey.length + 1).split("/");
		return parts[0] || "universal";
	}
	return "pi";
}

function adapterForPath(engine, sourcePath) {
	return engine === "pi" && /\.jsonl$/i.test(String(sourcePath)) ? "pi" : "universal";
}

async function pathExists(p) {
	try {
		await stat(p);
		return true;
	} catch {
		return false;
	}
}

/** Build a disk-backed shadow manager bound to one plugin context. */
export function createShadowManager(ctx) {
	const shadowDir = join(ctx.paths.vaultDir, "shadow");
	const trashDir = join(ctx.paths.vaultDir, "trash");
	const statePath = join(ctx.paths.stateDir, "shadow-state.json");
	const manifestPath = join(ctx.paths.vaultDir, "vault-manifest.jsonl");
	const managed = new Map();
	let state = null;
	let loaded = false;
	let closed = false;
	let lastSyncAt = null;
	let lastSweepAt = null;
	let capturedLastRun = 0;
	let lastStatus = null;

	function ensureStateShape(value) {
		const next = value && typeof value === "object" ? value : {};
		if (!next.entries || typeof next.entries !== "object") next.entries = {};
		if (!next.managed || typeof next.managed !== "object") next.managed = {};
		next.version = STATE_VERSION;
		return next;
	}

	async function ensureLoaded() {
		if (loaded) return state;
		loaded = true;
		try {
			state = ensureStateShape(JSON.parse(await readFile(statePath, "utf8")));
		} catch {
			state = ensureStateShape({});
		}
		for (const [key, ts] of Object.entries(state.managed)) {
			const when = Number(ts) || 0;
			if (Date.now() - when < MANAGED_TTL_MS && !managed.has(key)) managed.set(key, when);
		}
		return state;
	}

	async function persistState() {
		if (!state) return;
		state.managed = {};
		const now = Date.now();
		for (const [key, ts] of managed) {
			if (now - ts < MANAGED_TTL_MS) state.managed[key] = ts;
			else managed.delete(key);
		}
		try {
			await ensureDir(dirname(statePath));
			const tmp = `${statePath}.tmp-${randomBytes(4).toString("hex")}`;
			await writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, "utf8");
			await rename(tmp, statePath);
		} catch {
			/* state persistence must never break archiving */
		}
	}

	function isManaged(key) {
		const ts = managed.get(key);
		if (!ts) return false;
		if (Date.now() - ts > MANAGED_TTL_MS) {
			managed.delete(key);
			return false;
		}
		return true;
	}

	function markPluginManaged(filePath) {
		const text = String(filePath ?? "").trim();
		if (!text) return;
		managed.set(normalizePathKey(text), Date.now());
	}

	async function removeShadowEntry(key, entry) {
		if (entry?.shadowPath) {
			try {
				await unlink(entry.shadowPath);
			} catch {
				/* already gone */
			}
		}
		delete state.entries[key];
	}

	async function writeSnapshot(sourcePath, shadowPath) {
		const raw = await readFile(sourcePath);
		const gz = gzipSync(raw, { level: 9 });
		const tmp = `${shadowPath}.tmp-${randomBytes(4).toString("hex")}`;
		await writeFile(tmp, gz);
		try {
			await rename(tmp, shadowPath);
		} catch (err) {
			try {
				await unlink(tmp);
			} catch {}
			throw err;
		}
	}

	async function refreshEntry(sourcePath, key, previous) {
		const info = await stat(sourcePath);
		if (!info.isFile()) return null;
		await ensureDir(shadowDir);
		const linkPath = join(shadowDir, key);
		const snapshotPath = `${linkPath}.gz`;
		const ino = Number(info.ino ?? 0);
		const mtimeMs = Number(info.mtimeMs ?? 0);
		const size = Number(info.size ?? 0);
		const same =
			previous &&
			previous.ino === ino &&
			previous.mtimeMs === mtimeMs &&
			previous.size === size &&
			(previous.mode === "link"
				? previous.shadowPath === linkPath && (await pathExists(linkPath))
				: previous.shadowPath === snapshotPath && (await pathExists(snapshotPath)));
		if (same) {
			previous.updatedAt = Date.now();
			return previous;
		}

		try {
			try {
				await unlink(linkPath);
			} catch {}
			await link(sourcePath, linkPath);
			try {
				await unlink(snapshotPath);
			} catch {}
			return {
				sourcePath,
				shadowPath: linkPath,
				mode: "link",
				ino,
				mtimeMs,
				size,
				trackedAt: previous?.trackedAt ?? Date.now(),
				updatedAt: Date.now(),
			};
		} catch {
			// EXDEV / EPERM / filesystems without hard links: fall back to gzip snapshots.
			try {
				await writeSnapshot(sourcePath, snapshotPath);
				try {
					await unlink(linkPath);
				} catch {}
				return {
					sourcePath,
					shadowPath: snapshotPath,
					mode: "snapshot",
					ino,
					mtimeMs,
					size,
					trackedAt: previous?.trackedAt ?? Date.now(),
					updatedAt: Date.now(),
				};
			} catch (err) {
				if (previous) return previous;
				throw err;
			}
		}
	}

	async function readShadowBytes(entry) {
		const buffer = await readFile(entry.shadowPath);
		return entry.mode === "snapshot" ? gunzipSync(buffer) : buffer;
	}

	function parseForRecord(sourcePath, engine, adapter, raw) {
		try {
			if (adapter === "pi") return parsePiSessionBuffer(raw, sourcePath);
			return parseUniversalSessionBuffer(raw, sourcePath, engine);
		} catch {
			return minimalSession(sourcePath, engine, adapter, raw, Date.now());
		}
	}

	async function captureDeleted(key, entry) {
		const sourcePath = entry.sourcePath;
		const engine = engineForPath(ctx, sourcePath);
		const adapter = adapterForPath(engine, sourcePath);
		let raw;
		try {
			raw = await readShadowBytes(entry);
		} catch {
			return false;
		}
		const session = parseForRecord(sourcePath, engine, adapter, raw);
		const now = Date.now();
		const id = newArchiveId();
		const blobRelPath = `trash/${id}.gz`;
		const blobAbs = join(ctx.paths.vaultDir, "trash", `${id}.gz`);
		const gz = gzipSync(raw, { level: 9 });
		try {
			await ensureDir(trashDir);
			const tmp = `${blobAbs}.tmp-${randomBytes(4).toString("hex")}`;
			await writeFile(tmp, gz);
			try {
				await rename(tmp, blobAbs);
			} catch (err) {
				try {
					await unlink(tmp);
				} catch {}
				throw err;
			}
		} catch {
			return false;
		}

		const retentionDays = retentionDaysOf(ctx.settings);
		const record = {
			id,
			bucket: "trash",
			engine: session.engine || engine,
			adapter: session.adapter || adapter,
			role: session.role || "main",
			sessionId: session.sessionId,
			cwd: session.cwd || "",
			title: session.title || session.sessionId,
			firstMessage: session.firstMessage || "",
			summary: buildSummary(session),
			tags: [],
			pinned: session.pinned === true,
			isNativeCli: session.isNativeCli === true,
			originalPath: sourcePath,
			blobRelPath,
			rawBytes: raw.length,
			gzBytes: gz.length,
			sha256: sha256(raw),
			messageCount: Number(session.messageCount ?? 0),
			branchCount: Number(session.branchCount ?? 1),
			parentSessionPath: session.parentSessionPath ?? null,
			parentConvId: session.parentConvId ?? null,
			parentArchiveId: null,
			lineageRootId: id,
			driverSessionId: session.driverSessionId ?? null,
			subagentMeta: session.subagentMeta ?? null,
			subagentRunsCount: 0,
			subagentBundleRelPath: null,
			fingerprint: session.fingerprint ?? "",
			createdAt: Number(session.createdAt ?? now),
			updatedAt: Number(session.updatedAt ?? now),
			archivedAt: now,
			expiresAt: now + retentionDays * DAY_MS,
			reason: "shadow_deleted",
		};

		try {
			ctx.store.insertArchive(record, buildChunks(session), []);
		} catch {
			try {
				await rm(blobAbs, { force: true });
			} catch {}
			return false;
		}

		try {
			await ensureDir(ctx.paths.vaultDir);
			await appendFile(
				manifestPath,
				`${JSON.stringify({
					ts: now,
					op: "shadow_trash",
					archiveId: id,
					originalPath: sourcePath,
					blobRelPath,
					engine: record.engine,
					adapter: record.adapter,
					role: record.role,
					title: record.title,
					sha256: record.sha256,
					rawBytes: record.rawBytes,
					gzBytes: record.gzBytes,
					expiresAt: record.expiresAt,
					reason: "shadow_deleted",
				})}\n`,
				"utf8",
			);
		} catch {}

		await removeShadowEntry(key, entry);
		return true;
	}

	async function sync() {
		await ensureLoaded();
		const mode = protectionModeOf(ctx.settings);
		const startedAt = Date.now();
		capturedLastRun = 0;
		if (mode !== "shadow") {
			lastStatus = {
				ok: true,
				enabled: false,
				mode,
				tracked: Object.keys(state.entries).length,
				linked: 0,
				snapshots: 0,
				captured: 0,
				skipped: true,
				reason: "protection-mode-manual",
				at: startedAt,
			};
			return lastStatus;
		}
		if (!ctx.store) {
			lastStatus = { ok: false, enabled: true, mode, code: "no-store", error: "归档索引不可用", at: startedAt };
			return lastStatus;
		}

		await ensureDir(shadowDir);
		await ensureDir(trashDir);
		const files = await listActiveFiles(ctx.paths);
		const seen = new Set();
		let linked = 0;
		let snapshots = 0;
		let tracked = 0;

		for (const filePath of files) {
			if (closed) break;
			const key = shadowKeyFor(filePath);
			seen.add(key);
			try {
				const entry = await refreshEntry(filePath, key, state.entries[key] ?? null);
				if (!entry) continue;
				state.entries[key] = entry;
				tracked += 1;
				if (entry.mode === "link") linked += 1;
				else snapshots += 1;
			} catch {
				/* unreadable file: keep any prior shadow entry for the next pass */
			}
		}

		for (const [key, entry] of Object.entries(state.entries)) {
			if (seen.has(key)) continue;
			if (await pathExists(entry.sourcePath)) continue;
			if (isManaged(normalizePathKey(entry.sourcePath))) {
				await removeShadowEntry(key, entry);
				continue;
			}
			let alreadyArchived = null;
			try {
				alreadyArchived = ctx.store.getArchiveByOriginalPath(entry.sourcePath);
			} catch {}
			if (alreadyArchived) {
				await removeShadowEntry(key, entry);
				continue;
			}
			if (await captureDeleted(key, entry)) capturedLastRun += 1;
		}

		lastSyncAt = Date.now();
		await persistState();
		lastStatus = {
			ok: true,
			enabled: true,
			mode,
			tracked,
			linked,
			snapshots,
			captured: capturedLastRun,
			scanned: files.length,
			startedAt,
			finishedAt: Date.now(),
			lastSyncAt,
			shadowDir,
			statePath,
		};
		return lastStatus;
	}

	async function allTrashItems() {
		const items = [];
		let offset = 0;
		for (let guard = 0; guard < 100; guard += 1) {
			const page = ctx.store.listArchives({ bucket: "trash", limit: 500, offset });
			items.push(...page.items);
			offset += page.items.length;
			if (offset >= page.total || page.items.length === 0) break;
		}
		return items;
	}

	async function sweepTrash() {
		await ensureLoaded();
		if (!ctx.store) {
			return { ok: false, code: "no-store", error: "归档索引不可用", removed: 0, removedBytes: 0 };
		}
		const now = Date.now();
		const quotaBytes = shadowQuotaBytesOf(ctx.settings);
		const retentionDays = retentionDaysOf(ctx.settings);
		let items = await allTrashItems();
		let removed = 0;
		let removedBytes = 0;

		for (const item of items) {
			if (item.expiresAt !== null && item.expiresAt !== undefined && Number(item.expiresAt) <= now) {
				const result = await purgeArchive(ctx, item.id);
				if (result.ok) {
					removed += 1;
					removedBytes += Number(item.gzBytes ?? 0);
				}
			}
		}

		items = await allTrashItems();
		let totalBytes = 0;
		for (const item of items) totalBytes += Number(item.gzBytes ?? 0);
		if (totalBytes > quotaBytes) {
			const oldestFirst = items.slice().sort((a, b) => Number(a.archivedAt) - Number(b.archivedAt));
			for (const item of oldestFirst) {
				if (totalBytes <= quotaBytes) break;
				const result = await purgeArchive(ctx, item.id);
				if (result.ok) {
					removed += 1;
					const bytes = Number(item.gzBytes ?? 0);
					removedBytes += bytes;
					totalBytes -= bytes;
				}
			}
			items = await allTrashItems();
			totalBytes = 0;
			for (const item of items) totalBytes += Number(item.gzBytes ?? 0);
		}

		lastSweepAt = Date.now();
		await persistState();
		return {
			ok: true,
			removed,
			removedBytes,
			remaining: items.length,
			remainingBytes: totalBytes,
			quotaBytes,
			retentionDays,
			lastSweepAt,
		};
	}

	async function status() {
		await ensureLoaded();
		const mode = protectionModeOf(ctx.settings);
		let stats = null;
		try {
			stats = ctx.store?.getStats?.() ?? null;
		} catch {}
		const entries = Object.values(state.entries);
		let linked = 0;
		let snapshots = 0;
		for (const entry of entries) {
			if (entry.mode === "link") linked += 1;
			else if (entry.mode === "snapshot") snapshots += 1;
		}
		return {
			ok: true,
			enabled: mode === "shadow",
			mode,
			protectionMode: mode,
			tracked: entries.length,
			linked,
			snapshots,
			managed: managed.size,
			shadowDir,
			statePath,
			trashCount: Number(stats?.trashCount ?? 0),
			trashBytes: Number(stats?.trashGzBytes ?? 0),
			quotaBytes: shadowQuotaBytesOf(ctx.settings),
			retentionDays: retentionDaysOf(ctx.settings),
			lastSyncAt,
			lastSweepAt,
			capturedLastRun,
			lastStatus,
		};
	}

	async function forget(filePath) {
		await ensureLoaded();
		const text = String(filePath ?? "").trim();
		if (!text) return;
		const key = shadowKeyFor(text);
		const entry = state.entries[key];
		if (entry) await removeShadowEntry(key, entry);
	}

	async function stop() {
		if (closed) return;
		closed = true;
		await ensureLoaded();
		await persistState();
	}

	return {
		sync,
		sweepTrash,
		markPluginManaged,
		forget,
		status,
		stop,
		get shadowDir() {
			return shadowDir;
		},
		get statePath() {
			return statePath;
		},
	};
}
