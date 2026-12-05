/**
 * session-vault · 轻量安全 DOM 工具
 *
 * 约定：
 *  - 所有文本都通过 `textContent` / `createTextNode` 写入，绝不拼接 HTML 字符串；
 *  - `h(tag, opts, children)` 只负责建节点，支持 `class`、`text`、`attrs`、`on`、`style`、`data`；
 *  - 列表重绘用 `clear(el)`，不做整页 `innerHTML` 赋值。
 */

/**
 * 创建 HTML 元素。
 * @param {string} tag 标签名
 * @param {{
 *   class?: string,
 *   text?: string|number,
 *   title?: string,
 *   attrs?: Record<string, string|number|boolean|null|undefined>,
 *   on?: Record<string, (event: Event) => void>,
 *   style?: Record<string, string>,
 *   data?: Record<string, string|number>,
 *   value?: string|number,
 *   hidden?: boolean,
 *   disabled?: boolean,
 *   checked?: boolean,
 * } | null} [opts]
 * @param {Array<Node|string|number|null|undefined|false>|Node|string|number|null} [children]
 * @returns {HTMLElement}
 */
export function h(tag, opts = {}, children = []) {
	const node = document.createElement(tag);
	if (opts) {
		if (opts.class) node.setAttribute("class", String(opts.class));
		if (opts.text !== undefined && opts.text !== null) node.textContent = String(opts.text);
		if (opts.title) node.setAttribute("title", String(opts.title));
		if (opts.value !== undefined && opts.value !== null) node.value = String(opts.value);
		if (opts.hidden) node.hidden = true;
		if (opts.disabled) node.disabled = true;
		if (opts.checked) node.checked = true;
		if (opts.attrs) {
			for (const [key, value] of Object.entries(opts.attrs)) {
				if (value === null || value === undefined || value === false) continue;
				node.setAttribute(key, String(value));
			}
		}
		if (opts.data) {
			for (const [key, value] of Object.entries(opts.data)) {
				if (value === null || value === undefined) continue;
				node.setAttribute(`data-${key}`, String(value));
			}
		}
		if (opts.on) {
			for (const [type, handler] of Object.entries(opts.on)) {
				if (typeof handler === "function") node.addEventListener(type, handler);
			}
		}
		if (opts.style) Object.assign(node.style, opts.style);
	}
	appendChildren(node, children);
	return node;
}

function appendChildren(node, children) {
	const list = Array.isArray(children) ? children : children === null || children === undefined ? [] : [children];
	for (const child of list) {
		if (child === null || child === undefined || child === false) continue;
		node.appendChild(child instanceof Node ? child : document.createTextNode(String(child)));
	}
}

/** 清空容器下的所有子节点。 */
export function clear(el) {
	if (!el) return;
	while (el.firstChild) el.removeChild(el.firstChild);
}

/** 只在内容变化时写 textContent，减少重排与读屏重播。 */
export function setText(el, text) {
	if (!el) return;
	const next = text === null || text === undefined ? "" : String(text);
	if (el.textContent !== next) el.textContent = next;
}

/** 为元素增删 class（`on` 为真时添加）。 */
export function toggleClass(el, name, on) {
	if (!el || !name) return;
	el.classList.toggle(name, Boolean(on));
}

/**
 * 人类可读字节大小。
 * @param {number|unknown} bytes
 * @param {number} [decimals=1]
 * @returns {string}
 */
export function formatBytes(bytes, decimals = 1) {
	const n = Number(bytes);
	if (!Number.isFinite(n) || n < 0) return "";
	if (n < 1024) return `${Math.round(n)} B`;
	const units = ["KB", "MB", "GB", "TB"];
	let value = n / 1024;
	let index = 0;
	while (value >= 1024 && index < units.length - 1) {
		value /= 1024;
		index += 1;
	}
	const rounded = value.toFixed(decimals);
	const trimmed = rounded.replace(/\.0+$/, "").replace(/(\.\d*?)0+$/, "$1");
	return `${trimmed} ${units[index]}`;
}

/**
 * 绝对时间（本地时区）。
 * @param {number|unknown} ms
 * @param {"zh"|"en"|string} [lang]
 * @returns {string}
 */
export function formatTime(ms, lang = "zh") {
	const n = Number(ms);
	if (!Number.isFinite(n) || n <= 0) return "";
	const locale = String(lang).toLowerCase().startsWith("zh") ? "zh-CN" : "en-US";
	try {
		return new Intl.DateTimeFormat(locale, {
			year: "numeric",
			month: "2-digit",
			day: "2-digit",
			hour: "2-digit",
			minute: "2-digit",
			second: "2-digit",
			hour12: false,
		}).format(new Date(n));
	} catch {
		const d = new Date(n);
		return Number.isNaN(d.getTime()) ? "" : d.toISOString().replace("T", " ").slice(0, 19);
	}
}

/**
 * 相对时间。
 * @param {number|unknown} ms 过去的时间戳
 * @param {"zh"|"en"|string} [lang]
 * @param {number} [now=Date.now()]
 * @returns {string}
 */
export function formatRelTime(ms, lang = "zh", now = Date.now()) {
	const n = Number(ms);
	if (!Number.isFinite(n) || n <= 0) return "";
	const zh = String(lang).toLowerCase().startsWith("zh");
	const diff = Math.max(0, Number(now) - n);
	const minute = 60_000;
	const hour = 60 * minute;
	const day = 24 * hour;
	const month = 30 * day;
	const year = 365 * day;
	const pick = (value, unit) => {
		if (zh) return { minute: `${value} 分钟前`, hour: `${value} 小时前`, day: `${value} 天前`, month: `${value} 个月前`, year: `${value} 年前` }[unit];
		const words = { minute: value === 1 ? "minute" : "minutes", hour: value === 1 ? "hour" : "hours", day: value === 1 ? "day" : "days", month: value === 1 ? "month" : "months", year: value === 1 ? "year" : "years" };
		return `${value} ${words[unit]} ago`;
	};
	if (diff < minute) return zh ? "刚刚" : "just now";
	if (diff < hour) return pick(Math.floor(diff / minute), "minute");
	if (diff < day) return pick(Math.floor(diff / hour), "hour");
	if (diff < month) return pick(Math.floor(diff / day), "day");
	if (diff < year) return pick(Math.floor(diff / month), "month");
	return pick(Math.floor(diff / year), "year");
}

/**
 * 防抖：最后一次调用后 `ms` 毫秒执行；返回函数带 `cancel()` 与 `flush()`。
 * @template {(...args: any[]) => any} F
 * @param {F} fn
 * @param {number} ms
 * @returns {((...args: Parameters<F>) => void) & { cancel: () => void, flush: () => void }}
 */
export function debounce(fn, ms) {
	let timer = null;
	let lastArgs = null;
	let lastThis = null;
	const delay = Math.max(0, Number(ms) || 0);

	const run = () => {
		timer = null;
		if (!lastArgs) return;
		const args = lastArgs;
		const thisArg = lastThis;
		lastArgs = null;
		lastThis = null;
		fn.apply(thisArg, args);
	};

	const debounced = function debounced(...args) {
		lastArgs = args;
		lastThis = this;
		if (timer !== null) clearTimeout(timer);
		timer = setTimeout(run, delay);
	};

	debounced.cancel = () => {
		if (timer !== null) clearTimeout(timer);
		timer = null;
		lastArgs = null;
		lastThis = null;
	};

	debounced.flush = () => {
		if (timer !== null) clearTimeout(timer);
		run();
	};

	return debounced;
}
