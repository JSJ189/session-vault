import { createHash } from "node:crypto";
import { mkdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

/**
 * Resolve every directory the plugin touches from the host and a settings snapshot.
 * Settings are passed in explicitly so callers never read host.getSettings() on a hot path.
 */
export function resolvePaths(host, settings) {
	const config = settings && typeof settings === "object" ? settings : {};
	const hostDataDir = typeof host?.dataDir === "string" && host.dataDir.trim() ? host.dataDir.trim() : null;
	const dataDir = hostDataDir || join(homedir(), ".keel");

	const settingsSessionsDir = typeof config.sessionsDir === "string" ? config.sessionsDir.trim() : "";
	const envSessionsDir = typeof process.env.PI_CODING_AGENT_SESSION_DIR === "string" ? process.env.PI_CODING_AGENT_SESSION_DIR.trim() : "";
	const envAgentDir = typeof process.env.PI_CODING_AGENT_DIR === "string" ? process.env.PI_CODING_AGENT_DIR.trim() : "";
	const piAgentDir = envAgentDir || join(homedir(), ".pi", "agent");

	const universalDir = join(dataDir, "universal-sessions");
	const subagentRunsDir = join(dataDir, "subagent-runs");
	const settingsVaultDir = typeof config.vaultDir === "string" ? config.vaultDir.trim() : "";
	const vaultDir = settingsVaultDir || join(dataDir, "session-archives");
	const stateDir = join(dataDir, "plugin-data", "session-vault");

	return {
		dataDir,
		sessionsDir: settingsSessionsDir || envSessionsDir || join(piAgentDir, "sessions"),
		universalDir,
		subagentRunsDir,
		vaultDir,
		stateDir,
		dbPath: join(stateDir, "archive.sqlite"),
	};
}

/** Canonical comparison key for paths: forward slashes, and lowercase on Windows. */
export function normalizePathKey(p) {
	let key = String(p ?? "").replace(/\\/g, "/");
	while (key.includes("//")) key = key.replace(/\/\//g, "/");
	if (process.platform === "win32" || /^[a-zA-Z]:\//.test(key)) key = key.toLowerCase();
	if (key.length > 1 && key.endsWith("/")) key = key.slice(0, -1);
	return key;
}

/** True when the given path is an existing directory; never throws. */
export async function isExistingDir(p) {
	if (typeof p !== "string" || !p.trim()) return false;
	try {
		const info = await stat(resolve(p));
		return info.isDirectory();
	} catch {
		return false;
	}
}

/**
 * keel-agent project key, mirrored from `keel-agent/dist/packages/keel/src/projects-schema.js`.
 * Windows keeps the native backslashes (lowercased), exactly like the real
 * `~/.keel/universal-sessions/agy/<hash>` layout.
 */
export function keelNormalizePathKey(p) {
	const input = String(p ?? "");
	if (input.startsWith("ssh://")) return input;
	if (process.platform === "win32") return resolve(input).toLowerCase();
	if (/^[a-zA-Z]:[\\/]/.test(input)) {
		const drive = input.slice(0, 2);
		const rest = input
			.slice(2)
			.replace(/\\/g, "/")
			.replace(/\/+/g, "/")
			.replace(/\/+$/, "");
		return `${drive}${rest}`.toLowerCase();
	}
	return resolve(input);
}

/** Pi session directory for a cwd, mirrored from `getDefaultSessionDirPath`. */
export function encodePiSessionDir(sessionsDir, cwd) {
	const resolvedCwd = resolve(String(cwd));
	const safePath = `--${resolvedCwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
	return join(sessionsDir, safePath);
}

/** Universal session directory for an engine + cwd, mirrored from `UniversalSessionStore.cwdDir`. */
export function encodeUniversalSessionDir(universalDir, engine, cwd) {
	const safeEngine = String(engine || "universal").replace(/[^a-zA-Z0-9_-]/g, "_");
	const hash = createHash("sha256").update(keelNormalizePathKey(cwd)).digest("hex").slice(0, 16);
	return join(universalDir, safeEngine, hash);
}

/** Filesystem-safe, collision-resistant slug for a cwd or session identifier. */
export function safeSlug(s) {
	const input = String(s ?? "").trim();
	if (!input) return "root";
	const cleaned = input
		.replace(/[\\/:*?"<>|]+/g, "-")
		.replace(/[^\p{L}\p{N}._-]+/gu, "-")
		.replace(/-+/g, "-")
		.replace(/^[-.]+|[-.]+$/g, "")
		.slice(0, 48);
	const base = cleaned || "root";
	if (base === input.toLowerCase() && base.length < 48) return base;
	const hash = createHash("sha256").update(input).digest("hex").slice(0, 8);
	return `${base}-${hash}`;
}

export async function ensureDir(p) {
	await mkdir(p, { recursive: true });
	return p;
}

/** Stable lineage fingerprint: first user message plus normalized project cwd prefix. */
export function computeFingerprint(cwd, firstUserText) {
	const text = String(firstUserText ?? "")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, 400);
	return createHash("sha256").update(`${normalizePathKey(cwd)}\u0000${text}`).digest("hex").slice(0, 32);
}
