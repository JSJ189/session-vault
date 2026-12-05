/**
 * session-vault · 主题自适应样式与工作台骨架
 *
 * 规则（docs/CONTRACT.md §一/§六）：
 *  - 所有类名使用 `.sa-` 前缀；
 *  - 颜色只引用 keel 宿主主题变量（--bg / --bg-elev2 / --border / --text / --text-dim /
 *    --accent / --green / --amber / --red），亮暗主题自动适配；
 *  - 三栏布局：宽屏 210px 导航 + 340px 列表 + 自适应阅读器；
 *    窄屏折叠为两栏 / 单栏，任何宽度都不出现横向溢出。
 */

import { h } from "./dom.mjs";

export const STYLE_ID = "session-vault-styles";

const CSS = `
.sa-root {
	display: flex; flex-direction: column; gap: 10px;
	padding: 12px 14px 18px; height: 100%; min-width: 0; max-width: 100%;
	box-sizing: border-box; overflow: hidden;
	background: var(--bg, #14161d); color: var(--text, #e6e8ef);
	font-size: 13px; line-height: 1.5;
}
.sa-root, .sa-overlay { --sa-amber: var(--amber, #f59e0b); --sa-danger: var(--red, #f87171); }
.sa-root *, .sa-root *::before, .sa-root *::after { box-sizing: border-box; }
.sa-root :focus-visible { outline: 2px solid var(--accent, #8b5cf6); outline-offset: 1px; border-radius: 6px; }
.sa-hidden { display: none !important; }
.sa-sr {
	position: absolute; width: 1px; height: 1px; margin: -1px; padding: 0;
	overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; border: 0;
}
.sa-muted { color: var(--text-dim, #8b90a0); }
.sa-nowrap { white-space: nowrap; }
.sa-ellipsis { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.sa-break { overflow-wrap: anywhere; word-break: break-word; }

/* ── 顶栏 */
.sa-top { display: flex; align-items: flex-start; gap: 8px 12px; flex-wrap: wrap; min-width: 0; }
.sa-brand { display: flex; flex-direction: column; gap: 1px; min-width: 0; flex: 1 1 220px; }
.sa-title { font-size: 15.5px; font-weight: 650; letter-spacing: .2px; }
.sa-subtitle { color: var(--text-dim, #8b90a0); font-size: 11.5px; overflow-wrap: anywhere; }
.sa-stats { display: flex; gap: 6px 12px; flex-wrap: wrap; align-items: center; color: var(--text-dim, #8b90a0); font-size: 12px; }
.sa-stats b { color: var(--text, #e6e8ef); font-weight: 600; font-variant-numeric: tabular-nums; }
.sa-mode { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; font-size: 11.5px; color: var(--text-dim, #8b90a0); }
.sa-top-actions { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; margin-left: auto; }

/* ── 控件 */
.sa-btn {
	display: inline-flex; align-items: center; justify-content: center; gap: 5px;
	background: var(--bg-elev2, #1a1d26); color: var(--text, #e6e8ef);
	border: 1px solid var(--border, #2a2e3a); border-radius: 8px;
	padding: 4px 10px; font-size: 12px; font-family: inherit; cursor: pointer;
	white-space: nowrap; max-width: 100%; overflow: hidden; text-overflow: ellipsis;
}
.sa-btn:hover:not(:disabled) { border-color: var(--accent, #8b5cf6); }
.sa-btn:disabled { opacity: .5; cursor: default; }
.sa-btn.primary { border-color: var(--accent, #8b5cf6); color: var(--accent, #8b5cf6); }
.sa-btn.danger { border-color: var(--red, #f87171); color: var(--red, #f87171); }
.sa-btn.ghost { background: transparent; }
.sa-btn.small { padding: 2px 7px; font-size: 11.5px; }
.sa-input, .sa-select, .sa-textarea {
	background: var(--bg-elev2, #1a1d26); color: var(--text, #e6e8ef);
	border: 1px solid var(--border, #2a2e3a); border-radius: 7px;
	font-size: 12px; padding: 4px 7px; font-family: inherit;
	min-width: 0; max-width: 100%;
}
.sa-textarea { resize: vertical; min-height: 54px; }
.sa-input:focus, .sa-select:focus, .sa-textarea:focus { border-color: var(--accent, #8b5cf6); outline: none; }
.sa-search { display: flex; align-items: center; gap: 6px; min-width: 0; }
.sa-search .sa-input { flex: 1 1 auto; min-width: 0; }

/* ── 徽标 */
.sa-badge {
	display: inline-flex; align-items: center; gap: 5px; max-width: 100%;
	padding: 1px 7px; border-radius: 999px; font-size: 11px;
	background: var(--border, #2a2e3a); color: var(--text-dim, #8b90a0);
	overflow-wrap: anywhere;
}
.sa-badge::before { content: ""; width: 6px; height: 6px; border-radius: 50%; background: currentColor; flex: 0 0 auto; }
.sa-badge.plain::before { display: none; }
.sa-badge.accent { color: var(--accent, #8b5cf6); }
.sa-badge.green { color: var(--green, #34d399); }
.sa-badge.amber { color: var(--amber, #f59e0b); }
.sa-badge.red { color: var(--red, #f87171); }
.sa-badge.main { color: var(--green, #34d399); }
.sa-badge.fork { color: var(--amber, #f59e0b); }
.sa-badge.subagent { color: var(--accent, #8b5cf6); }

/* ── 主体三栏 */
.sa-main {
	display: grid; grid-template-columns: 210px 340px minmax(0, 1fr);
	gap: 10px; flex: 1 1 auto; min-height: 0; min-width: 0;
}
.sa-side, .sa-listpane, .sa-reader {
	background: var(--bg-elev2, #1a1d26);
	border: 1px solid var(--border, #2a2e3a);
	border-radius: 10px; min-width: 0; min-height: 0;
}
.sa-side { display: flex; flex-direction: column; gap: 10px; padding: 10px; overflow: auto; overscroll-behavior: contain; }
.sa-listpane { display: flex; flex-direction: column; min-height: 0; overflow: hidden; }
.sa-reader { overflow: auto; overscroll-behavior: contain; }

/* ── 左栏 */
.sa-buckets { display: flex; flex-direction: column; gap: 4px; }
.sa-bucket {
	display: flex; align-items: center; justify-content: space-between; gap: 8px;
	background: transparent; border: 1px solid transparent; border-radius: 8px;
	color: var(--text-dim, #8b90a0); padding: 5px 8px; font-size: 12.5px;
	font-family: inherit; cursor: pointer; text-align: left;
}
.sa-bucket:hover { color: var(--text, #e6e8ef); }
.sa-bucket.on {
	background: color-mix(in srgb, var(--accent, #8b5cf6) 14%, transparent);
	color: var(--accent, #8b5cf6); border-color: color-mix(in srgb, var(--accent, #8b5cf6) 38%, transparent);
}
.sa-count {
	display: inline-flex; align-items: center; justify-content: center;
	min-width: 22px; padding: 0 6px; height: 18px; border-radius: 999px;
	background: var(--border, #2a2e3a); color: var(--text-dim, #8b90a0);
	font-size: 10.5px; font-variant-numeric: tabular-nums;
}
.sa-bucket.on .sa-count { background: color-mix(in srgb, var(--accent, #8b5cf6) 24%, transparent); color: var(--accent, #8b5cf6); }
.sa-filter-group { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.sa-filter-label { color: var(--text-dim, #8b90a0); font-size: 11px; text-transform: uppercase; letter-spacing: .4px; }
.sa-pills { display: flex; flex-wrap: wrap; gap: 4px; min-width: 0; }
.sa-pill {
	background: transparent; border: 1px solid var(--border, #2a2e3a); border-radius: 999px;
	color: var(--text-dim, #8b90a0); padding: 2px 8px; font-size: 11.5px;
	font-family: inherit; cursor: pointer; max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.sa-pill:hover { color: var(--text, #e6e8ef); }
.sa-pill.on {
	background: color-mix(in srgb, var(--accent, #8b5cf6) 16%, transparent);
	color: var(--accent, #8b5cf6); border-color: color-mix(in srgb, var(--accent, #8b5cf6) 45%, transparent);
}
.sa-side-list { display: flex; flex-direction: column; gap: 2px; min-width: 0; max-height: 190px; overflow: auto; }
.sa-project {
	display: block; width: 100%; text-align: left; background: transparent; border: 0;
	color: var(--text-dim, #8b90a0); padding: 3px 5px; border-radius: 5px;
	font-family: inherit; font-size: 11.5px; cursor: pointer;
	overflow: hidden; text-overflow: ellipsis; white-space: nowrap; direction: rtl;
}
.sa-project:hover { color: var(--text, #e6e8ef); background: var(--border, #2a2e3a); }
.sa-project.on { color: var(--accent, #8b5cf6); }

/* ── 中栏 */
.sa-list-top { display: flex; flex-direction: column; gap: 6px; padding: 9px 9px 6px; border-bottom: 1px solid var(--border, #2a2e3a); min-width: 0; }
.sa-listbar { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; min-width: 0; color: var(--text-dim, #8b90a0); font-size: 11.5px; }
.sa-list { flex: 1 1 auto; overflow: auto; overscroll-behavior: contain; padding: 6px; display: flex; flex-direction: column; gap: 5px; min-height: 0; }
.sa-item {
	display: flex; align-items: flex-start; gap: 7px; min-width: 0;
	background: transparent; border: 1px solid var(--border, #2a2e3a); border-radius: 8px;
	padding: 7px 8px; cursor: pointer;
}
.sa-item:hover { border-color: color-mix(in srgb, var(--accent, #8b5cf6) 45%, var(--border, #2a2e3a)); }
.sa-item.on {
	border-color: var(--accent, #8b5cf6);
	background: color-mix(in srgb, var(--accent, #8b5cf6) 10%, transparent);
}
.sa-check { margin: 2px 0 0; flex: 0 0 auto; accent-color: var(--accent, #8b5cf6); }
.sa-item-body { display: flex; flex-direction: column; gap: 3px; min-width: 0; flex: 1 1 auto; }
.sa-item-head { display: flex; align-items: baseline; gap: 6px; min-width: 0; }
.sa-item-title { font-weight: 600; font-size: 12.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1 1 auto; min-width: 0; }
.sa-item-time { color: var(--text-dim, #8b90a0); font-size: 10.5px; white-space: nowrap; flex: 0 0 auto; }
.sa-item-meta { display: flex; gap: 4px 8px; flex-wrap: wrap; align-items: center; color: var(--text-dim, #8b90a0); font-size: 11px; min-width: 0; }
.sa-item-badges { display: flex; gap: 4px; flex-wrap: wrap; min-width: 0; }
.sa-item-snippet { color: var(--text-dim, #8b90a0); font-size: 11.5px; overflow: hidden; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; }
.sa-list-empty { color: var(--text-dim, #8b90a0); font-size: 12px; text-align: center; padding: 22px 12px; overflow-wrap: anywhere; }
.sa-list-foot { padding: 8px; border-top: 1px solid var(--border, #2a2e3a); display: flex; justify-content: center; }
.sa-batchbar {
	display: flex; align-items: center; gap: 6px; flex-wrap: wrap;
	padding: 6px 8px; border-radius: 8px; font-size: 11.5px;
	background: color-mix(in srgb, var(--accent, #8b5cf6) 8%, transparent);
	border: 1px solid color-mix(in srgb, var(--accent, #8b5cf6) 30%, transparent);
}
.sa-batchbar .sa-spacer { flex: 1 1 auto; }

/* ── 阅读器 */
.sa-reader-inner { display: flex; flex-direction: column; gap: 10px; padding: 12px; min-width: 0; }
.sa-reader-head { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.sa-reader-title-row { display: flex; align-items: flex-start; gap: 8px; min-width: 0; }
.sa-reader-title { font-size: 15px; font-weight: 650; min-width: 0; overflow-wrap: anywhere; flex: 1 1 auto; }
.sa-edit-form { display: flex; flex-direction: column; gap: 6px; padding: 8px; border: 1px solid var(--border, #2a2e3a); border-radius: 8px; }
.sa-form-row { display: flex; flex-direction: column; gap: 3px; min-width: 0; }
.sa-form-row.inline { flex-direction: row; align-items: center; gap: 8px; flex-wrap: wrap; }
.sa-label { color: var(--text-dim, #8b90a0); font-size: 11px; }
.sa-meta-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 5px 10px; }
.sa-meta-item { display: flex; flex-direction: column; gap: 1px; min-width: 0; }
.sa-meta-k { color: var(--text-dim, #8b90a0); font-size: 10.5px; text-transform: uppercase; letter-spacing: .35px; }
.sa-meta-v { font-size: 12px; overflow-wrap: anywhere; min-width: 0; }
.sa-meta-v code { font-size: 11px; }
.sa-actions { display: flex; gap: 6px; flex-wrap: wrap; align-items: center; }
.sa-branch-tabs { display: flex; gap: 4px; flex-wrap: wrap; align-items: center; }
.sa-branch-tab {
	display: inline-flex; align-items: center; gap: 5px; max-width: 100%;
	background: var(--bg, #14161d); border: 1px solid var(--border, #2a2e3a); border-radius: 7px;
	color: var(--text-dim, #8b90a0); padding: 3px 8px; font-size: 11.5px;
	font-family: inherit; cursor: pointer; overflow-wrap: anywhere;
}
.sa-branch-tab.on { border-color: var(--accent, #8b5cf6); color: var(--accent, #8b5cf6); background: color-mix(in srgb, var(--accent, #8b5cf6) 10%, transparent); }

.sa-timeline { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.sa-turn {
	border: 1px solid var(--border, #2a2e3a); border-left-width: 3px; border-radius: 8px;
	padding: 7px 9px; min-width: 0; background: var(--bg, #14161d);
}
.sa-turn.user { border-left-color: var(--accent, #8b5cf6); }
.sa-turn.assistant { border-left-color: var(--green, #34d399); }
.sa-turn.tool { border-left-color: var(--amber, #f59e0b); }
.sa-turn.system { border-left-color: var(--text-dim, #8b90a0); }
.sa-turn.custom { border-left-color: var(--red, #f87171); }
.sa-turn-head { display: flex; align-items: baseline; gap: 6px 10px; flex-wrap: wrap; margin-bottom: 3px; min-width: 0; }
.sa-role { font-size: 11px; font-weight: 650; text-transform: uppercase; letter-spacing: .35px; }
.sa-turn.user .sa-role { color: var(--accent, #8b5cf6); }
.sa-turn.assistant .sa-role { color: var(--green, #34d399); }
.sa-turn.tool .sa-role { color: var(--amber, #f59e0b); }
.sa-turn.system .sa-role { color: var(--text-dim, #8b90a0); }
.sa-turn.custom .sa-role { color: var(--red, #f87171); }
.sa-turn-time { color: var(--text-dim, #8b90a0); font-size: 10.5px; }
.sa-turn-model { color: var(--text-dim, #8b90a0); font-size: 10.5px; }
.sa-turn-body {
	white-space: pre-wrap; overflow-wrap: anywhere; word-break: break-word;
	font-size: 12.5px; line-height: 1.55; min-width: 0;
}
.sa-turn-body mark { background: color-mix(in srgb, var(--amber, #f59e0b) 40%, transparent); color: inherit; border-radius: 2px; padding: 0 1px; }
.sa-think { margin-top: 4px; font-size: 11.5px; color: var(--text-dim, #8b90a0); }
.sa-think summary { cursor: pointer; color: var(--text-dim, #8b90a0); }
.sa-think div { white-space: pre-wrap; overflow-wrap: anywhere; padding: 3px 0 0 8px; }
.sa-tools { display: flex; flex-direction: column; gap: 2px; margin-top: 4px; }
.sa-tool { font-size: 11.5px; color: var(--text-dim, #8b90a0); overflow-wrap: anywhere; }
.sa-tool b { color: var(--text, #e6e8ef); font-weight: 600; }
.sa-tool.err b, .sa-tool.err { color: var(--red, #f87171); }

.sa-subagents { display: flex; flex-direction: column; gap: 5px; min-width: 0; }
.sa-section-title { font-size: 12px; font-weight: 650; margin: 2px 0 0; }
.sa-sub-row {
	display: flex; flex-direction: column; gap: 3px; min-width: 0;
	border: 1px solid var(--border, #2a2e3a); border-radius: 8px; padding: 6px 8px;
}
.sa-sub-head { display: flex; align-items: baseline; gap: 6px 8px; flex-wrap: wrap; min-width: 0; }
.sa-sub-title { font-weight: 600; font-size: 12px; overflow-wrap: anywhere; min-width: 0; }
.sa-sub-preview { color: var(--text-dim, #8b90a0); font-size: 11.5px; overflow-wrap: anywhere; }
.sa-sub-body { display: flex; flex-direction: column; gap: 5px; font-size: 11.5px; }
.sa-sub-body pre {
	margin: 0; white-space: pre-wrap; overflow-wrap: anywhere;
	background: var(--bg, #14161d); border: 1px solid var(--border, #2a2e3a);
	border-radius: 6px; padding: 6px; max-height: 220px; overflow: auto; font-size: 11px;
}
.sa-sub-link {
	display: flex; align-items: center; gap: 6px; flex-wrap: wrap;
	border: 1px solid var(--border, #2a2e3a); border-radius: 8px; padding: 5px 8px;
	cursor: pointer; background: transparent; color: var(--text, #e6e8ef);
	text-align: left; font-family: inherit; min-width: 0;
}
.sa-sub-link:hover { border-color: var(--accent, #8b5cf6); }
.sa-empty { color: var(--text-dim, #8b90a0); font-size: 12px; text-align: center; padding: 28px 14px; overflow-wrap: anywhere; }
.sa-reader-error { border: 1px solid var(--red, #f87171); border-radius: 8px; padding: 8px 10px; color: var(--red, #f87171); font-size: 12px; }
.sa-warn-banner {
	border: 1px solid color-mix(in srgb, var(--sa-amber) 45%, transparent);
	background: color-mix(in srgb, var(--sa-amber) 10%, transparent);
	color: var(--sa-amber); border-radius: 8px; padding: 7px 10px;
	font-size: 11.5px; line-height: 1.5; overflow-wrap: anywhere;
}

/* ── 弹窗 */
.sa-overlay {
	position: fixed; inset: 0; z-index: 60; background: rgba(0, 0, 0, .45);
	display: flex; align-items: center; justify-content: center; padding: 16px;
}
.sa-modal {
	display: flex; flex-direction: column; gap: 8px;
	width: min(760px, 100%); max-height: min(84vh, 860px);
	background: var(--bg-elev2, #1a1d26); color: var(--text, #e6e8ef);
	border: 1px solid var(--border, #2a2e3a); border-radius: 12px; padding: 12px;
	box-shadow: 0 18px 60px rgba(0, 0, 0, .45); min-width: 0;
}
.sa-modal-head { display: flex; align-items: center; gap: 8px; min-width: 0; }
.sa-modal-title { font-size: 14px; font-weight: 650; flex: 1 1 auto; min-width: 0; overflow-wrap: anywhere; }
.sa-modal-body { overflow: auto; overscroll-behavior: contain; display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.sa-modal-foot { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; justify-content: flex-end; }
.sa-rule-card { display: flex; flex-direction: column; gap: 5px; border: 1px solid var(--border, #2a2e3a); border-radius: 8px; padding: 8px; min-width: 0; }
.sa-rule-head { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; min-width: 0; }
.sa-rule-name { font-weight: 600; font-size: 12.5px; flex: 1 1 auto; min-width: 0; overflow-wrap: anywhere; }
.sa-rule-meta { color: var(--text-dim, #8b90a0); font-size: 11px; overflow-wrap: anywhere; }
.sa-preview-list { display: flex; flex-direction: column; gap: 2px; max-height: 240px; overflow: auto; font-size: 11.5px; }
.sa-preview-row { display: flex; gap: 6px; align-items: baseline; min-width: 0; }
.sa-preview-row .sa-preview-title { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sa-preview-row .sa-preview-meta { color: var(--text-dim, #8b90a0); white-space: nowrap; font-size: 10.5px; }
.sa-active-row {
	display: flex; align-items: flex-start; gap: 7px; min-width: 0;
	border: 1px solid var(--border, #2a2e3a); border-radius: 8px; padding: 6px 8px;
}
.sa-active-body { display: flex; flex-direction: column; gap: 2px; min-width: 0; flex: 1 1 auto; }
.sa-active-title { font-size: 12px; font-weight: 600; overflow-wrap: anywhere; }
.sa-active-meta { color: var(--text-dim, #8b90a0); font-size: 11px; overflow-wrap: anywhere; }
.sa-restore-option {
	display: flex; flex-direction: column; gap: 3px; width: 100%; min-width: 0;
	text-align: left; background: transparent; color: var(--text, #e6e8ef);
	border: 1px solid var(--border, #2a2e3a); border-radius: 8px;
	padding: 8px 10px; font-family: inherit; cursor: pointer;
}
.sa-restore-option:hover { border-color: color-mix(in srgb, var(--accent, #8b5cf6) 45%, var(--border, #2a2e3a)); }
.sa-restore-option.on {
	border-color: var(--accent, #8b5cf6);
	background: color-mix(in srgb, var(--accent, #8b5cf6) 10%, transparent);
}
.sa-restore-opt-title { font-weight: 600; font-size: 12.5px; overflow-wrap: anywhere; }
.sa-restore-opt-desc { color: var(--text-dim, #8b90a0); font-size: 11.5px; overflow-wrap: anywhere; }
.sa-restore-missing {
	display: flex; flex-direction: column; gap: 2px;
	border: 1px solid var(--border, #2a2e3a); border-radius: 8px;
	padding: 6px 8px; font-size: 11.5px;
}
.sa-restore-missing-row { color: var(--sa-amber); overflow-wrap: anywhere; }
.sa-restore-err {
	border: 1px solid var(--sa-danger); border-radius: 8px; padding: 7px 10px;
	color: var(--sa-danger); font-size: 12px; overflow-wrap: anywhere;
}

/* ── Toast */
.sa-toast {
	position: fixed; left: 50%; bottom: 24px; transform: translateX(-50%);
	z-index: 80; max-width: min(560px, calc(100vw - 32px)); padding: 8px 12px;
	border-radius: 9px; border: 1px solid var(--border, #2a2e3a);
	background: var(--bg-elev2, #1a1d26); color: var(--text, #e6e8ef);
	font-size: 12px; box-shadow: 0 10px 34px rgba(0, 0, 0, .4); overflow-wrap: anywhere;
}
.sa-toast.error { border-color: var(--red, #f87171); color: var(--red, #f87171); }
.sa-toast.success { border-color: var(--green, #34d399); color: var(--green, #34d399); }

/* ── 加载态 */
.sa-loading { display: flex; align-items: center; justify-content: center; gap: 6px; color: var(--text-dim, #8b90a0); font-size: 12px; padding: 16px; }
.sa-spinner {
	width: 12px; height: 12px; border-radius: 50%;
	border: 2px solid var(--border, #2a2e3a); border-top-color: var(--accent, #8b5cf6);
	animation: sa-spin .8s linear infinite;
}
@keyframes sa-spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) {
	.sa-spinner { animation: none; }
}

/* ── 响应式：三栏 → 两栏 → 单栏 */
@media (max-width: 1180px) {
	.sa-main { grid-template-columns: 200px minmax(0, 1fr); grid-template-rows: minmax(220px, 42%) minmax(0, 1fr); }
	.sa-side { grid-column: 1; grid-row: 1 / span 2; }
	.sa-listpane { grid-column: 2; grid-row: 1; }
	.sa-reader { grid-column: 2; grid-row: 2; }
}
@media (max-width: 760px) {
	.sa-root { padding: 9px 9px 14px; gap: 8px; height: auto; min-height: 100%; overflow: auto; }
	.sa-main { display: flex; flex-direction: column; min-height: 0; }
	.sa-side { max-height: none; }
	.sa-listpane { min-height: 320px; max-height: 56vh; }
	.sa-reader { min-height: 360px; max-height: none; overflow: visible; }
	.sa-top-actions { margin-left: 0; }
	.sa-modal { max-height: 92vh; }
	.sa-meta-grid { grid-template-columns: repeat(auto-fit, minmax(130px, 1fr)); }
}
`;

/** 注入（或复用）插件样式节点。 */
export function ensureStyles() {
	if (typeof document === "undefined") return;
	let style = document.getElementById(STYLE_ID);
	if (!style) {
		style = document.createElement("style");
		style.id = STYLE_ID;
		(document.head ?? document.documentElement).appendChild(style);
	}
	style.textContent = CSS;
}

function button(className, dataKey, text = "") {
	return h("button", {
		class: className,
		text,
		attrs: { type: "button" },
		data: dataKey ? { sa: dataKey } : undefined,
	});
}

/**
 * 建工作台静态骨架。动态内容由 entry.mjs 填充。
 * @param {HTMLElement} container 宿主容器（不改其 class，内部再建 `.sa-root`）
 * @returns {Record<string, HTMLElement>}
 */
export function buildShell(container) {
	const root = h("div", { class: "sa-root", data: { sa: "root" } });
	container.replaceChildren(root);

	const title = h("div", { class: "sa-title", data: { sa: "title" } });
	const subtitle = h("div", { class: "sa-subtitle", data: { sa: "subtitle" } });
	const brand = h("div", { class: "sa-brand" }, [title, subtitle]);

	const stats = h("div", { class: "sa-stats", data: { sa: "stats" }, attrs: { "aria-live": "polite" } });
	const modeText = h("span", { data: { sa: "modeText" } });
	const modeBtn = button("sa-btn small", "modeBtn");
	const syncBtn = button("sa-btn small", "syncBtn");
	const mode = h("div", { class: "sa-mode" }, [modeText, modeBtn, syncBtn]);

	const refreshBtn = button("sa-btn", "refreshBtn");
	const batchBtn = button("sa-btn", "batchBtn");
	const rulesBtn = button("sa-btn", "rulesBtn");
	const rebuildBtn = button("sa-btn", "rebuildBtn");
	const topActions = h("div", { class: "sa-top-actions" }, [refreshBtn, batchBtn, rulesBtn, rebuildBtn]);
	const top = h("header", { class: "sa-top" }, [brand, stats, mode, topActions]);

	const buckets = h("div", { class: "sa-buckets", data: { sa: "buckets" }, attrs: { role: "tablist" } });
	const filters = h("div", { class: "sa-filter-group", data: { sa: "filters" } });
	const side = h("aside", { class: "sa-side", data: { sa: "side" } }, [buckets, filters]);

	const searchInput = h("input", {
		class: "sa-input",
		attrs: { type: "search", spellcheck: "false", autocomplete: "off" },
		data: { sa: "search" },
	});
	const searchClear = button("sa-btn small ghost", "searchClear", "×");
	const search = h("div", { class: "sa-search" }, [searchInput, searchClear]);
	const listStatus = h("div", { class: "sa-listbar", data: { sa: "listStatus" }, attrs: { "aria-live": "polite" } });
	const batchBar = h("div", { class: "sa-batchbar sa-hidden", data: { sa: "batchBar" } });
	const listTop = h("div", { class: "sa-list-top" }, [search, listStatus, batchBar]);
	const list = h("div", { class: "sa-list", data: { sa: "list" } });
	const loadMoreBtn = button("sa-btn", "loadMoreBtn");
	const listFoot = h("div", { class: "sa-list-foot sa-hidden", data: { sa: "listFoot" } }, [loadMoreBtn]);
	const listpane = h("section", { class: "sa-listpane", data: { sa: "listpane" } }, [listTop, list, listFoot]);

	const readerHost = h("section", { class: "sa-reader", data: { sa: "reader" }, attrs: { "aria-label": "reader" } });
	const main = h("main", { class: "sa-main" }, [side, listpane, readerHost]);

	const modalTitle = h("div", { class: "sa-modal-title", data: { sa: "modalTitle" } });
	const modalClose = button("sa-btn small ghost", "modalClose", "×");
	const modalHead = h("div", { class: "sa-modal-head" }, [modalTitle, modalClose]);
	const modalBody = h("div", { class: "sa-modal-body", data: { sa: "modalBody" } });
	const modalFoot = h("div", { class: "sa-modal-foot", data: { sa: "modalFoot" } });
	const modal = h("div", { class: "sa-modal", attrs: { role: "dialog", "aria-modal": "true" } }, [modalHead, modalBody, modalFoot]);
	const overlay = h("div", { class: "sa-overlay sa-hidden", data: { sa: "overlay" } }, [modal]);

	const toast = h("div", { class: "sa-toast sa-hidden", data: { sa: "toast" }, attrs: { role: "status", "aria-live": "polite" } });
	const live = h("div", { class: "sa-sr", attrs: { "aria-live": "polite" } });

	root.append(top, main, toast, live);
	// overlay 挂在 body：避免父级 overflow 裁切；卸载时由 entry 清理
	(document.body ?? document.documentElement).appendChild(overlay);

	return {
		root,
		title,
		subtitle,
		stats,
		modeText,
		modeBtn,
		syncBtn,
		refreshBtn,
		batchBtn,
		rulesBtn,
		rebuildBtn,
		buckets,
		filters,
		searchInput,
		searchClear,
		listStatus,
		batchBar,
		list,
		loadMoreBtn,
		listFoot,
		readerHost,
		overlay,
		modal,
		modalTitle,
		modalBody,
		modalFoot,
		modalClose,
		toast,
		live,
	};
}
