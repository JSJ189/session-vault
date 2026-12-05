import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, stat, unlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import {
	encodePiSessionDir,
	encodeUniversalSessionDir,
	isExistingDir,
	keelNormalizePathKey,
	resolvePaths,
} from "../lib/paths.mjs";
import { SCHEMA_VERSION, applySchema } from "../lib/schema.mjs";
import { openArchiveStore } from "../lib/store.mjs";
import { parsePiSessionBuffer, parsePiSessionFile, scanPiSessions } from "../lib/adapters/pi.mjs";
import {
	locateUniversalSession,
	parseUniversalSessionFile,
	scanUniversalSessions,
} from "../lib/adapters/universal.mjs";
import { findLinkedSubagentRuns, readBundledSubagentRun } from "../lib/adapters/subagent-runs.mjs";
import {
	findFamilyMembers,
	locateActiveSession,
	parseArchivedBlob,
	scanAllActiveSummaries,
} from "../lib/adapters/index.mjs";
import {
	archiveSession,
	inspectRestoreTarget,
	purgeArchive,
	readArchiveDetail,
	rebuildIndexFromVault,
	restoreArchive,
} from "../lib/vault.mjs";
import { readRawArchiveStreamOrBuffer, renderSessionMarkdown } from "../lib/export.mjs";

const BASE_ISO = Date.parse("2026-01-02T03:04:05.000Z");

function isoAt(seconds) {
	return new Date(BASE_ISO + seconds * 1000).toISOString();
}

function piHeader(id, cwd, extra) {
	return {
		type: "session",
		version: 3,
		id,
		cwd,
		timestamp: isoAt(0),
		...(extra ?? {}),
	};
}

function piMessage(id, parentId, role, content, seconds, extra) {
	const message = { role, content, timestamp: BASE_ISO + seconds * 1000, ...(extra ?? {}) };
	return { type: "message", id, parentId, timestamp: isoAt(seconds), message };
}

function textBlock(text) {
	return { type: "text", text };
}

function assistantBlocks(text, thinking, toolName, command) {
	const blocks = [];
	if (thinking) blocks.push({ type: "thinking", thinking });
	if (text) blocks.push(textBlock(text));
	if (toolName) blocks.push({ type: "toolCall", id: `call-${toolName}`, name: toolName, arguments: { command } });
	return blocks;
}

async function writePiFile(filePath, header, entries) {
	const lines = [JSON.stringify(header)];
	for (const entry of entries) lines.push(JSON.stringify(entry));
	await writeFile(filePath, `${lines.join("\n")}\n`, "utf8");
	return filePath;
}

async function age(filePath, seconds = 120) {
	const when = Date.now() / 1000 - seconds;
	await utimes(filePath, when, when);
}

async function makeEnv(t) {
	const root = await mkdtemp(join(tmpdir(), "sa-core-"));
	const dataDir = join(root, "data");
	const sessionsDir = join(root, "pi-sessions");
	await mkdir(sessionsDir, { recursive: true });
	const paths = resolvePaths({ dataDir }, { sessionsDir });
	const store = openArchiveStore(paths.dbPath);
	const env = {
		root,
		dataDir,
		sessionsDir,
		universalDir: paths.universalDir,
		subagentRunsDir: paths.subagentRunsDir,
		vaultDir: paths.vaultDir,
		paths,
		store,
		running: new Set(),
		ctx: null,
	};
	env.ctx = {
		paths,
		store,
		settings: { includeSubagentsByDefault: true },
		isRunning: (filePath, sessionId) => env.running.has(filePath) || env.running.has(sessionId),
	};
	t.after(async () => {
		try {
			env.store.close();
		} catch {}
		await rm(root, { recursive: true, force: true });
	});
	return env;
}

async function writeUniversal(universalDir, engine, convId, data) {
	const dir = join(universalDir, engine, "0123456789abcdef");
	await mkdir(dir, { recursive: true });
	const filePath = join(dir, `${convId}.json`);
	const payload = {
		engine,
		id: convId,
		title: convId,
		createdAt: BASE_ISO,
		updatedAt: BASE_ISO + 5000,
		cwd: "C:\\work\\universal",
		messages: [
			{ id: `${convId}-u1`, role: "user", content: [textBlock(`问题 ${convId}`)], timestamp: BASE_ISO + 1000 },
			{ id: `${convId}-a1`, role: "assistant", content: [textBlock(`回答 ${convId}`)], timestamp: BASE_ISO + 2000 },
		],
		...data,
	};
	const text = `${JSON.stringify(payload, null, 2)}\n`;
	await writeFile(filePath, text, "utf8");
	return { filePath, text };
}

test("schema exports version and creates all tables", async (t) => {
	const env = await makeEnv(t);
	assert.equal(SCHEMA_VERSION, 1);
	const tables = env.store.db
		.prepare("SELECT name FROM sqlite_master WHERE type IN ('table','trigger') ORDER BY name")
		.all()
		.map((row) => row.name);
	for (const name of ["meta", "archives", "subagent_run_refs", "archive_chunks", "archive_fts", "rules"]) {
		assert.ok(tables.includes(name), `missing ${name}`);
	}
	assert.ok(tables.includes("archive_chunks_ai"));
	assert.ok(tables.includes("archive_chunks_ad"));
	const journal = env.store.db.prepare("PRAGMA journal_mode").get();
	assert.equal(String(Object.values(journal)[0]).toLowerCase(), "wal");
	assert.equal(applySchema(env.store.db), env.store.db);
});

test("Pi single branch parse extracts text, thinking and tool calls", async (t) => {
	const env = await makeEnv(t);
	const file = join(env.sessionsDir, "2026-01-02T03-04-05-000Z_pi-single.jsonl");
	const header = piHeader("pi-single", "C:\\work\\demo");
	const entries = [
		piMessage("s1", null, "system", "system prompt", 0),
		piMessage("u1", "s1", "user", [textBlock("请检查数据库归档")], 1),
		piMessage(
			"a1",
			"u1",
			"assistant",
			assistantBlocks("我来检查", "先看目录结构", "bash", "ls -la"),
			2,
			{ model: "test-model" },
		),
		piMessage("t1", "a1", "toolResult", [textBlock("file-a\nfile-b")], 3, { toolName: "bash", isError: false }),
		piMessage("a2", "t1", "assistant", [textBlock("检查完成")], 4),
		{ type: "session_info", id: "si-1", parentId: null, timestamp: isoAt(5), name: "单分支会话" },
		{ type: "custom", id: "nc-1", parentId: "a2", timestamp: isoAt(5), customType: "nativeCli", data: { nativeCli: true } },
	];
	await writePiFile(file, header, entries);

	const parsed = await parsePiSessionFile(file);
	assert.equal(parsed.engine, "pi");
	assert.equal(parsed.adapter, "pi");
	assert.equal(parsed.sessionId, "pi-single");
	assert.equal(parsed.role, "main");
	assert.equal(parsed.title, "单分支会话");
	assert.equal(parsed.firstMessage, "请检查数据库归档");
	assert.equal(parsed.branchCount, 1);
	assert.equal(parsed.branches[0].leafId, "main");
	assert.equal(parsed.isNativeCli, true);
	assert.equal(parsed.messageCount, 4);
	assert.ok(parsed.turns.length >= 5);
	const assistant = parsed.turns.find((turn) => turn.id === "a1");
	assert.equal(assistant.thinking, "先看目录结构");
	assert.equal(assistant.model, "test-model");
	assert.equal(assistant.toolCalls[0].name, "bash");
	assert.match(assistant.toolCalls[0].summary, /ls -la/);
	assert.equal(assistant.isMainBranch, true);
	const tool = parsed.turns.find((turn) => turn.id === "t1");
	assert.equal(tool.role, "tool");
	assert.ok(tool.text.includes("file-a"));
	assert.equal(parsed.sha256.length, 64);
	assert.ok(parsed.rawBytes > 0);

	const scanned = await scanPiSessions(env.sessionsDir);
	assert.equal(scanned.length, 1);
	assert.equal(scanned[0].sessionId, "pi-single");

	const fromBuffer = parsePiSessionBuffer(await readFile(file), file);
	assert.equal(fromBuffer.sessionId, parsed.sessionId);
	assert.equal(fromBuffer.sha256, parsed.sha256);
});

test("Pi in-file branch tree honors reask and marks side branches", async (t) => {
	const env = await makeEnv(t);
	const reaskFile = join(env.sessionsDir, "reask.jsonl");
	await writePiFile(reaskFile, piHeader("pi-reask", "C:\\work\\tree"), [
		piMessage("u1", null, "user", [textBlock("主枝开场")], 0),
		piMessage("a1", "u1", "assistant", [textBlock("主枝回答")], 1),
		piMessage("u2", "a1", "user", [textBlock("主枝追问")], 2),
		piMessage("a2", "u2", "assistant", [textBlock("侧枝专属检索词 出现在这里")], 3),
		piMessage("s1", "a1", "user", [textBlock("侧枝问题")], 4),
		piMessage("s2", "s1", "assistant", [textBlock("侧枝最终回答")], 5),
		{ type: "custom", id: "reask-1", parentId: "s2", timestamp: isoAt(6), customType: "pi-web-ui:reask", data: {} },
	]);
	const reask = await parsePiSessionFile(reaskFile);
	assert.equal(reask.branchCount, 2);
	assert.equal(reask.branches[0].isMain, true);
	assert.equal(reask.branches[0].leafId, "main");
	const mainIds = [];
	for (const turn of reask.turns) if (turn.isMainBranch) mainIds.push(turn.id);
	assert.deepEqual(mainIds, ["u1", "a1", "s1", "s2"]);
	const side = reask.turns.find((turn) => turn.id === "a2");
	assert.equal(side.isMainBranch, false);
	assert.notEqual(side.branchId, "main");

	const latestFile = join(env.sessionsDir, "latest.jsonl");
	await writePiFile(latestFile, piHeader("pi-latest", "C:\\work\\tree"), [
		piMessage("u1", null, "user", [textBlock("较新主枝")], 10),
		piMessage("a1", "u1", "assistant", [textBlock("较新回答")], 11),
		piMessage("u2", "a1", "user", [textBlock("继续追问")], 12),
		piMessage("a2", "u2", "assistant", [textBlock("最新回答")], 13),
		piMessage("s1", "a1", "user", [textBlock("旧侧枝")], 4),
		piMessage("s2", "s1", "assistant", [textBlock("旧侧枝回答")], 5),
	]);
	const latest = await parsePiSessionFile(latestFile);
	const latestMain = [];
	for (const turn of latest.turns) if (turn.isMainBranch) latestMain.push(turn.id);
	assert.deepEqual(latestMain, ["u1", "a1", "u2", "a2"]);

	await age(reaskFile);
	const archived = await archiveSession(env.ctx, { target: reaskFile, includeSubagents: false });
	assert.equal(archived.ok, true);
	const found = env.store.searchArchives({ q: "侧枝专属检索词" });
	assert.equal(found.mode, "fts");
	assert.equal(found.total, 1);
	assert.equal(found.items[0].id, archived.archiveId);
	assert.equal(found.items[0].inSideBranch, true);
	const detail = await readArchiveDetail(env.ctx, archived.archiveId, { branchId: "all", includeToolResults: true });
	assert.equal(detail.ok, true);
	assert.equal(detail.session.branchCount, 2);
	assert.ok(detail.turns.some((turn) => turn.id === "a2" && turn.isMainBranch === false));
	const mainDetail = await readArchiveDetail(env.ctx, archived.archiveId, { branchId: "main" });
	assert.ok(mainDetail.turns.every((turn) => turn.branchId === "main"));
});

test("Pi cross-file fork lineage archives a family and restores losslessly", async (t) => {
	const env = await makeEnv(t);
	const cwd = "C:\\work\\family";
	const parentFile = join(env.sessionsDir, "parent.jsonl");
	const childFile = join(env.sessionsDir, "child.jsonl");
	await writePiFile(parentFile, piHeader("pi-parent", cwd), [
		piMessage("pu1", null, "user", [textBlock("家族根消息")], 0),
		piMessage("pa1", "pu1", "assistant", [textBlock("家族根回答")], 1),
	]);
	await writePiFile(childFile, piHeader("pi-child", cwd, { parentSession: parentFile }), [
		piMessage("cu1", null, "user", [textBlock("分支接续问题")], 2),
		piMessage("ca1", "cu1", "assistant", [textBlock("分支接续回答")], 3),
	]);
	const parentBuffer = await readFile(parentFile);
	const childBuffer = await readFile(childFile);

	const sessions = await scanPiSessions(env.sessionsDir);
	const parent = sessions.find((session) => session.sessionId === "pi-parent");
	const child = sessions.find((session) => session.sessionId === "pi-child");
	assert.equal(child.role, "fork");
	const members = findFamilyMembers(sessions, parent);
	assert.equal(members.length, 1);
	assert.equal(members[0].sessionId, "pi-child");

	await age(parentFile);
	await age(childFile);
	const result = await archiveSession(env.ctx, { target: parentFile, includeFamily: true, includeSubagents: false });
	assert.equal(result.ok, true);
	assert.equal(result.archivedFamily.length, 1);
	await assert.rejects(stat(parentFile));
	await assert.rejects(stat(childFile));

	const parentItem = env.store.getArchiveById(result.archiveId);
	const childItem = env.store.getArchiveByOriginalPath(childFile);
	assert.ok(childItem);
	assert.equal(childItem.role, "fork");
	assert.equal(childItem.parentArchiveId, parentItem.id);
	assert.equal(childItem.lineageRootId, parentItem.id);
	assert.equal(childItem.parentSessionPath, parentFile);
	const lineage = env.store.getLineageMembers(parentItem.lineageRootId);
	assert.equal(lineage.length, 2);
	assert.equal(env.store.getChildArchives(parentItem.id).length, 1);
	assert.equal(env.store.getArchiveBySessionId("pi-parent").id, parentItem.id);

	const restoredParent = await restoreArchive(env.ctx, parentItem.id);
	const restoredChild = await restoreArchive(env.ctx, childItem.id);
	assert.equal(restoredParent.ok, true);
	assert.equal(restoredChild.ok, true);
	assert.deepEqual(await readFile(parentFile), parentBuffer);
	assert.deepEqual(await readFile(childFile), childBuffer);
	assert.equal(env.store.getArchiveById(parentItem.id), null);
	assert.equal(env.store.getArchiveById(childItem.id), null);
});

test("Universal adapter locates multiple engines by convId and restores exactly", async (t) => {
	const env = await makeEnv(t);
	const agy = await writeUniversal(env.universalDir, "agy", "conv-agy", {
		title: "agy 会话",
		driverSessionId: "driver-agy-1",
		pinned: true,
	});
	const claude = await writeUniversal(env.universalDir, "claude", "conv-claude", {
		title: "claude 会话",
		driverSessionId: "driver-claude-1",
	});
	const codex = await writeUniversal(env.universalDir, "codex", "conv-codex", {
		title: "发布 (分支)",
		driverSessionId: "driver-codex-1",
	});

	const scanned = await scanUniversalSessions(env.universalDir);
	assert.equal(scanned.length, 3);
	const engines = scanned.map((session) => session.engine).sort();
	assert.deepEqual(engines, ["agy", "claude", "codex"]);
	const codexSession = scanned.find((session) => session.engine === "codex");
	assert.equal(codexSession.role, "fork");
	assert.equal(codexSession.driverSessionId, "driver-codex-1");

	for (const convId of ["conv-agy", "conv-claude", "conv-codex"]) {
		const located = await locateUniversalSession(env.universalDir, convId);
		assert.ok(located, `locate ${convId}`);
		assert.equal(located.filePath.endsWith(`${convId}.json`), true);
		const parsed = await parseUniversalSessionFile(located.filePath, located.engine);
		assert.equal(parsed.sessionId, convId);
	}
	const locatedActive = await locateActiveSession(env.paths, "conv-claude", "claude");
	assert.ok(locatedActive);
	assert.equal(locatedActive.engine, "claude");
	assert.equal(locatedActive.adapter, "universal");

	const expectations = [
		{ id: "conv-agy", engine: "agy", file: agy.filePath, text: agy.text, driver: "driver-agy-1" },
		{ id: "conv-claude", engine: "claude", file: claude.filePath, text: claude.text, driver: "driver-claude-1" },
		{ id: "conv-codex", engine: "codex", file: codex.filePath, text: codex.text, driver: "driver-codex-1" },
	];
	const archived = [];
	for (const item of expectations) {
		await age(item.file);
		const result = await archiveSession(env.ctx, { target: { pathOrId: item.id, engine: item.engine }, includeSubagents: false });
		assert.equal(result.ok, true, `${item.id}: ${result.error}`);
		assert.equal(result.item.engine, item.engine);
		assert.equal(result.item.driverSessionId, item.driver);
		assert.equal(result.item.cwd, "C:\\work\\universal");
		archived.push({ ...item, archiveId: result.archiveId });
	}
	assert.equal(env.store.listArchives({ bucket: "vault" }).total, 3);

	for (const item of archived) {
		const restored = await restoreArchive(env.ctx, item.archiveId);
		assert.equal(restored.ok, true);
		assert.equal(await readFile(item.file, "utf8"), item.text);
	}
});

test("subagent runs and persisted subagents bundle with parent archive and restore", async (t) => {
	const env = await makeEnv(t);
	const cwd = "C:\\work\\subagents";
	const mainFile = join(env.sessionsDir, "main-with-sub.jsonl");
	await writePiFile(mainFile, piHeader("pi-main-sub", cwd), [
		piMessage("mu1", null, "user", [textBlock("请派发子代理")], 0),
		piMessage("ma1", "mu1", "assistant", [textBlock("已派发")], 1),
	]);
	const mainBuffer = await readFile(mainFile);

	const runDir = join(env.subagentRunsDir, "run_1");
	await mkdir(runDir, { recursive: true });
	await writeFile(
		join(runDir, "status.json"),
		JSON.stringify({
			runId: "run_1",
			parentSessionFile: mainFile,
			cwd,
			type: "general",
			title: "子代理调研",
			template: "explore",
			model: "test-model",
			prompt: "调研归档设计",
			state: "done",
			createdAt: BASE_ISO + 1000,
			finishedAt: BASE_ISO + 2000,
			outputTail: "调研完成",
			persisted: true,
		}),
	);
	await writeFile(
		join(runDir, "events.jsonl"),
		`${JSON.stringify({ ts: BASE_ISO + 1000, event: "start" })}\n${JSON.stringify({ ts: BASE_ISO + 2000, event: "done" })}\n`,
	);

	const sub = await writeUniversal(env.universalDir, "claude", "conv-sub", {
		title: "持久化子代理",
		isSubagent: true,
		subagentType: "explore",
		subagentPrompt: "调研归档设计",
		subagentParentId: "pi-main-sub",
		driverSessionId: "driver-sub-1",
		cwd,
	});
	const unrelated = await writeUniversal(env.universalDir, "claude", "conv-unrelated", {
		title: "无关子代理",
		isSubagent: true,
		subagentParentId: "other-parent",
		cwd,
	});
	await age(mainFile);
	await age(sub.filePath);
	await age(unrelated.filePath);

	const linked = await findLinkedSubagentRuns(env.subagentRunsDir, mainFile);
	assert.equal(linked.length, 1);
	assert.equal(linked[0].runId, "run_1");
	assert.equal(linked[0].hasEvents, true);

	const result = await archiveSession(env.ctx, { target: mainFile, includeSubagents: true });
	assert.equal(result.ok, true, result.error);
	assert.equal(result.subagentRuns.length, 1);
	assert.equal(result.item.subagentRunsCount, 1);
	assert.equal(result.archivedSubagents.length, 1);
	assert.equal(result.archivedSubagents[0].role, "subagent");
	assert.equal(result.archivedSubagents[0].parentArchiveId, result.archiveId);
	assert.equal(result.archivedSubagents[0].driverSessionId, "driver-sub-1");

	const bundleDir = join(env.vaultDir, result.item.subagentBundleRelPath);
	const snapshot = await readBundledSubagentRun(bundleDir, "run_1.json.gz");
	assert.equal(snapshot.runId, "run_1");
	assert.equal(snapshot.status.title, "子代理调研");
	assert.equal(snapshot.events.length, 2);
	await assert.rejects(stat(sub.filePath));
	assert.ok(await stat(unrelated.filePath));
	assert.equal(env.store.listArchives({ bucket: "vault", role: "subagent" }).total, 1);

	const restored = await restoreArchive(env.ctx, result.archiveId, { restoreSubagents: true });
	assert.equal(restored.ok, true);
	assert.deepEqual(await readFile(mainFile), mainBuffer);
	assert.equal(restored.restoredSubagents.length, 1);
	const statusRestored = await readFile(restored.restoredSubagents[0].statusPath, "utf8");
	assert.equal(JSON.parse(statusRestored).runId, "run_1");
	const eventsRestored = await readFile(restored.restoredSubagents[0].eventsPath, "utf8");
	assert.match(eventsRestored, /"event":"done"/);

	const subArchive = env.store.listArchives({ bucket: "vault", role: "subagent" }).items[0];
	const subRestore = await restoreArchive(env.ctx, subArchive.id);
	assert.equal(subRestore.ok, true);
	assert.equal(await readFile(sub.filePath, "utf8"), sub.text);
});

test("no subagent evidence skips the full-session scan", async (t) => {
	const env = await makeEnv(t);
	const cwd = "C:\\work\\no-sub";
	const mainFile = join(env.sessionsDir, "main-plain.jsonl");
	await writePiFile(mainFile, piHeader("pi-main-plain", cwd), [
		piMessage("nu1", null, "user", [textBlock("普通对话")], 0),
		piMessage("na1", "nu1", "assistant", [textBlock("好")], 1),
	]);
	// 真子代理会话：若仍然全量扫描 1000+ 会话，它会被级联归档
	const orphan = await writeUniversal(env.universalDir, "claude", "conv-orphan-sub", {
		title: "孤儿子代理",
		isSubagent: true,
		subagentParentId: "pi-main-plain",
		cwd,
	});
	await age(mainFile);
	await age(orphan.filePath);

	const result = await archiveSession(env.ctx, { target: mainFile, includeSubagents: true });
	assert.equal(result.ok, true, result.error);
	assert.equal(result.archivedSubagents.length, 0);
	assert.ok(await stat(orphan.filePath));
});

test("summary scan caches projections and invalidates on append", async (t) => {
	const env = await makeEnv(t);
	const file = join(env.sessionsDir, "cache-me.jsonl");
	await writePiFile(file, piHeader("pi-cache", "C:\\work\\cache"), [
		piMessage("c1", null, "user", [textBlock("第一条")], 0),
	]);
	const first = await scanAllActiveSummaries(env.ctx.paths, {});
	const hit = first.find((session) => session.sessionId === "pi-cache");
	assert.equal(hit.messageCount, 1);
	assert.equal(hit.turns, undefined, "摘要缓存不能保留 turns");

	await writePiFile(file, piHeader("pi-cache", "C:\\work\\cache"), [
		piMessage("c1", null, "user", [textBlock("第一条")], 0),
		piMessage("c2", "c1", "assistant", [textBlock("第二条")], 1),
	]);
	const second = await scanAllActiveSummaries(env.ctx.paths, {});
	assert.equal(second.find((session) => session.sessionId === "pi-cache").messageCount, 2);
});

test("observation-pack ledgers are not sessions and are rejected", async (t) => {
	const env = await makeEnv(t);
	const ledgerDir = join(env.sessionsDir, "sol-pi", "conv-1", "observation-pack");
	await mkdir(ledgerDir, { recursive: true });
	const ledger = join(ledgerDir, "ledger.jsonl");
	await writeFile(
		ledger,
		`${JSON.stringify({ type: "custom", customType: "obs", data: { text: "工具输出" } })}\n`,
		"utf8",
	);
	await age(ledger);

	const summaries = await scanAllActiveSummaries(env.ctx.paths, {});
	assert.equal(summaries.length, 0, "旁路账本不能出现在活跃会话列表");
	const result = await archiveSession(env.ctx, { target: ledger, forceMtime: true });
	assert.equal(result.ok, false);
	assert.equal(result.code, "invalid-session");
});

test("running sessions and the 10 second mtime guard are enforced", async (t) => {
	const env = await makeEnv(t);
	const runningFile = join(env.sessionsDir, "running.jsonl");
	await writePiFile(runningFile, piHeader("pi-running", "C:\\work\\guard"), [
		piMessage("ru1", null, "user", [textBlock("运行中的会话")], 0),
	]);
	await age(runningFile);
	env.running.add(runningFile);
	const runningResult = await archiveSession(env.ctx, { target: runningFile, includeSubagents: false });
	assert.equal(runningResult.ok, false);
	assert.equal(runningResult.code, "running");
	assert.ok(await stat(runningFile));
	assert.equal(env.store.getStats().vaultCount, 0);
	env.running.clear();

	const freshFile = join(env.sessionsDir, "fresh.jsonl");
	await writePiFile(freshFile, piHeader("pi-fresh", "C:\\work\\guard"), [
		piMessage("fu1", null, "user", [textBlock("刚刚写入的会话")], 0),
	]);
	const freshResult = await archiveSession(env.ctx, { target: freshFile, includeSubagents: false });
	assert.equal(freshResult.ok, false);
	assert.equal(freshResult.code, "recently-modified");
	assert.ok(await stat(freshFile));

	const forced = await archiveSession(env.ctx, { target: freshFile, includeSubagents: false, forceMtime: true });
	assert.equal(forced.ok, true, forced.error);
	await assert.rejects(stat(freshFile));

	const agedFile = join(env.sessionsDir, "aged.jsonl");
	await writePiFile(agedFile, piHeader("pi-aged", "C:\\work\\guard"), [
		piMessage("au1", null, "user", [textBlock("等待过后归档")], 0),
	]);
	await age(agedFile);
	const aged = await archiveSession(env.ctx, { target: agedFile, includeSubagents: false });
	assert.equal(aged.ok, true, aged.error);
});

test("restore never overwrites an existing session file", async (t) => {
	const env = await makeEnv(t);
	const file = join(env.sessionsDir, "conflict.jsonl");
	const original = Buffer.from(
		`${JSON.stringify(piHeader("pi-conflict", "C:\\work\\conflict"))}\n${JSON.stringify(
			piMessage("cu1", null, "user", [textBlock("冲突测试内容")], 0),
		)}\n`,
	);
	await writeFile(file, original);
	await age(file);
	const archived = await archiveSession(env.ctx, { target: file, includeSubagents: false });
	assert.equal(archived.ok, true);
	await writeFile(file, "occupied-by-user\n", "utf8");

	const restored = await restoreArchive(env.ctx, archived.archiveId);
	assert.equal(restored.ok, true);
	assert.equal(restored.renamed, true);
	assert.notEqual(restored.restoredPath, file);
	assert.match(restored.restoredPath, /-restored-/);
	assert.equal(await readFile(file, "utf8"), "occupied-by-user\n");
	assert.deepEqual(await readFile(restored.restoredPath), original);
	assert.equal(env.store.getArchiveById(archived.archiveId), null);
});

test("FTS5 search handles Chinese, short terms, English and injection-like input", async (t) => {
	const env = await makeEnv(t);
	const cwd = "C:\\work\\search";
	const mainFile = join(env.sessionsDir, "search-main.jsonl");
	await writePiFile(mainFile, piHeader("pi-search-main", cwd), [
		piMessage(
			"su1",
			null,
			"user",
			[textBlock('这是一段关于数据库归档的中文内容 needle haystack special "quoted" -dash *star* (paren) OR token')],
			0,
		),
		piMessage("sa1", "su1", "assistant", [textBlock("English answer about archives")], 1),
	]);
	const sideFile = join(env.sessionsDir, "search-side.jsonl");
	await writePiFile(sideFile, piHeader("pi-search-side", cwd), [
		piMessage("xu1", null, "user", [textBlock("主线普通文本")], 0),
		piMessage("xa1", "xu1", "assistant", [textBlock("主线回答")], 1),
		piMessage("xa2", "xa1", "assistant", [textBlock("主线最终回答")], 10),
		piMessage("xs1", "xa1", "user", [textBlock("侧枝入口")], 2),
		piMessage("xs2", "xs1", "assistant", [textBlock("侧枝命中词 只在这里出现")], 3),
	]);
	await age(mainFile);
	await age(sideFile);
	const mainArchive = await archiveSession(env.ctx, { target: mainFile, includeSubagents: false });
	const sideArchive = await archiveSession(env.ctx, { target: sideFile, includeSubagents: false });
	assert.equal(mainArchive.ok, true);
	assert.equal(sideArchive.ok, true);

	const chinese = env.store.searchArchives({ q: "数据库归档" });
	assert.equal(chinese.mode, "fts");
	assert.equal(chinese.total, 1);
	assert.equal(chinese.items[0].id, mainArchive.archiveId);
	assert.equal(chinese.items[0].inSideBranch, false);

	const shortChinese = env.store.searchArchives({ q: "归档" });
	assert.equal(shortChinese.mode, "like");
	assert.ok(shortChinese.total >= 1);

	const english = env.store.searchArchives({ q: "needle" });
	assert.equal(english.mode, "fts");
	assert.ok(english.total >= 1);

	const special = env.store.searchArchives({ q: '"quoted" -dash *star* (paren) OR' });
	assert.ok(special.total >= 1);
	for (const weird of ['"', "-", "*", "(", "OR", "'", "%", "_", "a OR b", "**", "()"]) {
		assert.doesNotThrow(() => env.store.searchArchives({ q: weird }));
	}

	const sideHit = env.store.searchArchives({ q: "侧枝命中词" });
	assert.equal(sideHit.total, 1);
	assert.equal(sideHit.items[0].id, sideArchive.archiveId);
	assert.equal(sideHit.items[0].inSideBranch, true);

	const paged = env.store.searchArchives({ q: "存档", limit: 1, offset: 0 });
	assert.ok(Array.isArray(paged.items));
});

test("rebuildIndexFromVault recreates SQLite, FTS and lineage from disk", async (t) => {
	const env = await makeEnv(t);
	const cwd = "C:\\work\\rebuild";
	const parentFile = join(env.sessionsDir, "rebuild-parent.jsonl");
	const childFile = join(env.sessionsDir, "rebuild-child.jsonl");
	await writePiFile(parentFile, piHeader("pi-rebuild-parent", cwd), [
		piMessage("rpu1", null, "user", [textBlock("重建检索词 父会话")], 0),
	]);
	await writePiFile(childFile, piHeader("pi-rebuild-child", cwd, { parentSession: parentFile }), [
		piMessage("rcu1", null, "user", [textBlock("重建检索词 子分支")], 1),
	]);
	const universal = await writeUniversal(env.universalDir, "codex", "conv-rebuild", {
		title: "重建检索词 通用会话",
		cwd,
	});
	await age(parentFile);
	await age(childFile);
	await age(universal.filePath);

	// Archive the child first so rebuild must relink a parent archived later.
	const childArchive = await archiveSession(env.ctx, { target: childFile, includeSubagents: false });
	const parentArchive = await archiveSession(env.ctx, { target: parentFile, includeSubagents: false });
	const universalArchive = await archiveSession(env.ctx, {
		target: { pathOrId: "conv-rebuild", engine: "codex" },
		includeSubagents: false,
	});
	assert.equal(childArchive.ok, true);
	assert.equal(parentArchive.ok, true);
	assert.equal(universalArchive.ok, true);
	const before = env.store.searchArchives({ q: "重建检索词" });
	assert.equal(before.total, 3);
	const beforeIds = before.items.map((item) => item.id).sort();

	env.store.close();
	await unlink(env.paths.dbPath);
	for (const suffix of ["-wal", "-shm"]) {
		try {
			await unlink(`${env.paths.dbPath}${suffix}`);
		} catch {}
	}
	env.store = openArchiveStore(env.paths.dbPath);
	env.ctx.store = env.store;
	assert.equal(env.store.getStats().vaultCount, 0);

	const rebuilt = await rebuildIndexFromVault(env.ctx);
	assert.equal(rebuilt.ok, true, JSON.stringify(rebuilt.errors));
	assert.equal(rebuilt.archives, 3);
	assert.equal(env.store.getStats().vaultCount, 3);

	const after = env.store.searchArchives({ q: "重建检索词" });
	assert.equal(after.total, 3);
	assert.deepEqual(after.items.map((item) => item.id).sort(), beforeIds);

	const rebuiltChild = env.store.getArchiveById(childArchive.archiveId);
	const rebuiltParent = env.store.getArchiveById(parentArchive.archiveId);
	assert.ok(rebuiltChild);
	assert.ok(rebuiltParent);
	assert.equal(rebuiltChild.parentArchiveId, rebuiltParent.id);
	assert.equal(rebuiltChild.lineageRootId, rebuiltParent.id);
	assert.equal(rebuiltChild.role, "fork");
	const detail = await readArchiveDetail(env.ctx, universalArchive.archiveId);
	assert.equal(detail.ok, true);
	assert.equal(detail.session.engine, "codex");
});

test("markdown export, raw export, metadata updates, rules and purge", async (t) => {
	const env = await makeEnv(t);
	const cwd = "C:\\work\\export";
	const file = join(env.sessionsDir, "export.jsonl");
	await writePiFile(file, piHeader("pi-export", cwd), [
		piMessage("eu1", null, "user", [textBlock("导出测试开场")], 0),
		piMessage("ea1", "eu1", "assistant", assistantBlocks("执行命令", "需要检查", "bash", "dir"), 1),
		piMessage("em1", "ea1", "user", [textBlock("主线继续")], 10),
		piMessage("em2", "em1", "assistant", [textBlock("主线最终导出内容")], 11),
		piMessage("es1", "ea1", "user", [textBlock("侧枝入口")], 2),
		piMessage("es2", "es1", "assistant", [textBlock("侧枝导出内容")], 3),
	]);
	const originalText = await readFile(file, "utf8");
	const runDir = join(env.subagentRunsDir, "run_export");
	await mkdir(runDir, { recursive: true });
	await writeFile(
		join(runDir, "status.json"),
		JSON.stringify({
			runId: "run_export",
			parentSessionFile: file,
			cwd,
			title: "导出子代理",
			type: "general",
			state: "done",
			prompt: "导出工具调用摘要",
			outputTail: "子代理输出",
			createdAt: BASE_ISO,
			finishedAt: BASE_ISO + 1000,
		}),
	);
	await age(file);
	const archived = await archiveSession(env.ctx, { target: file, includeSubagents: true });
	assert.equal(archived.ok, true);
	assert.equal(archived.item.subagentRunsCount, 1);

	const detail = await readArchiveDetail(env.ctx, archived.archiveId, { includeToolResults: true });
	assert.equal(detail.ok, true);
	const parsed = await parseArchivedBlob(join(env.vaultDir, archived.item.blobRelPath), "pi", "pi", file);
	const markdown = renderSessionMarkdown(parsed, archived.item, detail.subagentRefs);
	assert.match(markdown, /^---\narchive_id: /);
	assert.match(markdown, /# 导出测试开场/);
	assert.match(markdown, /## 主枝对话/);
	assert.match(markdown, /`bash`/);
	assert.match(markdown, /## 附：历史侧枝/);
	assert.match(markdown, /## 关联子代理运行/);
	assert.match(markdown, /导出子代理/);

	const raw = await readRawArchiveStreamOrBuffer(env.vaultDir, archived.item);
	assert.equal(raw.filename, "export.jsonl");
	assert.equal(raw.buffer.toString("utf8"), originalText);
	assert.equal(raw.mime, "application/x-ndjson");
	assert.ok(raw.gzBytes < raw.rawBytes + 1);

	const updated = env.store.updateArchiveMeta(archived.archiveId, {
		title: "改名后的归档",
		tags: ["测试", "归档"],
		pinned: true,
		summary: "用户备注",
	});
	assert.equal(updated.title, "改名后的归档");
	assert.deepEqual(updated.tags, ["测试", "归档"]);
	assert.equal(updated.pinned, true);
	const listed = env.store.listArchives({ bucket: "vault", q: "改名" });
	assert.equal(listed.total, 1);

	const rule = env.store.upsertRule({
		id: "old-unpinned",
		name: "旧会话",
		enabled: false,
		olderThanDays: 30,
		engines: ["pi"],
		targetRole: "main",
		skipPinned: true,
	});
	assert.equal(rule.id, "old-unpinned");
	assert.deepEqual(rule.engines, ["pi"]);
	const updatedRule = env.store.upsertRule({ id: "old-unpinned", enabled: true, lastArchivedCount: 2 });
	assert.equal(updatedRule.enabled, true);
	assert.equal(updatedRule.name, "旧会话");
	assert.equal(updatedRule.lastArchivedCount, 2);
	assert.equal(env.store.listRules().length, 1);
	assert.equal(env.store.deleteRule("old-unpinned"), true);
	assert.equal(env.store.listRules().length, 0);

	const bundleDir = join(env.vaultDir, archived.item.subagentBundleRelPath);
	await stat(bundleDir);
	const purged = await purgeArchive(env.ctx, archived.archiveId);
	assert.equal(purged.ok, true);
	assert.equal(env.store.getArchiveById(archived.archiveId), null);
	await assert.rejects(stat(join(env.vaultDir, archived.item.blobRelPath)));
	await assert.rejects(stat(bundleDir));
});

test("Pi and Universal session directory encoders mirror the SDK path rules", async (t) => {
	const env = await makeEnv(t);
	const sessionsDir = join(env.root, "pi-sessions-target");
	const universalDir = join(env.root, "universal-target");
	const cwd = "D:\\work\\中文 项目";

	const resolvedCwd = resolve(cwd);
	const expectedPi = join(sessionsDir, `--${resolvedCwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`);
	assert.equal(encodePiSessionDir(sessionsDir, cwd), expectedPi);
	assert.equal(expectedPi.includes(":"), true, "完整路径首段含盘符冒号");
	assert.equal(basename(expectedPi).includes(":"), false, "Pi 目录名不得包含冒号");
	if (process.platform === "win32") {
		assert.ok(expectedPi.includes("D--work-"), expectedPi);
		assert.equal(keelNormalizePathKey("D:\\Proj\\A\\"), resolve("D:\\Proj\\A\\").toLowerCase());
		assert.ok(keelNormalizePathKey("D:\\Proj\\A").includes("\\"));
	} else {
		assert.equal(keelNormalizePathKey("D:\\Proj\\A\\"), "d:/proj/a");
	}
	assert.equal(keelNormalizePathKey("ssh://host/proj/A"), "ssh://host/proj/A");

	const expectedHash = createHash("sha256").update(keelNormalizePathKey(cwd)).digest("hex").slice(0, 16);
	assert.equal(
		encodeUniversalSessionDir(universalDir, "agy", cwd),
		join(universalDir, "agy", expectedHash),
	);
	assert.equal(
		encodeUniversalSessionDir(universalDir, "agy/bad eng", cwd),
		join(universalDir, "agy_bad_eng", expectedHash),
	);
	assert.equal(encodeUniversalSessionDir(universalDir, "", cwd), join(universalDir, "universal", expectedHash));
	assert.equal(await isExistingDir(sessionsDir), false);
	assert.equal(await isExistingDir(""), false);
	assert.equal(await isExistingDir(env.root), true);
});

test("inspectRestoreTarget reports a deleted project folder", async (t) => {
	const env = await makeEnv(t);
	const dirA = join(env.root, "inspect-a");
	await mkdir(dirA, { recursive: true });
	const file = join(env.sessionsDir, "inspect.jsonl");
	await writePiFile(file, piHeader("pi-inspect", dirA), [
		piMessage("iu1", null, "user", [textBlock("预检会话")], 0),
	]);
	await age(file);
	const archived = await archiveSession(env.ctx, { target: file, includeSubagents: false });
	assert.equal(archived.ok, true, archived.error);

	const present = await inspectRestoreTarget(env.ctx, archived.archiveId);
	assert.equal(present.ok, true);
	assert.equal(present.cwdExists, true);
	assert.equal(present.isRemoteCwd, false);
	assert.equal(present.originalCwd, dirA);
	assert.equal(present.originalFileExists, false);
	assert.equal(present.adapter, "pi");
	assert.equal(present.subagentRunsCount, 0);

	await rm(dirA, { recursive: true, force: true });
	const missing = await inspectRestoreTarget(env.ctx, archived.archiveId);
	assert.equal(missing.ok, true);
	assert.equal(missing.cwdExists, false);

	const notFound = await inspectRestoreTarget(env.ctx, "arc_missing");
	assert.equal(notFound.ok, false);
	assert.equal(notFound.code, "not-found");
});

test("restoreArchive refuses missing cwd / target cwd without touching the vault", async (t) => {
	const env = await makeEnv(t);
	const dirA = join(env.root, "guard-a");
	await mkdir(dirA, { recursive: true });
	const file = join(env.sessionsDir, "guard.jsonl");
	const original = Buffer.from(
		`${JSON.stringify(piHeader("pi-guard", dirA))}\n${JSON.stringify(
			piMessage("gu1", null, "user", [textBlock("目录缺失拒绝恢复")], 0),
		)}\n`,
	);
	await writeFile(file, original);
	await age(file);
	const archived = await archiveSession(env.ctx, { target: file, includeSubagents: false });
	assert.equal(archived.ok, true, archived.error);
	await rm(dirA, { recursive: true, force: true });

	const refused = await restoreArchive(env.ctx, archived.archiveId, { requireExistingCwd: true });
	assert.equal(refused.ok, false);
	assert.equal(refused.code, "cwd-missing");
	assert.equal(refused.originalCwd, dirA);
	assert.ok(env.store.getArchiveById(archived.archiveId));
	assert.ok(await stat(join(env.vaultDir, archived.item.blobRelPath)));
	await assert.rejects(stat(file));

	const badTarget = await restoreArchive(env.ctx, archived.archiveId, {
		targetCwd: join(env.root, "does-not-exist"),
	});
	assert.equal(badTarget.ok, false);
	assert.equal(badTarget.code, "target-cwd-missing");
	assert.equal(badTarget.targetCwd, resolve(join(env.root, "does-not-exist")));
	assert.ok(env.store.getArchiveById(archived.archiveId));

	// The original-path restore still works when explicitly allowed.
	const forced = await restoreArchive(env.ctx, archived.archiveId);
	assert.equal(forced.ok, true);
	assert.equal(forced.migrated, false);
	assert.equal(forced.keptCopy, false);
	assert.deepEqual(await readFile(file), original);
});

test("Pi cross-directory migration rewrites only the header cwd and keeps branch bytes", async (t) => {
	const env = await makeEnv(t);
	const dirA = join(env.root, "migrate-a");
	const dirB = join(env.root, "migrate-b");
	await mkdir(dirA, { recursive: true });
	await mkdir(dirB, { recursive: true });
	const file = join(env.sessionsDir, "migrate.jsonl");
	const header = piHeader("pi-migrate", dirA);
	const entries = [
		piMessage("mu1", null, "user", [textBlock("迁移开场")], 0),
		piMessage("ma1", "mu1", "assistant", [textBlock("主枝回答")], 1),
		piMessage("ms1", "ma1", "user", [textBlock("侧枝问题")], 2),
		piMessage("ms2", "ms1", "assistant", [textBlock("侧枝回答")], 3),
		{ type: "custom", id: "mc1", parentId: "ms2", timestamp: isoAt(4), customType: "pi-web-ui:reask", data: {} },
	];
	await writePiFile(file, header, entries);
	const originalText = await readFile(file, "utf8");

	const runDir = join(env.subagentRunsDir, "run_migrate");
	await mkdir(runDir, { recursive: true });
	await writeFile(
		join(runDir, "status.json"),
		JSON.stringify({
			runId: "run_migrate",
			parentSessionFile: file,
			cwd: dirA,
			title: "迁移子代理",
			type: "general",
			state: "done",
			createdAt: BASE_ISO,
			finishedAt: BASE_ISO + 1000,
		}),
	);
	await writeFile(join(runDir, "events.jsonl"), `${JSON.stringify({ ts: BASE_ISO, event: "start" })}\n`);

	await age(file);
	const archived = await archiveSession(env.ctx, { target: file, includeSubagents: true });
	assert.equal(archived.ok, true, archived.error);
	assert.equal(archived.item.subagentRunsCount, 1);
	await rm(dirA, { recursive: true, force: true });

	const restored = await restoreArchive(env.ctx, archived.archiveId, {
		targetCwd: dirB,
		restoreSubagents: true,
		conflictPolicy: "rename",
	});
	assert.equal(restored.ok, true, restored.error);
	assert.equal(restored.migrated, true);
	assert.equal(restored.originalCwd, dirA);
	assert.equal(restored.restoredCwd, resolve(dirB));
	assert.equal(restored.keptCopy, true);
	assert.equal(restored.renamed, false);
	assert.equal(restored.restoredPath, join(encodePiSessionDir(env.sessionsDir, dirB), "migrate.jsonl"));

	const written = await readFile(restored.restoredPath, "utf8");
	const sourceLines = originalText.split(/\r?\n/);
	const writtenLines = written.split(/\r?\n/);
	assert.equal(writtenLines.length, sourceLines.length);
	const newHeader = JSON.parse(writtenLines[0]);
	assert.equal(newHeader.cwd, resolve(dirB));
	assert.equal(newHeader.id, "pi-migrate");
	assert.equal(newHeader.type, "session");
	for (let i = 1; i < sourceLines.length; i += 1) {
		assert.equal(writtenLines[i], sourceLines[i], `line ${i} must stay byte-identical`);
	}
	assert.equal(written.endsWith("\n"), originalText.endsWith("\n"));

	assert.equal(restored.restoredSubagents.length, 1);
	const status = JSON.parse(await readFile(restored.restoredSubagents[0].statusPath, "utf8"));
	assert.equal(status.cwd, resolve(dirB));
	assert.equal(status.parentSessionFile, restored.restoredPath);

	assert.ok(env.store.getArchiveById(archived.archiveId), "迁移恢复默认保留归档条目");
	assert.ok(await stat(join(env.vaultDir, archived.item.blobRelPath)));
	const reread = await readArchiveDetail(env.ctx, archived.archiveId);
	assert.equal(reread.ok, true);
	assert.equal(reread.session.cwd, dirA);
});

test("Universal migration rewrites cwd/id and clears driverSessionId by default", async (t) => {
	const env = await makeEnv(t);
	const dirA = join(env.root, "uni-a");
	const dirB = join(env.root, "uni-b");
	await mkdir(dirA, { recursive: true });
	await mkdir(dirB, { recursive: true });

	const convId = "conv-migrate";
	const sourceDir = encodeUniversalSessionDir(env.universalDir, "agy", dirA);
	await mkdir(sourceDir, { recursive: true });
	const filePath = join(sourceDir, `${convId}.json`);
	const data = {
		engine: "agy",
		id: convId,
		title: "迁移通用会话",
		createdAt: BASE_ISO,
		updatedAt: BASE_ISO + 5000,
		cwd: dirA,
		driverSessionId: "driver-migrate-1",
		messages: [
			{ id: "u1", role: "user", content: [textBlock("迁移问题")], timestamp: BASE_ISO + 1000 },
			{ id: "a1", role: "assistant", content: [textBlock("迁移回答")], timestamp: BASE_ISO + 2000 },
		],
	};
	await writeFile(filePath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
	await age(filePath);
	const header = await archiveSession(env.ctx, {
		target: { pathOrId: filePath, engine: "agy" },
		includeSubagents: false,
	});
	assert.equal(header.ok, true, header.error);
	assert.equal(header.item.adapter, "universal");
	assert.equal(header.item.driverSessionId, "driver-migrate-1");
	assert.equal(header.item.subagentRunsCount, 0);
	await rm(dirA, { recursive: true, force: true });

	const targetDir = encodeUniversalSessionDir(env.universalDir, "agy", dirB);
	await mkdir(targetDir, { recursive: true });
	await writeFile(join(targetDir, `${convId}.json`), "occupied-by-user\n", "utf8");

	const restored = await restoreArchive(env.ctx, header.archiveId, {
		targetCwd: dirB,
		conflictPolicy: "rename",
	});
	assert.equal(restored.ok, true, restored.error);
	assert.equal(restored.migrated, true);
	assert.equal(restored.keptCopy, true);
	assert.equal(restored.clearedDriverSessionId, true);
	assert.equal(restored.renamed, true);
	assert.equal(basename(restored.restoredPath).startsWith(`${convId}-restored-`), true);

	const migrated = JSON.parse(await readFile(restored.restoredPath, "utf8"));
	assert.equal(migrated.cwd, resolve(dirB));
	assert.equal(migrated.driverSessionId, undefined);
	assert.equal(migrated.id, basename(restored.restoredPath).replace(/\.json$/i, ""));
	assert.equal(migrated.messages.length, data.messages.length);
	assert.deepEqual(migrated.messages, data.messages);
	assert.equal(await readFile(join(targetDir, `${convId}.json`), "utf8"), "occupied-by-user\n");
	assert.ok(env.store.getArchiveById(header.archiveId));
});
