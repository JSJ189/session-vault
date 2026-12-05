import test from "node:test";
import assert from "node:assert/strict";

import { checkPluginImports } from "../sdk/import-check.mjs";
import { DICT, createDict } from "../client/dict.mjs";
import { createApiClient, API_BASE, buildQuery } from "../client/api.mjs";
import { renderReader } from "../client/reader.mjs";
import { formatBytes, formatTime, formatRelTime, debounce } from "../client/dom.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function jsonResponse(payload, status = 200) {
	return {
		ok: status >= 200 && status < 300,
		status,
		json: async () => payload,
	};
}

function createMockFetch(handler = () => jsonResponse({ ok: true })) {
	const calls = [];
	const fn = async (url, init) => {
		calls.push({ url: String(url), init });
		return handler(String(url), init);
	};
	fn.calls = calls;
	return fn;
}

function parse(url) {
	return new URL(url, "http://localhost");
}

// ──────────────────────────────────────────────────────────── 导入边界

test("client 目录导入检查零 error / warning", () => {
	const result = checkPluginImports(process.cwd());
	assert.deepEqual(result.problems, [], JSON.stringify(result.problems, null, 2));
	assert.ok(result.scanned.includes("client/entry.mjs"), "entry.mjs 应被扫描");
	assert.ok(result.scanned.includes("client/api.mjs"), "api.mjs 应被扫描");
	assert.ok(result.scanned.includes("client/reader.mjs"), "reader.mjs 应被扫描");
});

test("client 文件只导入 client/sdk 与同目录模块", () => {
	const result = checkPluginImports(process.cwd());
	for (const problem of result.problems) {
		assert.notEqual(problem.kind, "escapes-client", `${problem.file} 越界导入 ${problem.spec}`);
	}
});

// ──────────────────────────────────────────────────────────── 词典

test("zh / en 词典键集合完全一致", () => {
	const zh = Object.keys(DICT.zh).sort();
	const en = Object.keys(DICT.en).sort();
	assert.deepEqual(zh, en);
	assert.ok(zh.length > 100, `词典词条过少：${zh.length}`);
});

test("词典所有词条都是非空字符串", () => {
	for (const lang of ["zh", "en"]) {
		for (const [key, value] of Object.entries(DICT[lang])) {
			assert.equal(typeof value, "string", `${lang}.${key} 必须是字符串`);
			assert.ok(value.trim().length > 0, `${lang}.${key} 不能为空`);
		}
	}
});

test("createDict 跟随显式 locale", () => {
	const zh = createDict({ locale: "zh-CN" });
	const en = createDict({ locale: "en-US" });
	assert.equal(zh.t("appTitle"), DICT.zh.appTitle);
	assert.equal(en.t("appTitle"), DICT.en.appTitle);
	assert.equal(zh.t("statArchived", { n: 3 }), "已归档 3 条");
	assert.equal(en.t("statArchived", { n: 3 }), "3 archived");
});

// ──────────────────────────────────────────────────────────── API 路径

test("GET 接口路径与查询参数拼装", async () => {
	const fetchImpl = createMockFetch(() => jsonResponse({ ok: true }));
	const client = createApiClient({ fetchImpl });

	await client.getMeta();
	assert.equal(parse(fetchImpl.calls.at(-1).url).pathname, `${API_BASE}/meta`);

	await client.listActive({ cwd: "C:/项目/demo", engine: "pi & co", role: "main" });
	const active = parse(fetchImpl.calls.at(-1).url);
	assert.equal(active.pathname, `${API_BASE}/active`);
	assert.equal(active.searchParams.get("cwd"), "C:/项目/demo");
	assert.equal(active.searchParams.get("engine"), "pi & co");
	assert.equal(active.searchParams.get("role"), "main");

	await client.listItems({ bucket: "vault", q: "你好 世界", limit: 20, offset: 0, empty: "" });
	const items = parse(fetchImpl.calls.at(-1).url);
	assert.equal(items.pathname, `${API_BASE}/items`);
	assert.equal(items.searchParams.get("bucket"), "vault");
	assert.equal(items.searchParams.get("q"), "你好 世界");
	assert.equal(items.searchParams.get("limit"), "20");
	assert.equal(items.searchParams.get("offset"), "0");
	assert.equal(items.searchParams.has("empty"), false);

	await client.getItemDetail("arc_1/2", { branch: "main" });
	const detail = parse(fetchImpl.calls.at(-1).url);
	assert.equal(detail.pathname, `${API_BASE}/items/arc_1%2F2`);
	assert.equal(detail.searchParams.get("branch"), "main");

	await client.getSubagentRun("arc 1", "run/2");
	const run = parse(fetchImpl.calls.at(-1).url);
	assert.equal(run.pathname, `${API_BASE}/items/arc%201/subagent/run%2F2`);

	await client.listRules();
	assert.equal(parse(fetchImpl.calls.at(-1).url).pathname, `${API_BASE}/rules`);
});

test("exportItemUrl 编码 id 与 format", () => {
	const client = createApiClient({ fetchImpl: createMockFetch() });
	assert.equal(client.exportItemUrl("arc/1", "md"), `${API_BASE}/items/arc%2F1/export?format=md`);
	assert.equal(client.exportItemUrl("a b", "raw"), `${API_BASE}/items/a%20b/export?format=raw`);
	const parsed = parse(client.exportItemUrl("x", "md"));
	assert.equal(parsed.searchParams.get("format"), "md");
	assert.equal(client.exportItemUrl("", "md"), "");
});

test("POST 接口路径、方法与 JSON body", async () => {
	const fetchImpl = createMockFetch(() => jsonResponse({ ok: true }));
	const client = createApiClient({ fetchImpl });

	const cases = [
		["archiveSessions", { targets: [{ pathOrId: "/tmp/a.jsonl" }] }, `${API_BASE}/archive`],
		["restoreArchive", { archiveId: "arc_1" }, `${API_BASE}/restore`],
		["purgeArchives", { archiveIds: ["a", "b"] }, `${API_BASE}/purge`],
		["updateItemMeta", { title: "t" }, `${API_BASE}/items/arc_1/meta`, ["arc_1"]],
		["rebuildIndex", {}, `${API_BASE}/rebuild`, [], true],
		["callRulesAction", { action: "preview" }, `${API_BASE}/rules`],
		["callShadowAction", { action: "sync" }, `${API_BASE}/shadow`],
	];

	for (const [method, body, expectedPath, args = [], noBody = false] of cases) {
		await client[method](...(args.length ? [...args, body] : noBody ? [] : [body]));
		const call = fetchImpl.calls.at(-1);
		assert.equal(parse(call.url).pathname, expectedPath, method);
		assert.equal(call.init.method, "POST", method);
		if (noBody) {
			assert.equal(call.init.body, "{}");
		} else {
			assert.equal(call.init.body, JSON.stringify(body), method);
		}
	}
});

test("缺失 id 返回 invalid 而不抛异常", async () => {
	const client = createApiClient({ fetchImpl: createMockFetch() });
	for (const result of [
		await client.getItemDetail(""),
		await client.getSubagentRun(null, "run"),
		await client.updateItemMeta(undefined, { title: "x" }),
	]) {
		assert.equal(result.ok, false);
		assert.equal(result.code, "invalid");
	}
});

// ──────────────────────────────────────────────────────────── API 错误 / 超时

test("业务失败 payload 原样带出 code 且 ok=false", async () => {
	const fetchImpl = createMockFetch(() => jsonResponse({ ok: false, code: "busy", error: "running" }));
	const client = createApiClient({ fetchImpl });
	const result = await client.archiveSessions({ targets: [] });
	assert.equal(result.ok, false);
	assert.equal(result.code, "busy");
	assert.equal(result.error, "running");
});

test("HTTP 非 2xx 转结构化错误", async () => {
	const fetchImpl = createMockFetch(() => jsonResponse({ code: "internal", error: "boom" }, 500));
	const client = createApiClient({ fetchImpl });
	const result = await client.getMeta();
	assert.equal(result.ok, false);
	assert.equal(result.code, "internal");
	assert.equal(result.status, 500);
});

test("网络异常返回 request-failed", async () => {
	const fetchImpl = async () => {
		throw new TypeError("fetch failed");
	};
	const client = createApiClient({ fetchImpl });
	const result = await client.getMeta();
	assert.equal(result.ok, false);
	assert.equal(result.code, "request-failed");
	assert.match(result.error, /fetch failed/);
});

test("超时降级为 code=timeout", async () => {
	const fetchImpl = (_url, init) =>
		new Promise((_resolve, reject) => {
			init.signal.addEventListener("abort", () => {
				const error = new Error("The operation was aborted due to timeout");
				error.name = "TimeoutError";
				reject(error);
			});
		});
	const client = createApiClient({ fetchImpl, timeoutMs: 20 });
	const result = await client.getMeta();
	assert.equal(result.ok, false);
	assert.equal(result.code, "timeout");
});

test("外部 AbortSignal 取消返回 aborted", async () => {
	const fetchImpl = (_url, init) =>
		new Promise((_resolve, reject) => {
			init.signal.addEventListener("abort", () => {
				const error = new Error("aborted");
				error.name = "AbortError";
				reject(error);
			});
		});
	const client = createApiClient({ fetchImpl, timeoutMs: 1000 });
	const controller = new AbortController();
	const promise = client.getMeta(controller.signal);
	controller.abort();
	const result = await promise;
	assert.equal(result.ok, false);
	assert.equal(result.code, "aborted");
});

// ──────────────────────────────────────────────────────────── DOM 工具

test("formatBytes 边界与单位", () => {
	assert.equal(formatBytes(0), "0 B");
	assert.equal(formatBytes(1023), "1023 B");
	assert.equal(formatBytes(1024), "1 KB");
	assert.equal(formatBytes(1536), "1.5 KB");
	assert.equal(formatBytes(1024 * 1024), "1 MB");
	assert.equal(formatBytes(1024 * 1024 * 1.25), "1.3 MB");
	assert.equal(formatBytes(-1), "");
	assert.equal(formatBytes("not-a-number"), "");
});

test("formatTime / formatRelTime 中英文", () => {
	const ts = Date.UTC(2023, 10, 14, 12, 0, 0);
	assert.match(formatTime(ts, "zh"), /2023/);
	assert.match(formatTime(ts, "en"), /2023/);
	assert.equal(formatTime(0, "zh"), "");

	const now = Date.now();
	assert.equal(formatRelTime(now - 5000, "zh", now), "刚刚");
	assert.equal(formatRelTime(now - 5000, "en", now), "just now");
	assert.equal(formatRelTime(now - 2 * 60_000, "zh", now), "2 分钟前");
	assert.equal(formatRelTime(now - 2 * 60_000, "en", now), "2 minutes ago");
	assert.equal(formatRelTime(now - 3 * 60 * 60_000, "zh", now), "3 小时前");
	assert.equal(formatRelTime(now - 30 * 24 * 60 * 60_000, "zh", now), "1 个月前");
	assert.equal(formatRelTime(0, "zh", now), "");
});

test("debounce 合并调用、支持 cancel / flush", async () => {
	const calls = [];
	const fn = debounce((value) => calls.push(value), 25);
	fn(1);
	fn(2);
	fn(3);
	assert.deepEqual(calls, []);
	await sleep(60);
	assert.deepEqual(calls, [3]);

	fn(4);
	fn.cancel();
	await sleep(50);
	assert.deepEqual(calls, [3]);

	fn(5);
	fn.flush();
	assert.deepEqual(calls, [3, 5]);
});

// ──────────────────────────────────────────────────────────── buildQuery

test("buildQuery 跳过空值、连接数组、保留 0", () => {
	const params = buildQuery({ a: "", b: null, c: undefined, d: 0, e: ["x", "y"], f: false });
	assert.equal(params.get("a"), null);
	assert.equal(params.get("b"), null);
	assert.equal(params.get("c"), null);
	assert.equal(params.get("d"), "0");
	assert.equal(params.get("e"), "x,y");
	assert.equal(params.get("f"), "false");
});

// ──────────────────────────────────────────────────────────── 恢复兜底

test("恢复兜底文案键齐全，中文仍使用「试跑预览」", () => {
	const keys = [
		"errCwdMissing",
		"errTargetCwdMissing",
		"errInvalidSession",
		"readerCwdMissingBanner",
		"readerCwdMissingBadge",
		"restoreModalTitle",
		"restoreModalIntro",
		"restoreModeMigrate",
		"restoreModeMigrateDesc",
		"restoreModeOriginal",
		"restoreModeOriginalDesc",
		"restoreModeKeepInVault",
		"restoreModeKeepInVaultDesc",
		"restoreTargetPick",
		"restoreTargetCustom",
		"restoreTargetPlaceholder",
		"restoreTargetCurrent",
		"restoreKeepCopy",
		"restoreUniversalNotice",
		"restoreActionMigrate",
		"restoreActionOriginal",
		"restoreActionClose",
		"toastRestoreMigrated",
		"toastRestoreMigratedMoved",
		"toastRestoreKeptCopy",
	];
	for (const key of keys) {
		assert.equal(typeof DICT.zh[key], "string", `zh.${key}`);
		assert.equal(typeof DICT.en[key], "string", `en.${key}`);
		assert.ok(DICT.zh[key].trim(), `zh.${key} 不得为空`);
		assert.ok(DICT.en[key].trim(), `en.${key} 不得为空`);
	}
	for (const value of Object.values(DICT.zh)) {
		assert.equal(String(value).includes("Dry-run"), false, `中文文案不得出现 Dry-run：${value}`);
	}
	assert.match(DICT.zh.rulesPreview, /试跑预览/);
	assert.match(DICT.zh.restoreModeMigrate, /迁移恢复/);
});

test("preflightRestore 请求路径与 body", async () => {
	const fetchImpl = createMockFetch(() =>
		jsonResponse({ ok: true, items: [], missingCount: 0, allCwdExist: true }),
	);
	const client = createApiClient({ fetchImpl });
	const body = { archiveIds: ["a", "b"] };
	const result = await client.preflightRestore(body);
	assert.equal(result.ok, true);
	assert.equal(result.allCwdExist, true);
	const call = fetchImpl.calls.at(-1);
	assert.equal(parse(call.url).pathname, `${API_BASE}/restore/preflight`);
	assert.equal(call.init.method, "POST");
	assert.equal(call.init.body, JSON.stringify(body));
});

function installDomStub() {
	const previousDocument = globalThis.document;
	const previousNode = globalThis.Node;

	class StubTextNode {
		constructor(text) {
			this.nodeType = 3;
			this.textContent = String(text);
			this.parentNode = null;
			this.isConnected = true;
		}
	}

	class StubElement {
		constructor(tag) {
			this.nodeType = 1;
			this.tagName = String(tag).toUpperCase();
			this.childNodes = [];
			this.attributes = {};
			this.style = {};
			this.listeners = {};
			this._text = "";
			this._value = "";
			this._checked = false;
			this._disabled = false;
			this.parentNode = null;
			this.isConnected = true;
		}
		setAttribute(name, value) {
			this.attributes[String(name)] = String(value);
		}
		getAttribute(name) {
			return this.attributes[String(name)] ?? null;
		}
		addEventListener(type, handler) {
			(this.listeners[type] ??= []).push(handler);
		}
		removeEventListener() {}
		appendChild(child) {
			child.parentNode = this;
			this.childNodes.push(child);
			return child;
		}
		removeChild(child) {
			const index = this.childNodes.indexOf(child);
			if (index >= 0) this.childNodes.splice(index, 1);
			child.parentNode = null;
			return child;
		}
		get firstChild() {
			return this.childNodes[0] ?? null;
		}
		set textContent(value) {
			this._text = String(value);
			this.childNodes = [];
		}
		get textContent() {
			if (this.childNodes.length) return this.childNodes.map((child) => child.textContent).join("");
			return this._text;
		}
		get className() {
			return this.attributes.class ?? "";
		}
		set className(value) {
			this.attributes.class = String(value);
		}
		get classList() {
			const read = () => String(this.attributes.class ?? "").split(/\s+/).filter(Boolean);
			const write = (set) => {
				this.attributes.class = [...set].join(" ");
			};
			return {
				add: (...names) => {
					const set = new Set(read());
					for (const name of names) set.add(name);
					write(set);
				},
				remove: (...names) => {
					const set = new Set(read());
					for (const name of names) set.delete(name);
					write(set);
				},
				toggle: (name, force) => {
					const set = new Set(read());
					const on = force === undefined ? !set.has(name) : Boolean(force);
					if (on) set.add(name);
					else set.delete(name);
					write(set);
					return on;
				},
				contains: (name) => read().includes(name),
			};
		}
		get value() {
			return this._value;
		}
		set value(value) {
			this._value = String(value);
		}
		get checked() {
			return this._checked;
		}
		set checked(value) {
			this._checked = Boolean(value);
		}
		get disabled() {
			return this._disabled;
		}
		set disabled(value) {
			this._disabled = Boolean(value);
		}
	}

	globalThis.Node = StubElement;
	globalThis.document = {
		createElement: (tag) => new StubElement(tag),
		createTextNode: (text) => new StubTextNode(text),
	};
	return () => {
		if (previousDocument === undefined) delete globalThis.document;
		else globalThis.document = previousDocument;
		if (previousNode === undefined) delete globalThis.Node;
		else globalThis.Node = previousNode;
	};
}

test("reader 在 cwdExists=false 时渲染缺失目录角标与提醒横幅", (t) => {
	const restoreDom = installDomStub();
	t.after(restoreDom);
	const container = document.createElement("div");
	const i18n = createDict({ locale: "zh-CN" });
	renderReader(
		container,
		{
			detail: {
				id: "arc_cwd",
				title: "目录缺失会话",
				engine: "pi",
				role: "main",
				cwd: "D:\\projects\\gone",
				messageCount: 1,
				branchCount: 1,
				branches: [{ leafId: "main", isMain: true, messageCount: 1 }],
				turns: [],
				subagentRuns: [],
				cwdExists: false,
			},
			loading: false,
			error: null,
			selectedBranchId: "main",
			search: "",
		},
		{},
		i18n,
	);
	const text = container.textContent;
	assert.ok(text.includes(DICT.zh.readerCwdMissingBadge), text);
	assert.ok(text.includes("原项目目录已不存在"), text);
	assert.ok(text.includes("D:\\projects\\gone"), text);
	const banner = container.childNodes
		.flatMap((child) => child.childNodes ?? [])
		.find((node) => String(node.attributes?.class ?? "").includes("sa-warn-banner"));
	assert.ok(banner, "应渲染 .sa-warn-banner");
});
