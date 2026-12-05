import { gunzipSync } from "node:zlib";
import { readFile, stat } from "node:fs/promises";
import { basename, join } from "node:path";

function yamlString(value) {
	return JSON.stringify(String(value ?? ""));
}

function iso(ts) {
	if (!ts) return "";
	try {
		return new Date(Number(ts)).toISOString();
	} catch {
		return "";
	}
}

function roleIcon(role) {
	if (role === "user") return "👤";
	if (role === "assistant") return "🤖";
	if (role === "tool") return "🛠";
	if (role === "system") return "⚙";
	return "📝";
}

function renderTurn(turn) {
	const lines = [];
	const time = iso(turn.timestamp);
	lines.push(`### ${roleIcon(turn.role)} ${turn.role}${time ? ` · ${time}` : ""}`);
	if (turn.model) lines.push(`_模型：${turn.model}_`);
	lines.push("");
	if (turn.text && turn.text.trim()) {
		lines.push(turn.text.trim());
		lines.push("");
	}
	if (Array.isArray(turn.toolCalls) && turn.toolCalls.length > 0) {
		lines.push("**工具调用**");
		for (const call of turn.toolCalls) {
			const mark = call.isError ? "❌" : "•";
			lines.push(`- ${mark} \`${call.name ?? "tool"}\` ${call.summary ? `— ${call.summary}` : ""}`.trimEnd());
		}
		lines.push("");
	}
	if (turn.thinking) {
		lines.push("<details><summary>思考过程</summary>");
		lines.push("");
		lines.push(turn.thinking);
		lines.push("");
		lines.push("</details>");
		lines.push("");
	}
	return lines.join("\n");
}

export function renderSessionMarkdown(normalized, meta, subagentRefs) {
	const session = normalized && typeof normalized === "object" ? normalized : {};
	const info = meta && typeof meta === "object" ? meta : {};
	const title = info.title || session.title || "未命名会话";
	const branches = Array.isArray(session.branches) ? session.branches : [];
	const turns = Array.isArray(session.turns) ? session.turns : [];
	const refs = Array.isArray(subagentRefs) ? subagentRefs : [];

	const front = [
		"---",
		`archive_id: ${yamlString(info.id ?? "")}`,
		`engine: ${yamlString(session.engine ?? info.engine ?? "")}`,
		`adapter: ${yamlString(session.adapter ?? info.adapter ?? "")}`,
		`role: ${yamlString(session.role ?? info.role ?? "")}`,
		`session_id: ${yamlString(session.sessionId ?? info.sessionId ?? "")}`,
		`title: ${yamlString(title)}`,
		`cwd: ${yamlString(session.cwd ?? info.cwd ?? "")}`,
		`original_path: ${yamlString(info.originalPath ?? session.originalPath ?? "")}`,
		`created_at: ${yamlString(iso(session.createdAt ?? info.createdAt))}`,
		`updated_at: ${yamlString(iso(session.updatedAt ?? info.updatedAt))}`,
		`message_count: ${Number(session.messageCount ?? info.messageCount ?? 0)}`,
		`branch_count: ${Number(session.branchCount ?? info.branchCount ?? branches.length ?? 1)}`,
		`subagent_runs: ${refs.length}`,
		`sha256: ${yamlString(info.sha256 ?? session.sha256 ?? "")}`,
		`driver_session_id: ${yamlString(session.driverSessionId ?? info.driverSessionId ?? "")}`,
		`tags: ${JSON.stringify(Array.isArray(info.tags) ? info.tags : [])}`,
		"---",
		"",
	];

	const body = [`# ${title}`, ""];
	body.push("| 项 | 值 |");
	body.push("|---|---|");
	body.push(`| 引擎 | ${session.engine ?? info.engine ?? ""} |`);
	body.push(`| 角色 | ${session.role ?? info.role ?? ""} |`);
	body.push(`| 项目目录 | ${session.cwd ?? info.cwd ?? ""} |`);
	body.push(`| 原始路径 | ${info.originalPath ?? session.originalPath ?? ""} |`);
	if (info.rawBytes) body.push(`| 原始大小 | ${info.rawBytes} B |`);
	if (info.gzBytes) body.push(`| 压缩后 | ${info.gzBytes} B |`);
	body.push(`| 消息数 | ${session.messageCount ?? info.messageCount ?? turns.length} |`);
	body.push(`| 分支数 | ${session.branchCount ?? info.branchCount ?? branches.length} |`);
	if (refs.length) body.push(`| 子代理运行 | ${refs.length} |`);
	body.push("");

	const mainTurns = [];
	const sideTurns = [];
	for (const turn of turns) {
		if (turn && turn.isMainBranch === false) sideTurns.push(turn);
		else mainTurns.push(turn);
	}

	body.push("## 主枝对话");
	body.push("");
	if (mainTurns.length === 0) {
		body.push("_（无消息）_");
		body.push("");
	}
	for (const turn of mainTurns) {
		body.push(renderTurn(turn));
	}

	if (sideTurns.length > 0) {
		body.push("## 附：历史侧枝");
		body.push("");
		const grouped = new Map();
		for (const turn of sideTurns) {
			const key = String(turn.branchId ?? "side");
			let list = grouped.get(key);
			if (!list) {
				list = [];
				grouped.set(key, list);
			}
			list.push(turn);
		}
		let index = 0;
		for (const [branchId, list] of grouped) {
			index += 1;
			let label = `侧枝 ${index}`;
			for (const branch of branches) {
				if (branch && branch.leafId === branchId && branch.label) label = branch.label;
			}
			body.push(`### ${label}（${list.length} 条消息）`);
			body.push("");
			for (const turn of list) body.push(renderTurn(turn));
		}
	}

	if (refs.length > 0) {
		body.push("## 关联子代理运行");
		body.push("");
		body.push("| Run | 标题 | 类型 | 状态 | 模型 | 提示摘要 | 输出摘要 |");
		body.push("|---|---|---|---|---|---|---|");
		for (const ref of refs) {
			const cells = [
				ref.runId ?? "",
				ref.title ?? "",
				ref.type ?? "",
				ref.state ?? "",
				ref.model ?? "",
				ref.promptPreview ?? "",
				ref.outputPreview ?? "",
			];
			body.push(`| ${cells.map((cell) => String(cell).replace(/\|/g, "\\|").replace(/\r?\n/g, " ")).join(" | ")} |`);
		}
		body.push("");
	}

	body.push("---");
	body.push("");
	body.push(`_由 session-vault 导出 · ${new Date().toISOString()}_`);
	body.push("");
	return `${front.join("\n")}${body.join("\n")}`;
}

export async function readRawArchiveStreamOrBuffer(vaultDir, item) {
	const blobRelPath =
		typeof item === "string" ? item : item && typeof item === "object" ? item.blobRelPath : "";
	if (!blobRelPath) throw new Error("[session-vault] readRawArchiveStreamOrBuffer 需要 blobRelPath");
	const blobPath = join(String(vaultDir), String(blobRelPath));
	const gz = await readFile(blobPath);
	const buffer = gunzipSync(gz);
	let gzBytes = gz.length;
	try {
		gzBytes = (await stat(blobPath)).size;
	} catch {}
	const originalPath = item && typeof item === "object" ? item.originalPath : "";
	let filename = basename(String(originalPath || blobRelPath));
	if (filename.toLowerCase().endsWith(".gz")) filename = filename.slice(0, -3);
	const mime = /\.jsonl$/i.test(filename) ? "application/x-ndjson" : "application/json";
	return { buffer, filename, mime, rawBytes: buffer.length, gzBytes };
}
