import { normalizePathKey } from "../paths.mjs";

/**
 * 列表视图（/active、规则试跑、子代理级联）只需要会话摘要；完整解析结果里的
 * turns 动辄几十 MB，绝不能进缓存。缓存键用 mtime+size 判失效：追加写必然改 size，
 * 覆盖写改 mtime，两者都变才算新鲜读。全量读取 1000+ 会话约 7 秒，缓存命中只花 stat。
 */
const CACHE_LIMIT = 4000;
const cache = new Map();

/** 丢掉大字段后的投影；turns/branches 之外都是列表与血缘判定要用的标量。 */
export function summaryOfSession(session) {
	const { turns: _turns, branches: _branches, ...summary } = session && typeof session === "object" ? session : {};
	return summary;
}

export async function cachedSummary(filePath, statInfo, parse) {
	const key = normalizePathKey(filePath);
	const mtimeMs = Number(statInfo?.mtimeMs ?? 0);
	const size = Number(statInfo?.size ?? 0);
	const hit = cache.get(key);
	if (hit && hit.mtimeMs === mtimeMs && hit.size === size) return hit.summary;
	const summary = summaryOfSession(await parse());
	cache.delete(key);
	cache.set(key, { mtimeMs, size, summary });
	if (cache.size > CACHE_LIMIT) {
		for (const oldest of cache.keys()) {
			cache.delete(oldest);
			if (cache.size <= CACHE_LIMIT) break;
		}
	}
	return summary;
}

export function clearSummaryCache() {
	cache.clear();
}

export function summaryCacheSize() {
	return cache.size;
}
