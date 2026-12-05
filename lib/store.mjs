import { DatabaseSync } from "node:sqlite";
import { dirname } from "node:path";
import { mkdirSync } from "node:fs";
import { normalizePathKey } from "./paths.mjs";
import { applySchema, SCHEMA_VERSION } from "./schema.mjs";

function jsonArray(value, fallback = []) {
	if (Array.isArray(value)) return value;
	if (typeof value !== "string" || !value.trim()) return fallback;
	try {
		const parsed = JSON.parse(value);
		return Array.isArray(parsed) ? parsed : fallback;
	} catch {
		return fallback;
	}
}

function jsonObject(value) {
	if (value && typeof value === "object" && !Array.isArray(value)) return value;
	if (typeof value !== "string" || !value.trim()) return null;
	try {
		const parsed = JSON.parse(value);
		return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
	} catch {
		return null;
	}
}

function toItem(row) {
	if (!row) return null;
	return {
		id: row.id,
		bucket: row.bucket,
		engine: row.engine,
		adapter: row.adapter,
		role: row.role,
		sessionId: row.session_id,
		cwd: row.cwd,
		title: row.title,
		firstMessage: row.first_message,
		summary: row.summary,
		tags: jsonArray(row.tags_json),
		pinned: !!row.pinned,
		isNativeCli: !!row.is_native_cli,
		originalPath: row.original_path,
		blobRelPath: row.blob_rel_path,
		rawBytes: row.raw_bytes,
		gzBytes: row.gz_bytes,
		sha256: row.sha256,
		messageCount: row.message_count,
		branchCount: row.branch_count,
		parentSessionPath: row.parent_session_path ?? null,
		parentConvId: row.parent_conv_id ?? null,
		parentArchiveId: row.parent_archive_id ?? null,
		lineageRootId: row.lineage_root_id,
		driverSessionId: row.driver_session_id ?? null,
		subagentMeta: jsonObject(row.subagent_meta_json),
		subagentRunsCount: row.subagent_runs_count,
		subagentBundleRelPath: row.subagent_bundle_rel_path ?? null,
		fingerprint: row.fingerprint,
		createdAt: row.created_at,
		updatedAt: row.updated_at,
		archivedAt: row.archived_at,
		expiresAt: row.expires_at ?? null,
		reason: row.reason,
	};
}

function toRunRef(row) {
	if (!row) return null;
	return {
		id: row.id,
		archiveId: row.archive_id,
		runId: row.run_id,
		title: row.title,
		template: row.template ?? null,
		type: row.type,
		model: row.model ?? null,
		state: row.state,
		promptPreview: row.prompt_preview,
		outputPreview: row.output_preview,
		createdAt: row.created_at,
		finishedAt: row.finished_at,
		bundleFile: row.bundle_file,
	};
}

function toRule(row) {
	if (!row) return null;
	return {
		id: row.id,
		name: row.name,
		enabled: !!row.enabled,
		scopeCwd: row.scope_cwd,
		engines: jsonArray(row.engines_json, ["*"]),
		targetRole: row.target_role,
		olderThanDays: row.older_than_days,
		maxMessages: row.max_messages ?? null,
		keepLatestPerProject: row.keep_latest_per_project ?? 0,
		skipPinned: !!row.skip_pinned,
		includeSubagents: !!row.include_subagents,
		lastRunAt: row.last_run_at ?? null,
		lastArchivedCount: row.last_archived_count,
	};
}

function boolInt(value, fallback = 0) {
	if (value === undefined || value === null) return fallback;
	return value ? 1 : 0;
}

function escapeLike(text) {
	return String(text).replace(/[\\%_]/g, (m) => `\\${m}`);
}

function cwdClause(column, value, params) {
	params.push(value, normalizePathKey(value));
	return `(${column} = ? OR lower(replace(${column}, '\\', '/')) = ?)`;
}

export function openArchiveStore(dbPath) {
	if (typeof dbPath !== "string" || !dbPath.trim()) throw new Error("[session-vault] openArchiveStore 需要 dbPath");
	mkdirSync(dirname(dbPath), { recursive: true });
	const db = new DatabaseSync(dbPath);
	applySchema(db);

	const stmt = (sql) => db.prepare(sql);
	const insertArchiveStmt = stmt(`
		INSERT INTO archives (
			id, bucket, engine, adapter, role, session_id, cwd, title, first_message, summary, tags_json,
			pinned, is_native_cli, original_path, blob_rel_path, raw_bytes, gz_bytes, sha256, message_count,
			branch_count, parent_session_path, parent_conv_id, parent_archive_id, lineage_root_id,
			driver_session_id, subagent_meta_json, subagent_runs_count, subagent_bundle_rel_path,
			fingerprint, created_at, updated_at, archived_at, expires_at, reason
		) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
	`);
	const insertChunkStmt = stmt(`
		INSERT INTO archive_chunks (archive_id, branch_id, is_main_branch, turn_index, role, title, content)
		VALUES (?,?,?,?,?,?,?)
	`);
	const insertRunRefStmt = stmt(`
		INSERT INTO subagent_run_refs (
			archive_id, run_id, title, template, type, model, state, prompt_preview, output_preview,
			created_at, finished_at, bundle_file
		) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
	`);

	function transaction(fn) {
		db.exec("BEGIN IMMEDIATE");
		try {
			const result = fn();
			db.exec("COMMIT");
			return result;
		} catch (err) {
			try {
				db.exec("ROLLBACK");
			} catch {}
			throw err;
		}
	}

	function getArchiveById(id) {
		return toItem(stmt("SELECT * FROM archives WHERE id = ?").get(String(id ?? "")));
	}

	function findByOriginalPath(path) {
		if (!path) return null;
		const exact = toItem(stmt("SELECT * FROM archives WHERE original_path = ? ORDER BY archived_at DESC LIMIT 1").get(String(path)));
		if (exact) return exact;
		const key = normalizePathKey(path);
		const rows = stmt("SELECT * FROM archives WHERE lower(replace(original_path, '\\', '/')) = ? ORDER BY archived_at DESC").all(key);
		for (const row of rows) {
			if (normalizePathKey(row.original_path) === key) return toItem(row);
		}
		return null;
	}

	function getArchiveBySessionId(sessionId, engine) {
		if (!sessionId) return null;
		const rows = engine
			? stmt("SELECT * FROM archives WHERE session_id = ? AND engine = ? ORDER BY archived_at DESC").all(String(sessionId), String(engine))
			: stmt("SELECT * FROM archives WHERE session_id = ? ORDER BY archived_at DESC").all(String(sessionId));
		return toItem(rows[0]);
	}

	function resolveParent(record) {
		if (record.parentArchiveId) return getArchiveById(record.parentArchiveId);
		if (record.parentSessionPath) {
			const found = findByOriginalPath(record.parentSessionPath);
			if (found) return found;
		}
		if (record.parentConvId) {
			const found = getArchiveBySessionId(record.parentConvId);
			if (found) return found;
		}
		return null;
	}

	function insertArchive(record, chunks, subagentRefs) {
		if (!record || typeof record !== "object") throw new Error("insertArchive 需要 record");
		const id = String(record.id ?? "");
		if (!id) throw new Error("insertArchive 需要 record.id");
		const parent = resolveParent(record);
		const lineageRootId = parent
			? parent.lineageRootId
			: String(record.lineageRootId || id);
		const parentArchiveId = parent ? parent.id : record.parentArchiveId || null;
		const chunkList = Array.isArray(chunks) ? chunks : [];
		const refList = Array.isArray(subagentRefs) ? subagentRefs : [];

		return transaction(() => {
			insertArchiveStmt.run(
				id,
				String(record.bucket ?? "vault"),
				String(record.engine ?? ""),
				String(record.adapter ?? ""),
				String(record.role ?? "main"),
				String(record.sessionId ?? ""),
				String(record.cwd ?? ""),
				String(record.title ?? ""),
				String(record.firstMessage ?? ""),
				String(record.summary ?? ""),
				JSON.stringify(Array.isArray(record.tags) ? record.tags : []),
				boolInt(record.pinned),
				boolInt(record.isNativeCli),
				String(record.originalPath ?? ""),
				String(record.blobRelPath ?? ""),
				Number(record.rawBytes ?? 0),
				Number(record.gzBytes ?? 0),
				String(record.sha256 ?? ""),
				Number(record.messageCount ?? 0),
				Number(record.branchCount ?? 1),
				record.parentSessionPath ? String(record.parentSessionPath) : null,
				record.parentConvId ? String(record.parentConvId) : null,
				parentArchiveId,
				lineageRootId,
				record.driverSessionId ? String(record.driverSessionId) : null,
				record.subagentMeta ? JSON.stringify(record.subagentMeta) : null,
				Number(record.subagentRunsCount ?? 0),
				record.subagentBundleRelPath ? String(record.subagentBundleRelPath) : null,
				String(record.fingerprint ?? ""),
				Number(record.createdAt ?? Date.now()),
				Number(record.updatedAt ?? Date.now()),
				Number(record.archivedAt ?? Date.now()),
				record.expiresAt === undefined || record.expiresAt === null ? null : Number(record.expiresAt),
				String(record.reason ?? "manual"),
			);

			let index = 0;
			for (const chunk of chunkList) {
				insertChunkStmt.run(
					id,
					String(chunk.branchId ?? "main"),
					boolInt(chunk.isMainBranch, 1),
					Number(chunk.turnIndex ?? index),
					String(chunk.role ?? "custom"),
					String(chunk.title ?? ""),
					String(chunk.content ?? ""),
				);
				index += 1;
			}

			for (const ref of refList) {
				insertRunRefStmt.run(
					id,
					String(ref.runId ?? ""),
					String(ref.title ?? ""),
					ref.template ? String(ref.template) : null,
					String(ref.type ?? "general"),
					ref.model ? String(ref.model) : null,
					String(ref.state ?? "done"),
					String(ref.promptPreview ?? ""),
					String(ref.outputPreview ?? ""),
					Number(ref.createdAt ?? 0),
					Number(ref.finishedAt ?? 0),
					String(ref.bundleFile ?? ""),
				);
			}

			if (parentArchiveId) {
				const queue = [parentArchiveId];
				const seen = new Set(queue);
				while (queue.length > 0) {
					const currentId = queue.shift();
					const children = stmt("SELECT id FROM archives WHERE parent_archive_id = ?").all(currentId);
					for (const child of children) {
						stmt("UPDATE archives SET lineage_root_id = ? WHERE id = ?").run(lineageRootId, child.id);
						if (!seen.has(child.id)) {
							seen.add(child.id);
							queue.push(child.id);
						}
					}
				}
			}

			return getArchiveById(id);
		});
	}

	function listArchives(filter) {
		const options = filter && typeof filter === "object" ? filter : {};
		const where = [];
		const params = [];
		if (options.bucket && options.bucket !== "all") {
			where.push("bucket = ?");
			params.push(String(options.bucket));
		}
		if (options.engine && options.engine !== "all") {
			where.push("engine = ?");
			params.push(String(options.engine));
		}
		if (options.role && options.role !== "all") {
			where.push("role = ?");
			params.push(String(options.role));
		}
		if (options.cwd) where.push(cwdClause("cwd", String(options.cwd), params));
		if (options.lineage) {
			where.push("lineage_root_id = ?");
			params.push(String(options.lineage));
		}
		if (options.parentArchiveId) {
			where.push("parent_archive_id = ?");
			params.push(String(options.parentArchiveId));
		}
		const q = typeof options.q === "string" ? options.q.trim() : "";
		if (q) {
			const pattern = `%${escapeLike(q)}%`;
			where.push(
				"(title LIKE ? ESCAPE '\\' OR first_message LIKE ? ESCAPE '\\' OR summary LIKE ? ESCAPE '\\' OR id IN (SELECT archive_id FROM archive_chunks WHERE content LIKE ? ESCAPE '\\' OR title LIKE ? ESCAPE '\\'))",
			);
			params.push(pattern, pattern, pattern, pattern, pattern);
		}
		const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
		const limit = Math.min(Math.max(Number(options.limit ?? 100) || 100, 1), 500);
		const offset = Math.max(Number(options.offset ?? 0) || 0, 0);
		const rows = stmt(`SELECT * FROM archives ${whereSql} ORDER BY archived_at DESC, id DESC LIMIT ? OFFSET ?`).all(
			...params,
			limit,
			offset,
		);
		const items = [];
		for (const row of rows) items.push(toItem(row));
		const totalRow = stmt(`SELECT COUNT(*) AS n FROM archives ${whereSql}`).get(...params);
		return { items, total: Number(totalRow?.n ?? 0), limit, offset };
	}

	function searchArchives(opts) {
		const options = opts && typeof opts === "object" ? opts : {};
		const q = typeof options.q === "string" ? options.q.trim() : "";
		const limit = Math.min(Math.max(Number(options.limit ?? 20) || 20, 1), 100);
		const offset = Math.max(Number(options.offset ?? 0) || 0, 0);
		if (!q) {
			const listOptions = { ...options, q: "", limit, offset };
			if (!options.bucket) listOptions.bucket = options.includeTrash === true ? "all" : "vault";
			const listed = listArchives(listOptions);
			return { total: listed.total, items: listed.items, mode: "recent", query: q };
		}

		const where = [];
		const params = [];
		if (options.bucket && options.bucket !== "all") {
			where.push("a.bucket = ?");
			params.push(String(options.bucket));
		} else if (options.includeTrash !== true) {
			where.push("a.bucket = 'vault'");
		}
		if (options.engine && options.engine !== "all") {
			where.push("a.engine = ?");
			params.push(String(options.engine));
		}
		if (options.role && options.role !== "all") {
			where.push("a.role = ?");
			params.push(String(options.role));
		}
		if (options.includeSubagents === "none") where.push("a.role <> 'subagent'");
		if (options.cwd) where.push(cwdClause("a.cwd", String(options.cwd), params));
		if (options.lineage) {
			where.push("a.lineage_root_id = ?");
			params.push(String(options.lineage));
		}
		if (Number.isFinite(Number(options.fromTs))) {
			where.push("a.archived_at >= ?");
			params.push(Number(options.fromTs));
		}
		if (Number.isFinite(Number(options.toTs))) {
			where.push("a.archived_at <= ?");
			params.push(Number(options.toTs));
		}
		const whereSql = where.length ? ` AND ${where.join(" AND ")}` : "";
		const fetchLimit = Math.min(Math.max(limit * 12, 60), 1200);

		let rows = [];
		let mode = q.length >= 3 ? "fts" : "like";
		if (q.length >= 3) {
			const phrase = `"${q.replace(/"/g, '""')}"`;
			try {
				rows = stmt(`
					SELECT c.chunk_id, c.archive_id, c.branch_id, c.is_main_branch, c.role AS chunk_role,
						c.content, a.*, bm25(archive_fts, 6.0, 1.0) AS rank,
						snippet(archive_fts, 1, '«', '»', '…', 16) AS snippet
					FROM archive_fts
					JOIN archive_chunks c ON c.chunk_id = archive_fts.rowid
					JOIN archives a ON a.id = c.archive_id
					WHERE archive_fts MATCH ?${whereSql}
					ORDER BY rank
					LIMIT ?
				`).all(...[phrase], ...params, fetchLimit);
			} catch {
				rows = [];
				mode = "fts-fallback";
			}
		}
		if (mode !== "fts") {
			const pattern = `%${escapeLike(q)}%`;
			rows = stmt(`
				SELECT c.chunk_id, c.archive_id, c.branch_id, c.is_main_branch, c.role AS chunk_role,
					c.content, a.*, NULL AS rank, substr(c.content, 1, 240) AS snippet
				FROM archive_chunks c
				JOIN archives a ON a.id = c.archive_id
				WHERE (c.content LIKE ? ESCAPE '\\' OR c.title LIKE ? ESCAPE '\\')${whereSql}
				ORDER BY a.archived_at DESC
				LIMIT ?
			`).all(pattern, pattern, ...params, fetchLimit);
			mode = "like";
		}

		const grouped = new Map();
		for (const row of rows) {
			let group = grouped.get(row.archive_id);
			if (!group) {
				group = { item: toItem(row), best: null, bestScore: -Infinity, hits: 0, inSideBranch: false };
				grouped.set(row.archive_id, group);
			}
			group.hits += 1;
			const side = !row.is_main_branch || row.branch_id !== "main";
			if (side) group.inSideBranch = true;
			let score = row.rank === null || row.rank === undefined ? 1 : -Number(row.rank);
			if (row.is_main_branch) score += 0.6;
			if (row.chunk_role === "user" || row.chunk_role === "assistant") score += 0.25;
			if (row.chunk_role === "subagent_run") score -= 0.35;
			if (row.role === "main") score += 0.5;
			else if (row.role === "fork") score += 0.15;
			if (q.length < 3 && score < 1) score = 1;
			if (score > group.bestScore) {
				group.bestScore = score;
				group.best = row.snippet || String(row.content ?? "").slice(0, 240);
			}
		}

		const items = [];
		for (const group of grouped.values()) {
			items.push({
				...group.item,
				snippet: group.best ?? "",
				inSideBranch: group.inSideBranch,
				matchCount: group.hits,
				score: group.bestScore,
			});
		}
		items.sort((a, b) => b.score - a.score || b.archivedAt - a.archivedAt);
		const total = items.length;
		return { total, items: items.slice(offset, offset + limit), mode };
	}

	function updateArchiveMeta(id, patch) {
		const current = getArchiveById(id);
		if (!current) return null;
		const next = patch && typeof patch === "object" ? patch : {};
		const sets = [];
		const params = [];
		if (next.title !== undefined) {
			sets.push("title = ?");
			params.push(String(next.title));
		}
		if (next.summary !== undefined) {
			sets.push("summary = ?");
			params.push(String(next.summary));
		}
		if (next.tags !== undefined) {
			sets.push("tags_json = ?");
			params.push(JSON.stringify(Array.isArray(next.tags) ? next.tags : []));
		}
		if (next.pinned !== undefined) {
			sets.push("pinned = ?");
			params.push(boolInt(next.pinned));
		}
		if (next.bucket !== undefined) {
			sets.push("bucket = ?");
			params.push(String(next.bucket));
		}
		if (next.expiresAt !== undefined) {
			sets.push("expires_at = ?");
			params.push(next.expiresAt === null ? null : Number(next.expiresAt));
		}
		if (sets.length === 0) return current;
		params.push(String(id));
		stmt(`UPDATE archives SET ${sets.join(", ")} WHERE id = ?`).run(...params);
		return getArchiveById(id);
	}

	function deleteArchive(id) {
		const before = getArchiveById(id);
		if (!before) return false;
		transaction(() => {
			stmt("DELETE FROM archives WHERE id = ?").run(String(id));
		});
		return true;
	}

	function getStats() {
		const byBucket = { vault: { count: 0, rawBytes: 0, gzBytes: 0 }, trash: { count: 0, rawBytes: 0, gzBytes: 0 } };
		const bucketRows = stmt("SELECT bucket, COUNT(*) AS n, COALESCE(SUM(raw_bytes),0) AS rb, COALESCE(SUM(gz_bytes),0) AS gz FROM archives GROUP BY bucket").all();
		for (const row of bucketRows) {
			const key = row.bucket === "trash" ? "trash" : "vault";
			byBucket[key].count += Number(row.n ?? 0);
			byBucket[key].rawBytes += Number(row.rb ?? 0);
			byBucket[key].gzBytes += Number(row.gz ?? 0);
		}
		const byEngine = [];
		for (const row of stmt("SELECT engine, COUNT(*) AS n FROM archives WHERE bucket = 'vault' GROUP BY engine ORDER BY n DESC").all()) {
			byEngine.push({ engine: row.engine, count: Number(row.n) });
		}
		const byRole = [];
		for (const row of stmt("SELECT role, COUNT(*) AS n FROM archives WHERE bucket = 'vault' GROUP BY role ORDER BY n DESC").all()) {
			byRole.push({ role: row.role, count: Number(row.n) });
		}
		const byCwd = [];
		for (const row of stmt("SELECT cwd, COUNT(*) AS n FROM archives WHERE bucket = 'vault' GROUP BY cwd ORDER BY n DESC LIMIT 100").all()) {
			byCwd.push({ cwd: row.cwd, count: Number(row.n) });
		}
		const totalRaw = byBucket.vault.rawBytes + byBucket.trash.rawBytes;
		const totalGz = byBucket.vault.gzBytes + byBucket.trash.gzBytes;
		return {
			schemaVersion: SCHEMA_VERSION,
			vaultCount: byBucket.vault.count,
			trashCount: byBucket.trash.count,
			totalCount: byBucket.vault.count + byBucket.trash.count,
			vaultRawBytes: byBucket.vault.rawBytes,
			vaultGzBytes: byBucket.vault.gzBytes,
			trashRawBytes: byBucket.trash.rawBytes,
			trashGzBytes: byBucket.trash.gzBytes,
			totalRawBytes: totalRaw,
			totalGzBytes: totalGz,
			savedBytes: Math.max(totalRaw - totalGz, 0),
			savedPercent: totalRaw > 0 ? Math.round(((totalRaw - totalGz) / totalRaw) * 1000) / 10 : 0,
			byEngine,
			byRole,
			byCwd,
		};
	}

	function listRules() {
		return stmt("SELECT * FROM rules ORDER BY name").all().map(toRule);
	}

	function upsertRule(rule) {
		if (!rule || typeof rule !== "object" || !rule.id) throw new Error("upsertRule 需要 rule.id");
		const current = stmt("SELECT * FROM rules WHERE id = ?").get(String(rule.id));
		const pick = (camel, snake, fallback) => {
			if (rule[camel] !== undefined) return rule[camel];
			if (rule[snake] !== undefined) return rule[snake];
			return current ? current[snake] : fallback;
		};
		const row = {
			id: String(rule.id),
			name: String(pick("name", "name", "")),
			enabled: boolInt(pick("enabled", "enabled", 0)),
			scope_cwd: String(pick("scopeCwd", "scope_cwd", "*")),
			engines_json: JSON.stringify(jsonArray(pick("engines", "engines_json", ["*"]), ["*"])),
			target_role: String(pick("targetRole", "target_role", "all")),
			older_than_days: Number(pick("olderThanDays", "older_than_days", 30)),
			max_messages: (() => {
				const value = pick("maxMessages", "max_messages", null);
				return value === null || value === undefined ? null : Number(value);
			})(),
			keep_latest_per_project: Number(pick("keepLatestPerProject", "keep_latest_per_project", 0)),
			skip_pinned: boolInt(pick("skipPinned", "skip_pinned", 1), 1),
			include_subagents: boolInt(pick("includeSubagents", "include_subagents", 1), 1),
			last_run_at: (() => {
				const value = pick("lastRunAt", "last_run_at", null);
				return value === null || value === undefined ? null : Number(value);
			})(),
			last_archived_count: Number(pick("lastArchivedCount", "last_archived_count", 0)),
		};
		stmt(`
			INSERT INTO rules (id, name, enabled, scope_cwd, engines_json, target_role, older_than_days,
				max_messages, keep_latest_per_project, skip_pinned, include_subagents, last_run_at, last_archived_count)
			VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
			ON CONFLICT(id) DO UPDATE SET
				name = excluded.name, enabled = excluded.enabled, scope_cwd = excluded.scope_cwd,
				engines_json = excluded.engines_json, target_role = excluded.target_role,
				older_than_days = excluded.older_than_days, max_messages = excluded.max_messages,
				keep_latest_per_project = excluded.keep_latest_per_project, skip_pinned = excluded.skip_pinned,
				include_subagents = excluded.include_subagents, last_run_at = excluded.last_run_at,
				last_archived_count = excluded.last_archived_count
		`).run(
			row.id,
			row.name,
			row.enabled,
			row.scope_cwd,
			row.engines_json,
			row.target_role,
			row.older_than_days,
			row.max_messages,
			row.keep_latest_per_project,
			row.skip_pinned,
			row.include_subagents,
			row.last_run_at,
			row.last_archived_count,
		);
		return toRule(stmt("SELECT * FROM rules WHERE id = ?").get(row.id));
	}

	function deleteRule(id) {
		return stmt("DELETE FROM rules WHERE id = ?").run(String(id)).changes > 0;
	}

	function getLineageMembers(lineageRootId) {
		return stmt("SELECT * FROM archives WHERE lineage_root_id = ? ORDER BY archived_at ASC").all(String(lineageRootId)).map(toItem);
	}

	function getChildArchives(archiveId) {
		return stmt("SELECT * FROM archives WHERE parent_archive_id = ? ORDER BY archived_at ASC").all(String(archiveId)).map(toItem);
	}

	function getSubagentRunRefs(archiveId) {
		return stmt("SELECT * FROM subagent_run_refs WHERE archive_id = ? ORDER BY created_at ASC").all(String(archiveId)).map(toRunRef);
	}

	function relinkFamilies() {
		return transaction(() => {
			let linked = 0;
			const rows = stmt("SELECT * FROM archives ORDER BY archived_at ASC").all();
			for (const row of rows) {
				if (row.parent_archive_id) continue;
				let parent = null;
				if (row.parent_session_path) parent = findByOriginalPath(row.parent_session_path);
				if (!parent && row.parent_conv_id) parent = getArchiveBySessionId(row.parent_conv_id);
				if (!parent || parent.id === row.id) continue;
				stmt("UPDATE archives SET parent_archive_id = ?, lineage_root_id = ? WHERE id = ?").run(
					parent.id,
					parent.lineageRootId,
					row.id,
				);
				linked += 1;
			}
			for (let pass = 0; pass < 8; pass += 1) {
				const all = stmt("SELECT id, parent_archive_id, lineage_root_id FROM archives WHERE parent_archive_id IS NOT NULL").all();
				let changed = 0;
				for (const row of all) {
					const parent = stmt("SELECT lineage_root_id FROM archives WHERE id = ?").get(row.parent_archive_id);
					if (!parent) continue;
					if (parent.lineage_root_id !== row.lineage_root_id) {
						stmt("UPDATE archives SET lineage_root_id = ? WHERE id = ?").run(parent.lineage_root_id, row.id);
						changed += 1;
					}
				}
				if (changed === 0) break;
			}
			return linked;
		});
	}

	function clearAll() {
		transaction(() => {
			stmt("DELETE FROM archives").run();
			stmt("DELETE FROM subagent_run_refs").run();
		});
		db.exec("INSERT INTO archive_fts(archive_fts) VALUES('rebuild')");
		return true;
	}

	function close() {
		try {
			db.close();
		} catch {}
	}

	return {
		db,
		get dbPath() {
			return dbPath;
		},
		insertArchive,
		getArchiveById,
		getArchiveByOriginalPath: findByOriginalPath,
		getArchiveBySessionId,
		listArchives,
		searchArchives,
		updateArchiveMeta,
		deleteArchive,
		getStats,
		listRules,
		upsertRule,
		deleteRule,
		getLineageMembers,
		getChildArchives,
		getSubagentRunRefs,
		relinkFamilies,
		clearAll,
		close,
	};
}
