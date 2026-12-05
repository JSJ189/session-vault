/**
 * session-vault · HTTP 客户端
 *
 * 对应 docs/CONTRACT.md §五（HTTP API v1）：
 *   GET  /meta
 *   GET  /active
 *   GET  /items
 *   GET  /items/<id>
 *   GET  /items/<id>/export?format=md|raw
 *   GET  /items/<id>/subagent/<runId>
 *   POST /archive
 *   POST /restore/preflight
 *   POST /restore
 *   POST /purge
 *   POST /items/<id>/meta
 *   POST /rebuild
 *   GET  /rules
 *   POST /rules
 *   POST /shadow
 *
 * 所有方法统一返回 `{ ok, ... }`，绝不抛未处理异常；默认 10 秒超时。
 * 浏览器端不导入任何 Node 内置模块；测试可注入 `fetchImpl` 与 `baseUrl`。
 */

export const PLUGIN_ID = "session-vault";
export const API_BASE = `/plugins-api/${PLUGIN_ID}/api/v1`;
export const DEFAULT_TIMEOUT_MS = 10_000;
/** 写操作要读全量会话文件、gzip、校验、可能级联子代理，不能按列表接口的 10s 卡死。 */
export const WRITE_TIMEOUT_MS = 120_000;

function isPlainObject(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isAbortSignal(value) {
	return Boolean(
		value &&
			typeof value === "object" &&
			typeof value.aborted === "boolean" &&
			typeof value.addEventListener === "function",
	);
}

/**
 * 把查询参数对象拼成 `URLSearchParams`：
 *  - 跳过 `null` / `undefined` / 空字符串；
 *  - 数组用逗号连接（服务端按 `*` 路由自行拆分）；
 *  - 布尔与数字转字符串。
 * @param {Record<string, unknown>|URLSearchParams|null|undefined} params
 * @returns {URLSearchParams}
 */
export function buildQuery(params) {
	if (!params) return new URLSearchParams();
	if (params instanceof URLSearchParams) return new URLSearchParams(params);
	const out = new URLSearchParams();
	if (!isPlainObject(params)) return out;
	for (const [key, raw] of Object.entries(params)) {
		if (raw === null || raw === undefined || raw === "") continue;
		if (Array.isArray(raw)) {
			const values = raw.filter((v) => v !== null && v !== undefined && v !== "");
			if (values.length) out.set(key, values.map((v) => String(v)).join(","));
			continue;
		}
		out.set(key, String(raw));
	}
	return out;
}

function joinUrl(base, path, params) {
	const root = String(base ?? "").replace(/\/+$/, "");
	const suffix = String(path ?? "").replace(/^\/+/, "");
	const url = `${root}/${suffix}`;
	const query = buildQuery(params).toString();
	return query ? `${url}?${query}` : url;
}

/** 条目路径中的 id 必须编码，避免 `/` 破坏 `/*` 路由解析。 */
function itemPath(id) {
	if (id === null || id === undefined || String(id) === "") return null;
	return `/items/${encodeURIComponent(String(id))}`;
}

function missingId() {
	return Promise.resolve(errorResult("invalid", "archive id is required"));
}

function errorResult(code, message, extra) {
	return {
		ok: false,
		code: code || "request-failed",
		error: message ? String(message) : undefined,
		...(extra ?? {}),
	};
}

function normalizePayload(payload, res) {
	if (isPlainObject(payload)) {
		return { ...payload, ok: payload.ok !== false };
	}
	return { ok: true, data: payload, status: res?.status ?? 200 };
}

/**
 * 创建 API 客户端。
 * @param {{
 *   baseUrl?: string,
 *   fetchImpl?: typeof fetch,
 *   timeoutMs?: number,
 * }} [options]
 */
export function createApiClient(options = {}) {
	const base = typeof options.baseUrl === "string" && options.baseUrl ? options.baseUrl : API_BASE;
	const timeoutMs = Number.isFinite(Number(options.timeoutMs)) && Number(options.timeoutMs) > 0
		? Number(options.timeoutMs)
		: DEFAULT_TIMEOUT_MS;

	function resolveFetch() {
		return typeof options.fetchImpl === "function" ? options.fetchImpl : globalThis.fetch;
	}

	function combinedSignal(signal, timeoutOverride) {
		const budget =
			Number.isFinite(Number(timeoutOverride)) && Number(timeoutOverride) > 0 ? Number(timeoutOverride) : timeoutMs;
		const external = isAbortSignal(signal) ? signal : null;
		if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
			const timeoutSignal = AbortSignal.timeout(budget);
			if (external && typeof AbortSignal.any === "function") {
				return { signal: AbortSignal.any([timeoutSignal, external]), timeoutSignal, external };
			}
			return { signal: timeoutSignal, timeoutSignal, external };
		}
		const controller = new AbortController();
		const timer = setTimeout(() => {
			try {
				controller.abort(new Error("timeout"));
			} catch {
				controller.abort();
			}
		}, timeoutMs);
		if (external) {			if (external.aborted) controller.abort();
			else {
				try {
					external.addEventListener("abort", () => controller.abort(), { once: true });
				} catch {
					/* 老环境不支持 options 参数 */
				}
			}
		}
		return { signal: controller.signal, timer, external };
	}

	function clearTimer(ctx) {
		if (ctx?.timer) clearTimeout(ctx.timer);
	}

	function classify(err, ctx) {
		const name = String(err?.name ?? "");
		if (name === "TimeoutError" || ctx?.timeoutSignal?.aborted) {
			return errorResult("timeout", err?.message ?? "request timed out");
		}
		if (name === "AbortError" || ctx?.external?.aborted) {
			return errorResult("aborted", err?.message ?? "request aborted");
		}
		return errorResult("request-failed", err?.message ?? String(err ?? "request failed"));
	}

	async function request(method, path, opts = {}) {
		const fetchImpl = resolveFetch();
		if (typeof fetchImpl !== "function") {
			return errorResult("request-failed", "fetch is unavailable in this environment");
		}
		const url = joinUrl(base, path, opts.params);
		const ctx = combinedSignal(opts.signal, opts.timeoutMs);
		const init = {
			method,
			headers: { Accept: "application/json" },
			signal: ctx.signal,
			cache: "no-store",
		};
		try {
			if (opts.body !== undefined) {
				init.headers["Content-Type"] = "application/json";
				init.body = JSON.stringify(opts.body ?? {});
			}
			const res = await fetchImpl(url, init);
			let payload = null;
			if (res && typeof res.json === "function") {
				try {
					payload = await res.json();
				} catch {
					payload = null;
				}
			}
			if (res && res.ok === false) {
				const code = isPlainObject(payload) && typeof payload.code === "string" ? payload.code : `http-${res.status ?? "error"}`;
				const detail = isPlainObject(payload) && (payload.error || payload.message);
				return errorResult(code, detail || `HTTP ${res.status ?? "error"}`, {
					status: res.status ?? null,
					payload,
				});
			}
			if (payload === null) {
				return { ok: true, status: res?.status ?? 200 };
			}
			return normalizePayload(payload, res);
		} catch (err) {
			return classify(err, ctx);
		} finally {
			clearTimer(ctx);
		}
	}

	function get(path, params, signal) {
		return request("GET", path, { params, signal });
	}

	function post(path, body, signal, opts = {}) {
		return request("POST", path, { body: body ?? {}, signal, timeoutMs: opts.timeoutMs });
	}

	return {
		baseUrl: base,
		timeoutMs,

		getMeta(signal) {
			return get("/meta", null, signal);
		},
		listActive(params, signal) {
			if (isAbortSignal(params) && signal === undefined) {
				signal = params;
				params = null;
			}
			return get("/active", params, signal);
		},
		listItems(params, signal) {
			if (isAbortSignal(params) && signal === undefined) {
				signal = params;
				params = null;
			}
			return get("/items", params, signal);
		},
		getItemDetail(id, params, signal) {
			if (isAbortSignal(params) && signal === undefined) {
				signal = params;
				params = null;
			}
			const path = itemPath(id);
			return path ? get(path, params, signal) : missingId();
		},
		getSubagentRun(id, runId, signal) {
			const path = itemPath(id);
			return path ? get(`${path}/subagent/${encodeURIComponent(String(runId ?? ""))}`, null, signal) : missingId();
		},
		exportItemUrl(id, format = "md") {
			const path = itemPath(id);
			return path ? joinUrl(base, `${path}/export`, { format: format || "md" }) : "";
		},
		archiveSessions(body, signal) {
			return post("/archive", body, signal, { timeoutMs: WRITE_TIMEOUT_MS });
		},
		restoreArchive(body, signal) {
			return post("/restore", body, signal, { timeoutMs: WRITE_TIMEOUT_MS });
		},
		preflightRestore(body, signal) {
			return post("/restore/preflight", body, signal, { timeoutMs: WRITE_TIMEOUT_MS });
		},
		purgeArchives(body, signal) {
			return post("/purge", body, signal, { timeoutMs: WRITE_TIMEOUT_MS });
		},
		updateItemMeta(id, body, signal) {
			const path = itemPath(id);
			return path ? post(`${path}/meta`, body, signal) : missingId();
		},
		rebuildIndex(signal) {
			return post("/rebuild", {}, signal, { timeoutMs: WRITE_TIMEOUT_MS });
		},
		listRules(signal) {
			return get("/rules", null, signal);
		},
		callRulesAction(body, signal) {
			return post("/rules", body, signal);
		},
		callShadowAction(body, signal) {
			return post("/shadow", body, signal);
		},
	};
}

/** 默认客户端（浏览器运行时使用全局 fetch）。 */
export const api = createApiClient();

export const getMeta = (signal) => api.getMeta(signal);
export const listActive = (params, signal) => api.listActive(params, signal);
export const listItems = (params, signal) => api.listItems(params, signal);
export const getItemDetail = (id, params, signal) => api.getItemDetail(id, params, signal);
export const getSubagentRun = (id, runId, signal) => api.getSubagentRun(id, runId, signal);
export const exportItemUrl = (id, format) => api.exportItemUrl(id, format);
export const archiveSessions = (body, signal) => api.archiveSessions(body, signal);
export const restoreArchive = (body, signal) => api.restoreArchive(body, signal);
export const preflightRestore = (body, signal) => api.preflightRestore(body, signal);
export const purgeArchives = (body, signal) => api.purgeArchives(body, signal);
export const updateItemMeta = (id, body, signal) => api.updateItemMeta(id, body, signal);
export const rebuildIndex = (signal) => api.rebuildIndex(signal);
export const listRules = (signal) => api.listRules(signal);
export const callRulesAction = (body, signal) => api.callRulesAction(body, signal);
export const callShadowAction = (body, signal) => api.callShadowAction(body, signal);
