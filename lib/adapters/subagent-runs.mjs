import { gunzipSync, gzipSync } from "node:zlib";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { ensureDir, normalizePathKey } from "../paths.mjs";
import { truncateText } from "./pi.mjs";

const EVENTS_CAP = 2 * 1024 * 1024;

function runFileSafeName(runId) {
	const cleaned = String(runId ?? "").replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 96);
	return cleaned || "run";
}

function preview(value, cap) {
	return truncateText(typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "", cap);
}

function matchRecord(status, parentPathKey, parentCwdKey) {
	const recordPath = typeof status.parentSessionFile === "string" ? normalizePathKey(status.parentSessionFile) : "";
	const sessionFile = typeof status.sessionFile === "string" ? normalizePathKey(status.sessionFile) : "";
	if (parentPathKey && (recordPath === parentPathKey || sessionFile === parentPathKey)) return true;
	if (parentCwdKey && !recordPath && typeof status.cwd === "string" && normalizePathKey(status.cwd) === parentCwdKey) return true;
	return false;
}

/**
 * Find subagent-run ledger entries that belong to a parent session.
 * `parentSessionFile` may be a path string or `{ path, cwd }`.
 */
export async function findLinkedSubagentRuns(subagentRunsDir, parentSessionFile) {
	if (!subagentRunsDir) return [];
	const parent =
		parentSessionFile && typeof parentSessionFile === "object"
			? {
					path: parentSessionFile.path ?? parentSessionFile.parentSessionFile ?? parentSessionFile.sessionFile ?? "",
					cwd: parentSessionFile.cwd ?? "",
				}
			: { path: parentSessionFile ?? "", cwd: "" };
	const parentPathKey = parent.path ? normalizePathKey(parent.path) : "";
	const parentCwdKey = parent.cwd ? normalizePathKey(parent.cwd) : "";
	let dirs = [];
	try {
		dirs = await readdir(String(subagentRunsDir), { withFileTypes: true });
	} catch {
		return [];
	}
	const runs = [];
	for (const dirEntry of dirs) {
		if (!dirEntry.isDirectory()) continue;
		const runDir = join(String(subagentRunsDir), dirEntry.name);
		let status;
		try {
			status = JSON.parse(await readFile(join(runDir, "status.json"), "utf8"));
		} catch {
			continue;
		}
		if (!status || typeof status !== "object") continue;
		if (!matchRecord(status, parentPathKey, parentCwdKey)) continue;
		const runId = String(status.runId || dirEntry.name);
		let hasEvents = false;
		try {
			await readFile(join(runDir, "events.jsonl"));
			hasEvents = true;
		} catch {}
		runs.push({ runId, dir: runDir, status, hasEvents });
	}
	runs.sort((a, b) => Number(b.status.createdAt ?? 0) - Number(a.status.createdAt ?? 0));
	return runs;
}

/** Gzip each run's status + events into targetDir, leaving the source ledger untouched. */
export async function bundleSubagentRuns(runs, targetDir) {
	if (!Array.isArray(runs) || runs.length === 0) return [];
	await ensureDir(targetDir);
	const refs = [];
	for (const run of runs) {
		const runId = String(run.runId ?? run.status?.runId ?? "run");
		const status = run.status && typeof run.status === "object" ? run.status : {};
		let eventLines = [];
		let eventsTruncated = false;
		try {
			const raw = await readFile(join(run.dir, "events.jsonl"), "utf8");
			const limited = raw.length > EVENTS_CAP ? raw.slice(0, EVENTS_CAP) : raw;
			eventsTruncated = raw.length > EVENTS_CAP;
			for (const line of limited.split(/\r?\n/)) {
				if (!line.trim()) continue;
				try {
					eventLines.push(JSON.parse(line));
				} catch {
					eventLines.push({ ts: 0, event: "unparsed", detail: { line: line.slice(0, 500) } });
				}
			}
		} catch {}
		const payload = {
			version: 1,
			runId,
			status,
			events: eventLines,
			eventsTruncated,
			bundledAt: Date.now(),
		};
		const bundleFile = `${runFileSafeName(runId)}.json.gz`;
		await writeFile(join(targetDir, bundleFile), gzipSync(Buffer.from(JSON.stringify(payload), "utf8"), { level: 9 }));
		refs.push({
			runId,
			title: String(status.title ?? "") || runId,
			template: status.template ? String(status.template) : null,
			type: String(status.type ?? "general") || "general",
			model: status.model ? String(status.model) : null,
			state: String(status.state ?? "done") || "done",
			promptPreview: preview(status.prompt, 500),
			outputPreview: preview(status.outputTail ?? status.error ?? "", 500),
			createdAt: Number(status.createdAt ?? 0),
			finishedAt: Number(status.finishedAt ?? 0),
			bundleFile,
		});
	}
	return refs;
}

export async function readBundledSubagentRun(bundleDir, bundleFile) {
	if (!bundleDir || !bundleFile) return null;
	const name = basename(String(bundleFile));
	if (!name || name !== String(bundleFile).replace(/\\/g, "/").split("/").pop()) return null;
	const raw = await readFile(join(String(bundleDir), name));
	const parsed = JSON.parse(gunzipSync(raw).toString("utf8"));
	return parsed && typeof parsed === "object" ? parsed : null;
}
