import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { rebuildIndexFromVault } from "./vault.mjs";
import { executeRule, runEnabledRules } from "./rules.mjs";

const WORKER_FLAG = "__sessionArchiveWorker";

async function runWorkerJob(data) {
	const payload = data?.payload && typeof data.payload === "object" ? data.payload : {};
	if (data?.task !== "rebuild") throw new Error(`[session-vault] worker 不支持任务：${data?.task}`);
	const { openArchiveStore } = await import("./store.mjs");
	const store = openArchiveStore(payload.paths.dbPath);
	try {
		return await rebuildIndexFromVault({
			paths: payload.paths,
			store,
			settings: payload.settings && typeof payload.settings === "object" ? payload.settings : {},
		});
	} finally {
		try {
			store.close();
		} catch {}
	}
}

if (!isMainThread && workerData && workerData[WORKER_FLAG]) {
	runWorkerJob(workerData)
		.then((result) => parentPort?.postMessage({ ok: true, result }))
		.catch((err) => parentPort?.postMessage({ ok: false, error: err?.stack ?? String(err) }));
}

function yieldToEventLoop() {
	return new Promise((resolve) => setImmediate(resolve));
}

/**
 * Main-thread scheduler for expensive work. Timers are always unref'd so they
 * never keep the host process alive, and every timer/worker is reclaimed by stop().
 */
export function createBackgroundScheduler(ctx) {
	const timers = new Map();
	const workers = new Set();
	let stopped = false;
	let chain = Promise.resolve();

	function clearTimer(name) {
		for (const key of [name, `${name}:run`]) {
			const entry = timers.get(key);
			if (!entry) continue;
			if (entry.kind === "interval") clearInterval(entry.id);
			else clearTimeout(entry.id);
			timers.delete(key);
		}
	}

	function clear(name) {
		if (name === undefined) {
			for (const key of [...timers.keys()]) clearTimer(key.replace(/:run$/, ""));
			timers.clear();
			return;
		}
		clearTimer(name);
	}

	function safeRun(name, fn) {
		if (stopped) return;
		Promise.resolve()
			.then(fn)
			.catch((err) => {
				try {
					ctx?.host?.log?.("warn", `[session-vault] 后台任务 ${name} 失败：${err?.message ?? err}`);
				} catch {}
			});
	}

	function later(name, delayMs, fn) {
		if (stopped) return null;
		clearTimer(name);
		const id = setTimeout(() => {
			timers.delete(name);
			safeRun(name, fn);
		}, Math.max(0, Number(delayMs) || 0));
		id.unref?.();
		timers.set(name, { id, kind: "timeout" });
		return id;
	}

	function every(name, intervalMs, fn, opts) {
		if (stopped) return null;
		clearTimer(name);
		const interval = Math.max(1000, Number(intervalMs) || 60_000);
		const options = opts && typeof opts === "object" ? opts : {};
		if (options.runNow) {
			const id = setTimeout(() => {
				timers.delete(`${name}:run`);
				safeRun(name, fn);
			}, Math.max(0, Number(options.delayMs) || 0));
			id.unref?.();
			timers.set(`${name}:run`, { id, kind: "timeout" });
		}
		const id = setInterval(() => safeRun(name, fn), interval);
		id.unref?.();
		timers.set(name, { id, kind: "interval" });
		return id;
	}

	function enqueue(label, fn) {
		if (stopped) return Promise.reject(new Error("[session-vault] 后台调度器已停止"));
		const run = chain.then(async () => {
			await yieldToEventLoop();
			if (stopped) throw new Error("[session-vault] 后台调度器已停止");
			return fn();
		});
		chain = run.catch(() => {});
		return run;
	}

	async function runSharded(items, handler, options) {
		const list = Array.isArray(items) ? items : [];
		const chunkSize = Math.max(1, Number(options?.chunkSize) || 20);
		const results = [];
		for (let index = 0; index < list.length; index += 1) {
			results.push(await handler(list[index], index));
			if ((index + 1) % chunkSize === 0) await yieldToEventLoop();
		}
		return results;
	}

	async function runTask(kind, payload) {
		const request = payload && typeof payload === "object" ? payload : {};
		if (kind === "rebuild") return enqueue("rebuild", () => rebuildIndexFromVault(ctx));
		if (kind === "rules") return enqueue("rules", () => runEnabledRules(ctx));
		if (kind === "rule") return enqueue("rule", () => executeRule(ctx, request.rule ?? request.ruleId));
		if (kind === "shadow-sync") {
			return enqueue("shadow-sync", () => {
				if (!ctx.shadowManager) return { ok: false, code: "no-shadow", error: "影子管理器未初始化" };
				return ctx.shadowManager.sync();
			});
		}
		if (kind === "shadow-sweep") {
			return enqueue("shadow-sweep", () => {
				if (!ctx.shadowManager) return { ok: false, code: "no-shadow", error: "影子管理器未初始化" };
				return ctx.shadowManager.sweepTrash();
			});
		}
		if (kind === "shadow-status") {
			return enqueue("shadow-status", () => {
				if (!ctx.shadowManager) return { ok: false, code: "no-shadow", error: "影子管理器未初始化" };
				return ctx.shadowManager.status();
			});
		}
		return enqueue(String(kind), async () => {
			if (typeof request.run === "function") return request.run();
			throw new Error(`[session-vault] 未知后台任务：${kind}`);
		});
	}

	async function waitForIdle() {
		await chain;
	}

	function stop() {
		if (stopped) return;
		stopped = true;
		for (const entry of timers.values()) {
			if (entry.kind === "interval") clearInterval(entry.id);
			else clearTimeout(entry.id);
		}
		timers.clear();
		for (const worker of workers) {
			try {
				void worker.terminate();
			} catch {}
		}
		workers.clear();
	}

	return {
		later,
		every,
		clear,
		enqueue,
		runSharded,
		runTask,
		waitForIdle,
		runInWorker: (task, payload, options) =>
			runInWorker(task, payload, {
				...options,
				onWorker: (worker) => workers.add(worker),
				onDone: (worker) => workers.delete(worker),
			}),
		stop,
		get stopped() {
			return stopped;
		},
	};
}

/** Optional worker_threads bridge (used for large index rebuilds). */
export function runInWorker(task, payload, options) {
	const timeoutMs = Math.max(1000, Number(options?.timeoutMs) || 120_000);
	const data = { [WORKER_FLAG]: true, task, payload: payload ?? {} };
	return new Promise((resolve, reject) => {
		let settled = false;
		const worker = new Worker(new URL(import.meta.url), { workerData: data });
		try {
			options?.onWorker?.(worker);
		} catch {}
		const finish = (fn, value) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			try {
				options?.onDone?.(worker);
			} catch {}
			Promise.resolve(worker.terminate()).catch(() => {});
			fn(value);
		};
		const timer = setTimeout(() => finish(reject, new Error(`[session-vault] worker 超时：${task}`)), timeoutMs);
		worker.once("message", (message) => {
			if (message?.ok) finish(resolve, message.result);
			else finish(reject, new Error(message?.error ?? "worker 失败"));
		});
		worker.once("error", (err) => finish(reject, err));
		worker.once("exit", (code) => {
			if (!settled && code !== 0) finish(reject, new Error(`[session-vault] worker 退出码 ${code}`));
		});
	});
}
