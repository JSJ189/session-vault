import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, unlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { createMockHost } from "../sdk/testing.mjs";
import plugin from "../index.mjs";
import { encodePiSessionDir, encodeUniversalSessionDir } from "../lib/paths.mjs";

const BASE_ISO = Date.parse("2026-01-02T03:04:05.000Z");
const OLD_SECONDS = 120;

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

async function writePi(filePath, header, entries) {
	const lines = [JSON.stringify(header)];
	for (const entry of entries) lines.push(JSON.stringify(entry));
	await writeFile(filePath, `${lines.join("\n")}\n`, "utf8");
	return filePath;
}

async function writeUniversal(universalDir, engine, convId, data) {
	const payload = {
		engine,
		id: convId,
		title: convId,
		createdAt: BASE_ISO,
		updatedAt: BASE_ISO + 5000,
		cwd: "C:\\work\\http",
		messages: [
			{ id: `${convId}-u1`, role: "user", content: [textBlock(`问题 ${convId}`)], timestamp: BASE_ISO + 1000 },
			{ id: `${convId}-a1`, role: "assistant", content: [textBlock(`回答 ${convId}`)], timestamp: BASE_ISO + 2000 },
		],
		...data,
	};
	const dir = encodeUniversalSessionDir(universalDir, engine, payload.cwd);
	await mkdir(dir, { recursive: true });
	const filePath = join(dir, `${convId}.json`);
	const text = `${JSON.stringify(payload, null, 2)}\n`;
	await writeFile(filePath, text, "utf8");
	return { filePath, text };
}

async function age(filePath, seconds = OLD_SECONDS) {
	const when = Date.now() / 1000 - seconds;
	await utimes(filePath, when, when);
}

async function writeSubagentRun(subagentRunsDir, runId, parentSessionFile, cwd, extra) {
	const runDir = join(subagentRunsDir, runId);
	await mkdir(runDir, { recursive: true });
	const status = {
		runId,
		parentSessionFile,
		cwd,
		type: "general",
		title: "HTTP 子代理运行",
		template: "explore",
		model: "test-model",
		prompt: "调研归档设计",
		state: "done",
		createdAt: BASE_ISO + 1000,
		finishedAt: BASE_ISO + 2000,
		outputTail: "调研完成",
		persisted: true,
		...(extra ?? {}),
	};
	await writeFile(join(runDir, "status.json"), JSON.stringify(status, null, 2), "utf8");
	await writeFile(
		join(runDir, "events.jsonl"),
		`${JSON.stringify({ ts: BASE_ISO + 1000, event: "start" })}\n${JSON.stringify({ ts: BASE_ISO + 2000, event: "done" })}\n`,
		"utf8",
	);
	return runDir;
}

function makeRes() {
	return {
		statusCode: 0,
		headers: {},
		body: undefined,
		writableEnded: false,
		setHeader(name, value) {
			this.headers[String(name).toLowerCase()] = value;
		},
		end(chunk) {
			this.body = chunk;
			this.writableEnded = true;
		},
	};
}

function findRoute(host, method, path) {
	const candidates = host.mock.routes.filter((route) => {
		if (route.method !== method) return false;
		if (route.path === path) return true;
		if (route.path.endsWith("/*")) return path.startsWith(route.path.slice(0, -1));
		return false;
	});
	candidates.sort((a, b) => Number(a.path.endsWith("/*")) - Number(b.path.endsWith("/*")));
	return candidates[0] ?? null;
}

async function call(env, method, path, options = {}) {
	const query = options.query ? new URLSearchParams(options.query).toString() : "";
	const url = query ? `${path}?${query}` : path;
	const route = findRoute(env.host, method, path);
	assert.ok(route, `缺少路由 ${method} ${path}`);
	const res = makeRes();
	const req = {
		method,
		url,
		pluginPath: path,
		path,
		headers: {},
		body: options.stream ? options.stream : options.body === undefined ? undefined : JSON.stringify(options.body),
	};
	await route.handler(req, res);
	const contentType = String(res.headers["content-type"] ?? "");
	if (contentType.includes("application/json")) {
		return JSON.parse(String(res.body));
	}
	return res;
}

async function makeEnv(t, overrides = {}) {
	const root = await mkdtemp(join(tmpdir(), "sa-server-"));
	const dataDir = join(root, "data");
	const sessionsDir = join(root, "pi-sessions");
	const vaultDir = join(root, "vault");
	await mkdir(sessionsDir, { recursive: true });
	const env = {
		root,
		dataDir,
		sessionsDir,
		vaultDir,
		universalDir: join(dataDir, "universal-sessions"),
		subagentRunsDir: join(dataDir, "subagent-runs"),
		conversations: [],
		host: null,
		settings: {
			protectionMode: "manual",
			sessionsDir,
			vaultDir,
			includeSubagentsByDefault: true,
			trashRetentionDays: 30,
			shadowMaxMb: 500,
			enableAutoRules: false,
			...overrides,
		},
	};
	env.host = createMockHost({
		dataDir,
		cwd: root,
		settings: env.settings,
		conversations: {
			list: () => env.conversations,
		},
	});
	env.activate = () => plugin.activate(env.host);
	env.deactivate = () => plugin.deactivate();
	t.after(async () => {
		try {
			await plugin.deactivate();
		} catch {}
		await rm(root, { recursive: true, force: true });
	});
	return env;
}

test("activation registers tools, routes, badge and deactivates idempotently", async (t) => {
	const env = await makeEnv(t);
	await env.activate();

	const toolNames = env.host.mock.agentTools.map((tool) => tool.name).sort();
	assert.deepEqual(toolNames, ["archive_read", "archive_search"]);

	const routeKeys = env.host.mock.routes.map((route) => `${route.method} ${route.path}`).sort();
	assert.equal(routeKeys.length, 13, routeKeys.join("\n"));
	for (const key of [
		"GET /api/v1/meta",
		"GET /api/v1/active",
		"GET /api/v1/items",
		"GET /api/v1/items/*",
		"POST /api/v1/archive",
		"POST /api/v1/restore/preflight",
		"POST /api/v1/restore",
		"POST /api/v1/purge",
		"POST /api/v1/items/*",
		"POST /api/v1/rebuild",
		"GET /api/v1/rules",
		"POST /api/v1/rules",
		"POST /api/v1/shadow",
	]) {
		assert.ok(routeKeys.includes(key), `missing route ${key}`);
	}

	const badgeCalls = env.host.calls.filter(
		(call) => call.method === "ui.update" && call.args[0] === "session-vault-badge",
	);
	assert.ok(badgeCalls.length >= 1, "activate 应更新底栏徽标");
	assert.equal(badgeCalls.at(-1).args[1].badge, "0");
	assert.ok(env.host.calls.some((call) => call.method === "registerBackgroundTask"));

	const streamed = await call(env, "POST", "/api/v1/shadow", {
		stream: Readable.from([JSON.stringify({ action: "status" })]),
	});
	assert.equal(streamed.ok, true);
	assert.equal(streamed.shadow.enabled, false);

	const settingsReads = env.host.calls.filter((call) => call.method === "getSettings");
	assert.equal(settingsReads.length, 1, "热路径不得重复调用 host.getSettings()");

	await env.deactivate();
	assert.equal(env.host.mock.routes.length, 0);
	assert.equal(env.host.mock.agentTools.length, 0);
	await assert.doesNotReject(() => env.deactivate());
});

test("HTTP routes cover meta, active, archive, items, export, subagent, restore, purge and rebuild", async (t) => {
	const env = await makeEnv(t);
	const cwd = "C:\\work\\http";
	const mainDir = encodePiSessionDir(env.sessionsDir, cwd);
	await mkdir(mainDir, { recursive: true });
	const mainFile = join(mainDir, "http-main.jsonl");
	const mainHeader = piHeader("pi-main-http", cwd);
	const mainEntries = [
		piMessage("u1", null, "user", [textBlock("HTTP 主会话 数据库归档 needle")], 0),
		piMessage("a1", "u1", "assistant", [textBlock("主枝回答")], 1),
		piMessage("u2", "a1", "user", [textBlock("主枝继续")], 10),
		piMessage("a2", "u2", "assistant", [textBlock("主枝最终")], 11),
		piMessage("s1", "a1", "user", [textBlock("侧枝入口")], 2),
		piMessage("s2", "s1", "assistant", [textBlock("侧枝回答")], 3),
		{ type: "session_info", id: "si-http", parentId: null, timestamp: isoAt(12), name: "HTTP 主会话" },
	];
	await writePi(mainFile, mainHeader, mainEntries);
	const mainBuffer = await readFile(mainFile);
	const agy = await writeUniversal(env.universalDir, "agy", "conv-agy-http", {
		title: "agy 归档会话",
		driverSessionId: "driver-agy-http",
	});
	const sub = await writeUniversal(env.universalDir, "claude", "conv-sub-http", {
		title: "持久化子代理",
		isSubagent: true,
		subagentType: "explore",
		subagentPrompt: "调研归档设计",
		subagentParentId: "pi-main-http",
		driverSessionId: "driver-sub-http",
		cwd,
	});
	await writeSubagentRun(env.subagentRunsDir, "run_http", mainFile, cwd);
	await age(mainFile);
	await age(agy.filePath);
	await age(sub.filePath);

	await env.activate();
	// 真实宿主里 host.cwd 就是当前项目；/active 不带 cwd 时按它收窄范围。
	env.host.cwd = cwd;

	const meta = await call(env, "GET", "/api/v1/meta");
	assert.equal(meta.ok, true);
	assert.equal(meta.meta.stats.vaultCount, 0);
	assert.equal(meta.meta.protectionMode, "manual");
	assert.equal(meta.meta.shadow.enabled, false);

	const otherCwdFile = join(env.sessionsDir, "http-other.jsonl");
	await writePi(otherCwdFile, piHeader("pi-other-http", "C:\\work\\other"), [
		piMessage("o1", null, "user", [textBlock("另一个项目的会话")], 0),
	]);
	await age(otherCwdFile);
	const scopedDefault = await call(env, "GET", "/api/v1/active");
	assert.equal(scopedDefault.scopeCwd, cwd);
	assert.equal(scopedDefault.items.some((item) => item.sessionId === "pi-other-http"), false);
	const scopedAll = await call(env, "GET", "/api/v1/active", { query: { cwd: "all" } });
	assert.equal(scopedAll.scopeCwd, "all");
	assert.equal(scopedAll.items.some((item) => item.sessionId === "pi-other-http"), true);

	env.conversations = [{ id: "pi-main-http", isStreaming: true }];
	const activeRunning = await call(env, "GET", "/api/v1/active");
	assert.equal(activeRunning.ok, true);
	const activeMain = activeRunning.items.find((item) => item.sessionId === "pi-main-http");
	assert.ok(activeMain);
	assert.equal(activeMain.isRunning, true);
	assert.equal(activeMain.path, mainFile);
	env.conversations = [];

	const archived = await call(env, "POST", "/api/v1/archive", {
		body: {
			targets: [{ pathOrId: mainFile }, { pathOrId: "conv-agy-http", engine: "agy" }],
			includeSubagents: true,
		},
	});
	assert.equal(archived.ok, true, JSON.stringify(archived));
	assert.equal(archived.archivedCount, 2);
	assert.equal(archived.results[0].archivedSubagents.length, 1);
	await assert.rejects(stat(mainFile));
	await assert.rejects(stat(agy.filePath));
	await assert.rejects(stat(sub.filePath));

	const again = await call(env, "POST", "/api/v1/archive", {
		body: { targets: [{ pathOrId: "conv-agy-http", engine: "agy" }, { pathOrId: mainFile }] },
	});
	assert.equal(again.ok, true, JSON.stringify(again));
	assert.equal(again.archivedCount, 0);
	assert.equal(again.code, "already-archived");
	assert.equal(again.alreadyArchived.length, 2);
	assert.deepEqual(new Set(again.alreadyArchived.map((item) => item.id)), new Set([archived.archived[0].id, archived.archived[1].id]));
	assert.equal(again.errors.length, 0);

	const listed = await call(env, "GET", "/api/v1/items", { query: { bucket: "vault" } });
	assert.equal(listed.ok, true);
	assert.equal(listed.total, 3);
	assert.equal(listed.items.length, 3);
	const mainItem = listed.items.find((item) => item.title === "HTTP 主会话");
	const agyItem = listed.items.find((item) => item.engine === "agy");
	const subItem = listed.items.find((item) => item.role === "subagent");
	assert.ok(mainItem && agyItem && subItem);
	assert.equal(mainItem.branchCount, 2);
	assert.equal(mainItem.subagentRunsCount, 1);
	assert.equal(subItem.parentArchiveId, mainItem.id);

	const searched = await call(env, "GET", "/api/v1/items", {
		query: { bucket: "vault", q: "数据库归档" },
	});
	assert.equal(searched.ok, true);
	assert.ok(searched.total >= 1);
	assert.ok(searched.items.some((item) => item.id === mainItem.id));

	const detail = await call(env, "GET", `/api/v1/items/${encodeURIComponent(mainItem.id)}`);
	assert.equal(detail.ok, true);
	assert.equal(detail.item.id, mainItem.id);
	assert.equal(detail.branches.length, 2);
	assert.ok(detail.turns.length >= 5);
	assert.equal(detail.subagentRuns.length, 1);
	assert.equal(detail.subagentRuns[0].runId, "run_http");
	assert.equal(detail.linkedSubagents.length, 1);

	const updated = await call(env, "POST", `/api/v1/items/${encodeURIComponent(mainItem.id)}/meta`, {
		body: { title: "改名后的会话", tags: ["测试", "归档"], note: "用户备注" },
	});
	assert.equal(updated.ok, true);
	assert.equal(updated.item.title, "改名后的会话");
	assert.deepEqual(updated.item.tags, ["测试", "归档"]);
	assert.equal(updated.item.summary, "用户备注");

	const markdown = await call(env, "GET", `/api/v1/items/${encodeURIComponent(mainItem.id)}/export`, {
		query: { format: "md" },
	});
	assert.match(String(markdown.headers["content-type"]), /text\/markdown/);
	assert.match(String(markdown.headers["content-disposition"]), /filename\*=UTF-8''/);
	assert.match(String(markdown.body), /改名后的会话/);
	assert.match(String(markdown.body), /## 附：历史侧枝/);

	const raw = await call(env, "GET", `/api/v1/items/${encodeURIComponent(mainItem.id)}/export`, {
		query: { format: "raw" },
	});
	assert.deepEqual(raw.body, mainBuffer);

	const run = await call(
		env,
		"GET",
		`/api/v1/items/${encodeURIComponent(mainItem.id)}/subagent/run_http`,
	);
	assert.equal(run.ok, true);
	assert.equal(run.run.title, "HTTP 子代理运行");
	assert.equal(run.run.prompt, "调研归档设计");
	assert.equal(run.run.output, "调研完成");
	assert.equal(run.run.events.length, 2);

	const rebuilt = await call(env, "POST", "/api/v1/rebuild", { body: {} });
	assert.equal(rebuilt.ok, true, JSON.stringify(rebuilt.errors));
	assert.ok(rebuilt.archives >= 3);
	const afterRebuild = await call(env, "GET", "/api/v1/items", { query: { bucket: "vault" } });
	assert.equal(afterRebuild.total, 3);

	const restored = await call(env, "POST", "/api/v1/restore", {
		body: { archiveId: mainItem.id, conflictPolicy: "rename", restoreSubagents: true },
	});
	assert.equal(restored.ok, true, JSON.stringify(restored));
	assert.deepEqual(await readFile(mainFile), mainBuffer);
	assert.equal(restored.restoredSubagents.length, 1);

	const purged = await call(env, "POST", "/api/v1/purge", { body: { archiveIds: [agyItem.id] } });
	assert.equal(purged.ok, true);
	assert.equal(purged.purgedCount, 1);
	const remaining = await call(env, "GET", "/api/v1/items", { query: { bucket: "vault" } });
	assert.equal(remaining.total, 1);
	assert.equal(remaining.items[0].role, "subagent");

	const badgeCalls = env.host.calls.filter(
		(call) => call.method === "ui.update" && call.args[0] === "session-vault-badge",
	);
	assert.ok(badgeCalls.some((call) => call.args[1].badge === "3"));
	assert.ok(env.host.calls.some((call) => call.method === "broadcast"));
	assert.ok(env.host.calls.some((call) => call.method === "notify"));
});

test("agent tools search and read Chinese/English, scopes, branches and subagent snapshots", async (t) => {
	const env = await makeEnv(t);
	const cwdMain = "C:\\work\\agent-main";
	const cwdOther = "C:\\work\\agent-other";
	const mainFile = join(env.sessionsDir, "agent-main.jsonl");
	await writePi(mainFile, piHeader("pi-agent-main", cwdMain), [
		piMessage("u1", null, "user", [textBlock("数据库归档 needle 共享词 主枝开场")], 0),
		piMessage("a1", "u1", "assistant", [textBlock("主枝回答")], 1),
		piMessage("u2", "a1", "user", [textBlock("主枝继续")], 10),
		piMessage("a2", "u2", "assistant", [textBlock("主枝最终")], 11),
		piMessage("s1", "a1", "user", [textBlock("侧枝入口")], 2),
		piMessage("s2", "s1", "assistant", [textBlock("侧枝命中 needle 共享词")], 3),
		{ type: "session_info", id: "si-agent", parentId: null, timestamp: isoAt(12), name: "工具主会话" },
	]);
	const otherFile = join(env.sessionsDir, "agent-other.jsonl");
	await writePi(otherFile, piHeader("pi-agent-other", cwdOther), [
		piMessage("ou1", null, "user", [textBlock("English haystack sharedword project other")], 0),
		piMessage("oa1", "ou1", "assistant", [textBlock("English answer")], 1),
	]);
	const sub = await writeUniversal(env.universalDir, "claude", "conv-agent-sub", {
		title: "工具子代理",
		isSubagent: true,
		subagentParentId: "pi-agent-main",
		cwd: cwdMain,
		messages: [
			{ id: "su1", role: "user", content: [textBlock("子代理 共享词 evidence")], timestamp: BASE_ISO + 1000 },
			{ id: "sa1", role: "assistant", content: [textBlock("子代理输出")], timestamp: BASE_ISO + 2000 },
		],
	});
	await writeSubagentRun(env.subagentRunsDir, "run_agent", mainFile, cwdMain, { title: "工具子代理运行" });
	await age(mainFile);
	await age(otherFile);
	await age(sub.filePath);
	await env.activate();

	const archived = await call(env, "POST", "/api/v1/archive", {
		body: { targets: [{ pathOrId: mainFile }, { pathOrId: otherFile }], includeSubagents: true },
	});
	assert.equal(archived.ok, true, JSON.stringify(archived));
	const listed = await call(env, "GET", "/api/v1/items", { query: { bucket: "vault", limit: 50 } });
	const mainItem = listed.items.find((item) => item.title === "工具主会话");
	const otherItem = listed.items.find((item) => item.engine === "pi" && item.cwd === cwdOther);
	assert.ok(mainItem && otherItem);

	const searchTool = env.host.mock.agentTools.find((tool) => tool.name === "archive_search");
	const readTool = env.host.mock.agentTools.find((tool) => tool.name === "archive_read");
	assert.ok(searchTool && readTool);

	const chinese = await searchTool.execute("t1", { query: "数据库归档" });
	const chinesePayload = JSON.parse(chinese.content[0].text);
	assert.equal(chinesePayload.ok, true);
	assert.equal(chinesePayload.items[0].archiveId, mainItem.id);

	const english = await searchTool.execute("t2", { query: "haystack" });
	const englishPayload = JSON.parse(english.content[0].text);
	assert.equal(englishPayload.ok, true);
	assert.equal(englishPayload.items[0].archiveId, otherItem.id);

	const scoped = await searchTool.execute("t3", { query: "needle", cwd: cwdMain, scope: "project" });
	const scopedPayload = JSON.parse(scoped.content[0].text);
	assert.equal(scopedPayload.ok, true);
	assert.ok(scopedPayload.items.length >= 1);
	for (const item of scopedPayload.items) assert.equal(item.cwd, cwdMain);

	const weighted = await searchTool.execute("t4", { query: "共享词" });
	const weightedPayload = JSON.parse(weighted.content[0].text);
	assert.equal(weightedPayload.ok, true);
	assert.ok(weightedPayload.items.length >= 2);
	assert.equal(weightedPayload.items[0].role, "main");
	assert.equal(weightedPayload.items[0].archiveId, mainItem.id);

	const noSubs = await searchTool.execute("t5", { query: "共享词", includeSubagents: "none" });
	const noSubsPayload = JSON.parse(noSubs.content[0].text);
	assert.ok(noSubsPayload.items.every((item) => item.role !== "subagent"));

	const summary = await readTool.execute("r1", { archiveId: mainItem.id, mode: "summary" });
	const summaryPayload = JSON.parse(summary.content[0].text);
	assert.equal(summaryPayload.ok, true);
	assert.equal(summaryPayload.mode, "summary");
	assert.equal(summaryPayload.branches.length, 2);
	assert.equal(summaryPayload.subagentRuns.length, 1);
	assert.ok(summaryPayload.firstTurns.length > 0);
	assert.ok(summaryPayload.lastTurns.length > 0);

	const turns = await readTool.execute("r2", { archiveId: mainItem.id, mode: "turns", limit: 2 });
	const turnsPayload = JSON.parse(turns.content[0].text);
	assert.equal(turnsPayload.mode, "turns");
	assert.equal(turnsPayload.turns.length, 2);
	assert.ok(turnsPayload.totalTurns > 2);
	assert.equal(turnsPayload.hasMore, true);

	const around = await readTool.execute("r3", { archiveId: mainItem.id, mode: "around_match", query: "needle" });
	const aroundPayload = JSON.parse(around.content[0].text);
	assert.equal(aroundPayload.matched, true);
	assert.ok(aroundPayload.turns.some((turn) => String(turn.text).includes("needle")));

	const sideBranch = summaryPayload.branches.find((branch) => !branch.isMain);
	assert.ok(sideBranch && sideBranch.leafId !== "main");
	const sideTurns = await readTool.execute("r4", {
		archiveId: mainItem.id,
		mode: "turns",
		branchId: sideBranch.leafId,
		limit: 50,
	});
	const sidePayload = JSON.parse(sideTurns.content[0].text);
	assert.ok(sidePayload.turns.length > 0);
	assert.ok(sidePayload.turns.every((turn) => turn.branchId === sideBranch.leafId));

	const run = await readTool.execute("r5", { archiveId: mainItem.id, subagentRunId: "run_agent" });
	const runPayload = JSON.parse(run.content[0].text);
	assert.equal(runPayload.ok, true);
	assert.equal(runPayload.mode, "subagent_run");
	assert.equal(runPayload.status.title, "工具子代理运行");
	assert.equal(runPayload.prompt, "调研归档设计");
	assert.equal(runPayload.events.length, 2);

	const missing = await readTool.execute("r6", { archiveId: "missing-id" });
	assert.equal(JSON.parse(missing.content[0].text).ok, false);
});

test("rules default disabled, dry-run protects pinned/running, run archives, then upsert/delete", async (t) => {
	const env = await makeEnv(t);
	const cwd = "C:\\work\\rules";
	const pinnedFile = join(env.sessionsDir, "rule-pinned.jsonl");
	await writePi(pinnedFile, piHeader("pi-rule-pinned", cwd, { pinned: true }), [
		piMessage("pu1", null, "user", [textBlock("置顶会话")], 0),
		piMessage("pa1", "pu1", "assistant", [textBlock("置顶回答")], 1),
	]);
	const runningFile = join(env.sessionsDir, "rule-running.jsonl");
	await writePi(runningFile, piHeader("pi-rule-running", cwd), [
		piMessage("ru1", null, "user", [textBlock("运行中会话")], 0),
		piMessage("ra1", "ru1", "assistant", [textBlock("运行中回答")], 1),
	]);
	const normalFile = join(env.sessionsDir, "rule-normal.jsonl");
	await writePi(normalFile, piHeader("pi-rule-normal", cwd), [
		piMessage("nu1", null, "user", [textBlock("规则普通会话")], 0),
		piMessage("na1", "nu1", "assistant", [textBlock("普通回答")], 1),
	]);
	await age(pinnedFile);
	await age(runningFile);
	await age(normalFile);
	env.conversations = [{ id: "pi-rule-running", isStreaming: true }];
	await env.activate();

	const defaults = await call(env, "GET", "/api/v1/rules");
	assert.equal(defaults.ok, true);
	assert.equal(defaults.rules.length, 3);
	for (const rule of defaults.rules) assert.equal(rule.enabled, false);

	const preview = await call(env, "POST", "/api/v1/rules", {
		body: { action: "preview", ruleId: "old-unpinned" },
	});
	assert.equal(preview.ok, true);
	assert.equal(preview.matchedCount, 1);
	assert.equal(preview.items[0].path, normalFile);
	assert.equal(preview.skippedRunning, 1);

	const run = await call(env, "POST", "/api/v1/rules", {
		body: { action: "run", ruleId: "old-unpinned" },
	});
	assert.equal(run.ok, true, JSON.stringify(run));
	assert.equal(run.archivedCount, 1);
	assert.equal(run.skippedRunning, 1);
	await assert.rejects(stat(normalFile));
	assert.ok(await stat(pinnedFile));
	assert.ok(await stat(runningFile));

	const afterRun = await call(env, "GET", "/api/v1/rules");
	const oldRule = afterRun.rules.find((rule) => rule.id === "old-unpinned");
	assert.equal(oldRule.lastArchivedCount, 1);
	assert.ok(oldRule.lastRunAt > 0);

	const keepCwd = "C:\\work\\rules-keep";
	const keepOld = join(env.sessionsDir, "rule-keep-old.jsonl");
	await writePi(keepOld, piHeader("pi-keep-old", keepCwd), [
		piMessage("ku1", null, "user", [textBlock("保留最新 旧会话")], 0),
		piMessage("ka1", "ku1", "assistant", [textBlock("旧回答")], 1),
	]);
	const keepNew = join(env.sessionsDir, "rule-keep-new.jsonl");
	await writePi(keepNew, piHeader("pi-keep-new", keepCwd), [
		piMessage("knu1", null, "user", [textBlock("保留最新 新会话")], 100),
		piMessage("kna1", "knu1", "assistant", [textBlock("新回答")], 101),
	]);
	await age(keepOld);
	await age(keepNew);
	const keepPreview = await call(env, "POST", "/api/v1/rules", {
		body: {
			action: "preview",
			rule: {
				id: "keep-latest-test",
				name: "保留最新一条",
				enabled: false,
				scopeCwd: keepCwd,
				engines: ["*"],
				targetRole: "all",
				olderThanDays: 0,
				maxMessages: null,
				keepLatestPerProject: 1,
				skipPinned: true,
				includeSubagents: false,
			},
		},
	});
	assert.equal(keepPreview.ok, true);
	assert.equal(keepPreview.matchedCount, 1);
	assert.equal(keepPreview.items[0].path, keepOld);

	const upserted = await call(env, "POST", "/api/v1/rules", {
		body: {
			action: "upsert",
			rule: {
				id: "custom-rule",
				name: "自定义规则",
				enabled: false,
				scopeCwd: "*",
				engines: ["pi"],
				targetRole: "main",
				olderThanDays: 90,
				maxMessages: 5,
				keepLatestPerProject: 1,
				skipPinned: true,
				includeSubagents: false,
			},
		},
	});
	assert.equal(upserted.ok, true);
	assert.equal(upserted.rule.id, "custom-rule");
	assert.deepEqual(upserted.rule.engines, ["pi"]);
	assert.equal(upserted.rule.maxMessages, 5);

	const afterUpsert = await call(env, "GET", "/api/v1/rules");
	assert.equal(afterUpsert.rules.length, 4);
	const deleted = await call(env, "POST", "/api/v1/rules", {
		body: { action: "delete", ruleId: "custom-rule" },
	});
	assert.equal(deleted.ok, true);
	assert.equal(deleted.deleted, true);
	const afterDelete = await call(env, "GET", "/api/v1/rules");
	assert.equal(afterDelete.rules.length, 3);
});

test("shadow protection hard-links, captures accidental unlink into Trash and restores exactly", async (t) => {
	const env = await makeEnv(t, { protectionMode: "shadow", trashRetentionDays: 30, shadowMaxMb: 500 });
	const cwd = "C:\\work\\shadow";
	const file = join(env.sessionsDir, "shadow-main.jsonl");
	await writePi(file, piHeader("pi-shadow-main", cwd), [
		piMessage("su1", null, "user", [textBlock("影子保护 误删测试")], 0),
		piMessage("sa1", "su1", "assistant", [textBlock("影子回答")], 1),
	]);
	const original = await readFile(file);
	await age(file);
	await env.activate();

	const synced = await call(env, "POST", "/api/v1/shadow", { body: { action: "sync" } });
	assert.equal(synced.ok, true);
	assert.equal(synced.enabled, true);
	assert.ok(synced.linked >= 1);
	const shadowFiles = await readdir(join(env.vaultDir, "shadow"));
	assert.ok(shadowFiles.length >= 1);
	const originalStat = await stat(file);
	const shadowStat = await stat(join(env.vaultDir, "shadow", shadowFiles[0]));
	assert.equal(shadowStat.ino, originalStat.ino, "同盘应使用硬链接（inode 相同）");

	await unlink(file);
	const captured = await call(env, "POST", "/api/v1/shadow", { body: { action: "sync" } });
	assert.equal(captured.ok, true);
	assert.ok(captured.captured >= 1, JSON.stringify(captured));

	const trash = await call(env, "GET", "/api/v1/items", { query: { bucket: "trash" } });
	assert.equal(trash.ok, true);
	assert.equal(trash.total, 1);
	const trashItem = trash.items[0];
	assert.equal(trashItem.reason, "shadow_deleted");
	assert.ok(trashItem.expiresAt > Date.now());

	const restored = await call(env, "POST", "/api/v1/restore", { body: { archiveId: trashItem.id } });
	assert.equal(restored.ok, true, JSON.stringify(restored));
	assert.equal(restored.restoredPath, file);
	assert.deepEqual(await readFile(file), original);
	const emptyTrash = await call(env, "GET", "/api/v1/items", { query: { bucket: "trash" } });
	assert.equal(emptyTrash.total, 0);

	// A normal plugin archive must never be mistaken for an accidental deletion.
	const secondFile = join(env.sessionsDir, "shadow-archived.jsonl");
	await writePi(secondFile, piHeader("pi-shadow-archived", cwd), [
		piMessage("tu1", null, "user", [textBlock("主动归档不应进回收站")], 0),
		piMessage("ta1", "tu1", "assistant", [textBlock("主动归档回答")], 1),
	]);
	await age(secondFile);
	const resynced = await call(env, "POST", "/api/v1/shadow", { body: { action: "sync" } });
	assert.equal(resynced.ok, true);
	assert.ok(resynced.tracked >= 1);

	const archived = await call(env, "POST", "/api/v1/archive", { body: { targets: [{ pathOrId: secondFile }] } });
	assert.equal(archived.ok, true, JSON.stringify(archived));
	const afterArchiveSync = await call(env, "POST", "/api/v1/shadow", { body: { action: "sync" } });
	assert.equal(afterArchiveSync.ok, true);
	assert.equal(afterArchiveSync.captured, 0);
	const trashAfter = await call(env, "GET", "/api/v1/items", { query: { bucket: "trash" } });
	assert.equal(trashAfter.total, 0);
	const vaultAfter = await call(env, "GET", "/api/v1/items", { query: { bucket: "vault" } });
	assert.equal(vaultAfter.total, 1);
	assert.equal(vaultAfter.items[0].reason, "manual");

	const swept = await call(env, "POST", "/api/v1/shadow", { body: { action: "sweep" } });
	assert.equal(swept.ok, true);
	assert.ok(swept.quotaBytes >= 1024 * 1024);
	const vaultStill = await call(env, "GET", "/api/v1/items", { query: { bucket: "vault" } });
	assert.equal(vaultStill.total, 1);
});

test("unwritable store degrades every route to HTTP 200 {ok:false,code:'no-store'}", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "sa-degraded-"));
	const blocker = join(root, "blocker");
	await writeFile(blocker, "not-a-directory", "utf8");
	const host = createMockHost({
		dataDir: join(blocker, "data"),
		cwd: root,
		settings: {
			sessionsDir: join(root, "sessions"),
			vaultDir: join(root, "vault"),
			protectionMode: "manual",
		},
	});
	const env = { host };
	t.after(async () => {
		try {
			await plugin.deactivate();
		} catch {}
		await rm(root, { recursive: true, force: true });
	});
	await plugin.activate(host);

	const meta = await call(env, "GET", "/api/v1/meta");
	assert.equal(meta.ok, false);
	assert.equal(meta.code, "no-store");
	assert.equal(meta.error.length > 0, true);

	for (const [method, path, body] of [
		["GET", "/api/v1/active", undefined],
		["GET", "/api/v1/items", undefined],
		["GET", "/api/v1/rules", undefined],
		["POST", "/api/v1/archive", { targets: [{ pathOrId: "x" }] }],
		["POST", "/api/v1/restore/preflight", { archiveId: "x" }],
		["POST", "/api/v1/restore", { archiveId: "x" }],
		["POST", "/api/v1/purge", { archiveIds: ["x"] }],
		["POST", "/api/v1/rebuild", {}],
		["POST", "/api/v1/shadow", { action: "status" }],
	]) {
		const payload = await call(env, method, path, { body });
		assert.equal(payload.ok, false, `${method} ${path}`);
		assert.equal(payload.code, "no-store", `${method} ${path}`);
	}

	const search = host.mock.agentTools.find((tool) => tool.name === "archive_search");
	const toolPayload = JSON.parse((await search.execute("t", { query: "x" })).content[0].text);
	assert.equal(toolPayload.ok, false);
	assert.equal(toolPayload.code, "no-store");

	await plugin.deactivate();
});

test("restore preflight, cwd guards and cross-directory migration over HTTP", async (t) => {
	const env = await makeEnv(t);
	const dirA = join(env.root, "http-project-a");
	const dirB = join(env.root, "http-project-b");
	await mkdir(dirA, { recursive: true });
	const file = join(env.sessionsDir, "http-migrate.jsonl");
	await writePi(file, piHeader("pi-http-migrate", dirA), [
		piMessage("hu1", null, "user", [textBlock("HTTP 迁移会话")], 0),
		piMessage("ha1", "hu1", "assistant", [textBlock("HTTP 迁移回答")], 1),
	]);
	await age(file);
	await env.activate();

	const archived = await call(env, "POST", "/api/v1/archive", {
		body: { targets: [{ pathOrId: file }], includeSubagents: false },
	});
	assert.equal(archived.ok, true, JSON.stringify(archived));
	const archiveId = archived.archived[0].id;
	await rm(dirA, { recursive: true, force: true });

	const detail = await call(env, "GET", `/api/v1/items/${encodeURIComponent(archiveId)}`);
	assert.equal(detail.ok, true);
	assert.equal(detail.cwdExists, false);
	assert.equal(detail.item.cwdExists, false);
	assert.equal(detail.currentCwd, env.root);
	assert.ok(Array.isArray(detail.candidateProjects));
	assert.ok(detail.candidateProjects.includes(env.root));

	const meta = await call(env, "GET", "/api/v1/meta");
	assert.equal(meta.currentCwd, env.root);
	assert.deepEqual(meta.candidateProjects, meta.existingProjects);
	assert.ok(meta.candidateProjects.includes(env.root));

	const single = await call(env, "POST", "/api/v1/restore/preflight", { body: { archiveId } });
	assert.equal(single.ok, true);
	assert.equal(single.missingCount, 1);
	assert.equal(single.allCwdExist, false);
	assert.equal(single.currentCwd, env.root);
	assert.ok(Array.isArray(single.candidateProjects));
	assert.equal(single.items.length, 1);
	assert.equal(single.items[0].archiveId, archiveId);
	assert.equal(single.items[0].cwdExists, false);
	assert.equal(single.items[0].originalCwd, dirA);

	const batch = await call(env, "POST", "/api/v1/restore/preflight", { body: { archiveIds: [archiveId] } });
	assert.equal(batch.ok, true);
	assert.equal(batch.missingCount, 1);
	assert.equal(batch.allCwdExist, false);
	assert.equal(batch.items.length, 1);

	const refused = await call(env, "POST", "/api/v1/restore", {
		body: { archiveId, requireExistingCwd: true },
	});
	assert.equal(refused.ok, false);
	assert.equal(refused.code, "cwd-missing");
	assert.ok(await readFile(join(env.vaultDir, archived.archived[0].blobRelPath)));

	const badTarget = await call(env, "POST", "/api/v1/restore", {
		body: { archiveId, targetCwd: join(env.root, "missing-target") },
	});
	assert.equal(badTarget.ok, false);
	assert.equal(badTarget.code, "target-cwd-missing");

	await mkdir(dirB, { recursive: true });
	const migrated = await call(env, "POST", "/api/v1/restore", {
		body: { archiveId, targetCwd: dirB, conflictPolicy: "rename" },
	});
	assert.equal(migrated.ok, true, JSON.stringify(migrated));
	assert.equal(migrated.migrated, true);
	assert.equal(migrated.keptCopy, true);
	assert.equal(migrated.restoredCwd, dirB);
	const migratedFile = join(encodePiSessionDir(env.sessionsDir, dirB), "http-migrate.jsonl");
	assert.equal(migrated.restoredPath, migratedFile);
	const header = JSON.parse((await readFile(migratedFile, "utf8")).split(/\r?\n/)[0]);
	assert.equal(header.cwd, dirB);

	const stillListed = await call(env, "GET", "/api/v1/items", { query: { bucket: "vault" } });
	assert.equal(stillListed.total, 1, "迁移恢复默认保留归档副本");
});

test("shadow setMode toggles protectionMode dynamically and manifest contextmenu has no inverted when guard", async (t) => {
	const manifest = JSON.parse(await readFile(new URL("../manifest.json", import.meta.url), "utf8"));
	const ctxMenu = manifest.ui?.["contextmenu.session"] ?? [];
	assert.equal(ctxMenu.length, 1);
	assert.equal(ctxMenu[0].when, undefined, "keel host inverts !session.isRunning on history rows");

	const env = await makeEnv(t, { protectionMode: "manual" });
	const file = join(env.sessionsDir, "conv-hint.jsonl");
	await writePi(file, piHeader("pi-conv-hint", "C:\\work\\hint"), [
		piMessage("cu1", null, "user", [textBlock("从运行列表右键归档测试")], 0),
		piMessage("ca1", "cu1", "assistant", [textBlock("回答")], 1),
	]);
	await age(file);
	env.host.conversations = {
		list: async () => [{ id: "conv_running_idle", sessionId: "pi-conv-hint", sessionFile: file, isStreaming: false }],
	};
	await env.activate();

	const metaBefore = await call(env, "GET", "/api/v1/meta");
	assert.equal(metaBefore.protectionMode, "manual");
	assert.equal(metaBefore.shadowEnabled, false);

	const switched = await call(env, "POST", "/api/v1/shadow", { body: { action: "setMode", mode: "shadow" } });
	assert.equal(switched.ok, true);
	assert.equal(switched.protectionMode, "shadow");
	assert.equal(switched.shadow.enabled, true);

	const metaAfter = await call(env, "GET", "/api/v1/meta");
	assert.equal(metaAfter.protectionMode, "shadow");
	assert.equal(metaAfter.shadowEnabled, true);

	// Reload plugin and confirm mode override persists
	await plugin.deactivate();
	await env.activate();
	const metaReloaded = await call(env, "GET", "/api/v1/meta");
	assert.equal(metaReloaded.protectionMode, "shadow");

	// Archiving by conversation id resolves to sessionFile
	const archivedByConv = await call(env, "POST", "/api/v1/archive", {
		body: { targets: [{ pathOrId: "conv_running_idle" }] },
	});
	assert.equal(archivedByConv.ok, true, JSON.stringify(archivedByConv));
	assert.equal(archivedByConv.archived[0].originalPath, file);

	const backToManual = await call(env, "POST", "/api/v1/shadow", { body: { action: "setMode", mode: "manual" } });
	assert.equal(backToManual.ok, true);
	assert.equal(backToManual.protectionMode, "manual");
});
