# session-vault（会话归档箱）实施合同 · v1.0

> 状态：唯一接口真相源 | 目标宿主：`keel-agent` (`apiVersion: 2`, Node ≥ 22.5)
> 任何模块实现与测试必须严格遵守本合同；发现偏差以本合同为准。

---

## 一、硬约束（违反即返工）

1. **零新增 npm 运行时依赖**：只使用 Node 内置模块（`node:sqlite`、`node:zlib`、`node:crypto`、`node:fs`、`node:fs/promises`、`node:path`、`node:os`、`node:worker_threads`、`node:url`）和本插件 vendored SDK（`./sdk/*` 与 `./client/sdk/*`）。
2. **双层存储与卸载安全**：
   - **持久资产仓（卸载插件绝不丢失）**：默认 `<dataDir>/session-archives/`（可用设置项 `vaultDir` 覆盖）。结构：
     ```text
     <vaultDir>/
     ├── vault/
     │   ├── pi/<cwd-slug>/<filename>.jsonl.gz
     │   ├── universal/<engine>/<cwdHash>/<convId>.json.gz
     │   └── subagent-bundles/<archiveId>/           # 随主对话打包的 subagent-runs 快照（gzip）
     ├── trash/
     │   └── <trashId>.gz                            # 防误删影子保护回收站
     ├── shadow/                                     # 硬链接或增量快照影子目录（仅 shadow 模式）
     └── vault-manifest.jsonl                        # 只追加 JSONL 审计与自描述恢复清单
     ```
   - **派生索引层（可随时从资产仓重建）**：`<dataDir>/plugin-data/session-vault/archive.sqlite`（WAL 模式）。
3. **主线程 ≤ 16ms**：批量扫描、大文件解析、gzip 压缩/解压批处理、FTS5 重建索引、规则批量执行与影子巡检必须支持在后台（`worker_threads` 或异步分片 + `setImmediate`）运行，不阻塞宿主事件循环。
4. **热路径禁止 `host.getSettings()`**：只在 `activate()` 和 `onSettingsChanged` 时读设置并缓存到内存快照。
5. **路由契约（keel 宿主硬约束）**：`server/plugins.js` 的 `host.route` **只支持精确匹配和尾部 `/*` 前缀匹配，不支持 `:id` 参数占位符**！所有带 id 的路由必须注册为 `GET /api/v1/items/*`、`POST /api/v1/items/*` 等，并在处理器里从 `req.pluginPath` 解析路径段。所有 HTTP 接口统一返回 HTTP 200 + `{ ok: boolean, code?, error?, ... }`（导出下载流除外），不抛未捕获 500。
6. **客户端边界**：所有浏览器端代码必须严格放在 `client/` 目录内，客户端入口只导入 `./sdk/client.mjs` 和同目录 `./*.mjs`，禁止任何 Node 内置模块或越界相对导入；必须通过 `plugin-sdk/import-check.mjs` 检查零 error/warning。
7. **安全红线**：
   - **运行中双保险**：绝不归档正在运行/流式输出中的会话（检查活跃对话状态 + `mtime` 10 秒防抖窗口，除非显式 `force: true` 跳过 `mtime` 检查但仍禁止归档 `isStreaming: true`）。
   - **原子落盘**：归档必须先写临时 `.gz` → 解压校验 + 计算 SHA-256 对比原文件 SHA-256 → 原子 `rename` 到最终位置 → 写 `vault-manifest.jsonl` 和 SQLite → **最后才 `unlink` 源文件**（绝不使用跨盘会报 `EXDEV` 的直接 `rename`）。
   - **无损恢复**：恢复时解压到临时文件 → 校验 SHA-256 → 目标路径不存在则原子移回；若目标路径已存在同名文件，绝不静默覆盖，自动生成带 `-restored-<shortId>` 后缀的新文件（或按 `conflictPolicy: "error" | "rename"` 处理，默认 `"rename"`）并返回实际恢复路径。
   - **外部引擎隔离**：对 `agy`/`claude`/`codex`/`opencode`/`dsh` 等 Universal 引擎，**只归档/恢复 keel 侧的 `<dataDir>/universal-sessions/<engine>/<cwdHash>/<convId>.json`**，绝不触碰外部 CLI 原生目录（`~/.claude`、`~/.codex`、`~/.gemini` 等），且完整保留 `driverSessionId`。

---

## 二、目录与文件归属

```text
session-vault/
├── manifest.json                 # [主控] 插件清单
├── package.json                  # [主控] ESM + node --test 脚本
├── docs/CONTRACT.md              # [主控] 本实施合同
├── sdk/                          # [主控] 服务端 vendored SDK (index.mjs, client.mjs, client-utils.mjs, testing.mjs, import-check.mjs)
├── client/
│   ├── sdk/                      # [主控] 客户端 vendored SDK (client.mjs, client-utils.mjs, index.mjs)
│   ├── entry.mjs                 # [Track C] 客户端主入口 + preload onUiAction 桥 + 视图挂载
│   ├── api.mjs                   # [Track C] HTTP 客户端（AbortSignal + 代数守卫）
│   ├── dict.mjs                  # [Track C] 中英双语字典（createPluginI18n）
│   ├── dom.mjs                   # [Track C] 轻量 DOM 辅助（无整页 innerHTML，防 XSS）
│   ├── layout.mjs                # [Track C] 主题自适应样式（.sa-*，仅宿主 CSS 变量）与骨架
│   └── reader.mjs                # [Track C] 只读对话渲染器（分支切换 + 子代理折叠 + 工具摘要）
├── lib/
│   ├── paths.mjs                 # [Track A] 路径解析（dataDir/sessionsDir/universalDir/subagentRunsDir/vaultDir/stateDir）
│   ├── schema.mjs                # [Track A] SQLite WAL DDL + FTS5 trigram + 索引
│   ├── store.mjs                 # [Track A] SQLite 读写（items / lineage / fts / rules / trash / meta）
│   ├── adapters/
│   │   ├── pi.mjs                # [Track A] Pi JSONL 适配器（树状分支/fork/nativeCli/usage/session_info）
│   │   ├── universal.mjs         # [Track A] Universal JSON 适配器（agy/claude/codex/opencode/dsh/subagent/血缘指纹）
│   │   ├── subagent-runs.mjs     # [Track A] ~/.keel/subagent-runs 账本扫描与按 parentSessionFile 关联打包
│   │   └── index.mjs             # [Track A] 统一引擎发现、定位、解析与 NormalizedSession 导出
│   ├── vault.mjs                 # [Track A] 原子归档、家族归档、主从联动打包、无损恢复、彻底清除、manifest 重建
│   ├── export.mjs                # [Track A] Markdown 与原始格式导出
│   ├── rules.mjs                 # [Track B] 智能归档规则引擎（筛选 + Dry-run 预览 + 批量执行）
│   ├── shadow.mjs                # [Track B] 防误删影子保护（同盘 hardlink / 跨盘 gzip + 消失检测转 Trash + 容限淘汰）
│   ├── agent-tools.mjs           # [Track B] Agent 只读工具（archive_search + archive_read）
│   └── worker.mjs                # [Track B] 后台批处理调度（worker_threads 入口与主线程桥接）
├── index.mjs                     # [Track B] 服务端插件入口（activate/deactivate/路由/UI 槽/定时巡检/后台任务）
└── tests/
    ├── core.test.mjs             # [Track A] 适配器、分支树、子代理打包、归档/恢复校验、FTS5 中英文搜索、重建索引测试
    ├── server.test.mjs           # [Track B] createMockHost 插件激活、路由、Agent 工具、规则 Dry-run、Shadow 防误删复活测试
    └── client.test.mjs           # [Track C] 客户端导入检查、词典完整度、API 客户端、纯状态/渲染逻辑测试
```

---

## 三、标准数据模型（NormalizedSession 与 SQLite Schema）

### 3.1 `NormalizedSession`（所有 `EngineAdapter` 的统一输出）

```ts
interface NormalizedTurn {
  id: string;
  parentId: string | null;
  branchId: string;           // 所属分支叶子 id（单线性对话为 "main"）
  isMainBranch: boolean;      // 是否位于主/活跃分支
  role: "user" | "assistant" | "tool" | "system" | "custom";
  timestamp: number;          // UTC ms
  text: string;               // 提取出的纯文本（供展示与 FTS5 索引）
  thinking?: string;          // 思考摘要（截断上限 4000 字符）
  toolCalls?: Array<{ name: string; summary: string; isError?: boolean }>;
  model?: string;
}

interface NormalizedBranch {
  leafId: string;
  isMain: boolean;
  messageCount: number;
  lastTimestamp: number;
  label: string;
}

interface NormalizedSession {
  engine: string;             // "pi" | "agy" | "claude" | "codex" | "opencode" | "dsh" | ...
  adapter: "pi" | "universal";
  sessionId: string;          // Pi header.id 或 Universal conv.id
  originalPath: string;       // 磁盘绝对路径
  cwd: string;
  cwdSlug: string;            // 归档存储子目录安全名
  title: string;
  firstMessage: string;
  role: "main" | "fork" | "subagent";
  pinned: boolean;
  isNativeCli: boolean;
  parentSessionPath: string | null;   // Pi header.parentSession
  parentConvId: string | null;        // Universal subagentParentId 或推断父会话 id
  driverSessionId: string | null;     // Universal driverSessionId
  subagentMeta: {
    type?: string;
    template?: string;
    prompt?: string;
    model?: string;
  } | null;
  createdAt: number;
  updatedAt: number;
  messageCount: number;
  branchCount: number;
  branches: NormalizedBranch[];
  turns: NormalizedTurn[];            // 含主枝和所有侧枝，供索引和只读阅读
  rawBytes: number;
  sha256: string;
  fingerprint: string;                // 首条用户消息 + cwd 前缀哈希，用于 Universal fork 血缘关联
}
```

### 3.2 SQLite Schema（`lib/schema.mjs`，`SCHEMA_VERSION = 1`）

```sql
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA busy_timeout = 5000;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS meta (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS archives (
  id TEXT PRIMARY KEY,                     -- 稳定归档 ID，如 "arc_<ts>_<rand8>"
  bucket TEXT NOT NULL DEFAULT 'vault',    -- 'vault' | 'trash'
  engine TEXT NOT NULL,                    -- 'pi' | 'agy' | 'claude' | 'codex' | ...
  adapter TEXT NOT NULL,                   -- 'pi' | 'universal'
  role TEXT NOT NULL,                      -- 'main' | 'fork' | 'subagent'
  session_id TEXT NOT NULL,
  cwd TEXT NOT NULL,
  title TEXT NOT NULL,
  first_message TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',        -- 摘要（首条用户+最终回复提炼，或用户/AI 备注）
  tags_json TEXT NOT NULL DEFAULT '[]',
  pinned INTEGER NOT NULL DEFAULT 0,
  is_native_cli INTEGER NOT NULL DEFAULT 0,
  original_path TEXT NOT NULL,
  blob_rel_path TEXT NOT NULL,             -- 相对于 <vaultDir> 的 .gz 路径
  raw_bytes INTEGER NOT NULL DEFAULT 0,
  gz_bytes INTEGER NOT NULL DEFAULT 0,
  sha256 TEXT NOT NULL,
  message_count INTEGER NOT NULL DEFAULT 0,
  branch_count INTEGER NOT NULL DEFAULT 1,
  parent_session_path TEXT,
  parent_conv_id TEXT,
  parent_archive_id TEXT,                  -- 若父会话也在归档库中，指向其 archive.id
  lineage_root_id TEXT NOT NULL,           -- 家族根标识（便于按分支家族聚合）
  driver_session_id TEXT,
  subagent_meta_json TEXT,
  subagent_runs_count INTEGER NOT NULL DEFAULT 0,
  subagent_bundle_rel_path TEXT,           -- 随主对话打包的 subagent-runs 目录相对路径
  fingerprint TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  archived_at INTEGER NOT NULL,
  expires_at INTEGER,                      -- Trash 项自动过期时间，vault 项为 NULL
  reason TEXT NOT NULL DEFAULT 'manual'    -- 'manual' | 'rule' | 'cascade' | 'shadow_deleted'
);

CREATE INDEX IF NOT EXISTS ix_archives_bucket_time ON archives(bucket, archived_at DESC);
CREATE INDEX IF NOT EXISTS ix_archives_cwd ON archives(bucket, cwd, archived_at DESC);
CREATE INDEX IF NOT EXISTS ix_archives_engine ON archives(bucket, engine, archived_at DESC);
CREATE INDEX IF NOT EXISTS ix_archives_role ON archives(bucket, role, archived_at DESC);
CREATE INDEX IF NOT EXISTS ix_archives_lineage ON archives(lineage_root_id);
CREATE INDEX IF NOT EXISTS ix_archives_session_id ON archives(session_id);
CREATE INDEX IF NOT EXISTS ix_archives_orig_path ON archives(original_path);

CREATE TABLE IF NOT EXISTS subagent_run_refs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  archive_id TEXT NOT NULL REFERENCES archives(id) ON DELETE CASCADE,
  run_id TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  template TEXT,
  type TEXT NOT NULL DEFAULT 'general',
  model TEXT,
  state TEXT NOT NULL DEFAULT 'done',
  prompt_preview TEXT NOT NULL DEFAULT '',
  output_preview TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL DEFAULT 0,
  finished_at INTEGER NOT NULL DEFAULT 0,
  bundle_file TEXT NOT NULL                -- 相对于 subagent_bundle_rel_path 的文件名
);
CREATE INDEX IF NOT EXISTS ix_subagent_refs_archive ON subagent_run_refs(archive_id);

-- 全文检索表（主枝 + 侧枝独立成行，便于精准标注命中是否在侧枝）
CREATE TABLE IF NOT EXISTS archive_chunks (
  chunk_id INTEGER PRIMARY KEY AUTOINCREMENT,
  archive_id TEXT NOT NULL REFERENCES archives(id) ON DELETE CASCADE,
  branch_id TEXT NOT NULL DEFAULT 'main',
  is_main_branch INTEGER NOT NULL DEFAULT 1,
  turn_index INTEGER NOT NULL DEFAULT 0,
  role TEXT NOT NULL,                      -- 'user' | 'assistant' | 'subagent_run'
  title TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_chunks_archive ON archive_chunks(archive_id);

-- Node 24 内置 SQLite 支持 trigram，中英文子串均可毫秒级检索；1-2 字短查询自动回退 LIKE
CREATE VIRTUAL TABLE IF NOT EXISTS archive_fts USING fts5(
  title,
  content,
  content='archive_chunks',
  content_rowid='chunk_id',
  tokenize='trigram'
);

CREATE TRIGGER IF NOT EXISTS archive_chunks_ai AFTER INSERT ON archive_chunks BEGIN
  INSERT INTO archive_fts(rowid, title, content) VALUES (new.chunk_id, new.title, new.content);
END;
CREATE TRIGGER IF NOT EXISTS archive_chunks_ad AFTER DELETE ON archive_chunks BEGIN
  INSERT INTO archive_fts(archive_fts, rowid, title, content) VALUES ('delete', old.chunk_id, old.title, old.content);
END;

CREATE TABLE IF NOT EXISTS rules (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 0,
  scope_cwd TEXT NOT NULL DEFAULT '*',     -- '*' 表示所有项目，或指定绝对路径
  engines_json TEXT NOT NULL DEFAULT '["*"]',
  target_role TEXT NOT NULL DEFAULT 'all', -- 'all' | 'main' | 'fork' | 'subagent'
  older_than_days INTEGER NOT NULL DEFAULT 30,
  max_messages INTEGER,                    -- 非空时仅匹配消息数 <= max_messages（清理空白/短会话）
  keep_latest_per_project INTEGER DEFAULT 0,
  skip_pinned INTEGER NOT NULL DEFAULT 1,
  include_subagents INTEGER NOT NULL DEFAULT 1,
  last_run_at INTEGER,
  last_archived_count INTEGER NOT NULL DEFAULT 0
);
```

---

## 四、核心引擎契约

### 4.1 `lib/paths.mjs`
- `resolvePaths(host, settings)` 返回：
  - `dataDir`: `host.dataDir || join(homedir(), ".keel")`
  - `sessionsDir`: `settings.sessionsDir?.trim() || process.env.PI_CODING_AGENT_SESSION_DIR?.trim() || join(process.env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), ".pi", "agent"), "sessions")`
  - `universalDir`: `join(dataDir, "universal-sessions")`
  - `subagentRunsDir`: `join(dataDir, "subagent-runs")`
  - `vaultDir`: `settings.vaultDir?.trim() || join(dataDir, "session-archives")`
  - `stateDir`: `join(dataDir, "plugin-data", "session-vault")`
  - `dbPath`: `join(stateDir, "archive.sqlite")`

### 4.2 `lib/adapters/`
- `pi.mjs`：
  - 扫描 `sessionsDir` 下所有 `.jsonl`（兼容 Windows 路径大小写与中文目录名）；
  - 解析首行 `type === "session"`（`id`, `cwd`, `timestamp`, `parentSession`），`session_info`（最后一条有效 `name`），`custom` (`nativeCli`)，`message`（`id`, `parentId`, `timestamp`, `role`, `content`）；
  - **构树**：按 `id`/`parentId` 找出所有叶子，采用与 keel `session-branch.js` 一致的活跃分支判定（优先包含最近 `pi-web-ui:reask`，否则按 `lastMessageTimestamp` → `messageCount` → `totalEntries`），主枝标记 `isMainBranch: true`，其余叶子独有节点标为侧枝 `isMainBranch: false`；
  - `role` 判定：有 `parentSession` → `"fork"`；文件位于 `subagent-sessions` 或自定义标记为子代理 → `"subagent"`；否则 `"main"`。
- `universal.mjs`：
  - 扫描 `universalDir/<engine>/<cwdHash>/*.json`（自动发现全部引擎子目录：`agy`、`claude`、`codex`、`opencode`、`dsh` 等）；
  - 兼容前端传来的目标标识：**Universal 历史行在前端的 `target.id` 可能是 `convId`（不是文件路径！）**，必须提供 `locateUniversalSession(universalDir, pathOrConvId, engineHint?)` 按文件路径或 `convId` 精确定位到具体 `.json`；
  - `role` 判定：`data.isSubagent === true` → `"subagent"`；标题带 `(分支)` / `(fork)` 或 `forkFrom` → `"fork"`；否则 `"main"`；
  - 完整保留 `driverSessionId`、`pinned`、`cwd`、`stats`、`subagentParentId`。
- `subagent-runs.mjs`：
  - 扫描 `subagentRunsDir/<runId>/status.json`（及可选 `events.jsonl`），按规范化后的 `parentSessionFile`（Windows 忽略大小写与斜杠差异）或 `cwd` 关联到主对话；
  - 归档主对话时，将命中的 `subagent-runs` 目录打包复制到 `<vaultDir>/vault/subagent-bundles/<archiveId>/<runId>.json.gz`（**不删除原 `subagent-runs` 目录**，因为宿主自己做 200 条滚动清理，插件只做永久留存快照）。

### 4.3 `lib/vault.mjs`
必须导出并严格满足原子性与校验：
- `archiveSession(ctx, req)`：
  - `req = { target, engine?, includeFamily?: boolean, includeSubagents?: boolean, reason?: "manual"|"rule"|"cascade", forceMtime?: boolean, tags?: string[] }`
  - 流程：定位磁盘文件 → 运行中双检（`isRunning(pathOrId)` 拒绝；非 `forceMtime` 时 `mtime` 距今 < 10s 拒绝）→ 解析 `NormalizedSession` → 若 `includeSubagents !== false` 且 `role !== "subagent"`，自动收集关联 `subagent-runs` 和空闲持久化子代理 → 写入 `<blob>.tmp` gzip → 回读解压比对 `sha256` → 原子 `rename` → 追加 `vault-manifest.jsonl` → 写入 SQLite（`archives` + `archive_chunks` + `subagent_run_refs`，更新家族 `parent_archive_id`）→ 最后 `unlink` 源文件。
  - 若 `includeFamily === true`，同时查找同项目同血缘的其他空闲分支一并归档（运行中的跳过并在结果中汇报 `skippedRunning`）。
- `restoreArchive(ctx, archiveId, opts)`：
  - `opts = { conflictPolicy?: "rename" | "error", restoreSubagents?: boolean }`
  - 解压 `.gz` 到临时文件 → 校验 `sha256` 与入库记录一致 → 确保目标父目录存在 → 移到 `original_path`（若已存在且 `conflictPolicy === "rename"`，写入带 `-restored-<shortId>` 的同目录新文件）→ 更新 manifest（追加 `op: "restore"`）并从 SQLite 移除（或按 `keepCopy?: boolean` 决定是否保留归档副本，默认移出归档箱；若 `bucket === "trash"` 同理复活）。
- `purgeArchive(ctx, archiveId)`：彻底删除 `.gz`、`subagent-bundles`、SQLite 记录，并在 `vault-manifest.jsonl` 记录 `op: "purge"`。
- `rebuildIndexFromVault(ctx)`：当 `archive.sqlite` 缺失或用户点击「重建索引」时，遍历 `vault/`、`trash/` 与 `vault-manifest.jsonl`，重新解析所有 `.gz` 恢复完整 SQLite + FTS5 索引（验证数据永不绑死在 DB 里）。

### 4.4 `lib/shadow.mjs`（防误删影子保护）
- 仅在 `protectionMode === "shadow"` 时激活。
- `syncShadow(ctx)`：扫描 Pi & Universal 活跃会话目录：
  - 为每个活跃文件在 `<vaultDir>/shadow/<hash>` 建立影子副本：**优先 `fs.link`（同盘零空间硬链接）**；若 `EXDEV`/不支持硬链接则降级 gzip 备份；对 `mtime`/`ino` 变化的 Universal 文件更新硬链接指向最新 inode。
  - 检测「曾经在影子表里、现在原路径已消失、且**不在近期本插件归档/恢复白名单里**」的文件 → 自动将影子副本压缩转入 `<vaultDir>/trash/` 并写入 SQLite `bucket='trash', reason='shadow_deleted', expires_at=now + trashRetentionDays*86400_000`，同时清理影子项。
- `sweepTrash(ctx)`：清理超过 `expires_at` 或超出 `shadowMaxMb` 配额的最旧 `trash` 条目。

### 4.5 `lib/rules.mjs`（智能归档规则）
- 内置 3 条默认规则模板（出厂全部 `enabled: false`，绝不未经同意静默归档）：
  1. `old-unpinned`：超过 30 天未活动且未置顶的主对话/分支
  2. `short-noise`：超过 7 天、未置顶且消息数 ≤ 2 的空白/测试对话
  3. `done-subagents`：超过 7 天且已结束的持久化子代理会话
- `previewRule(ctx, ruleOrId)`：只读 Dry-run，返回 `{ matchedCount, totalBytes, skippedRunning, items: [{ path, engine, role, title, cwd, updatedAt, messageCount, bytes }] }`。
- `executeRule(ctx, ruleOrId)`：先跑 preview，再逐条调用 `archiveSession(..., { reason: "rule" })`，返回 `{ archivedCount, skippedRunning, errors }`。

### 4.6 `lib/agent-tools.mjs`（Agent 只读工具）
通过 `host.registerAgentTool(...)` 注册以下 2 个只读工具（Pi 原生注入，Universal 经内部 MCP 桥自动暴露）：

1. **`archive_search`**
   - 参数：`{ query?: string, cwd?: string, scope?: "project" | "all", engine?: string, role?: "main" | "fork" | "subagent" | "all", includeSubagents?: "none" | "linked" | "all", includeTrash?: boolean, fromTs?: number, toTs?: number, limit?: number }`
   - 默认：`scope: "project"`（若有当前 cwd 优先过滤，未传 cwd 则 `"all"`），`includeSubagents: "linked"`（主对话与分支加权排前，避免子代理刷屏），`includeTrash: false`，`limit: 10`（上限 30）。
   - 搜索算法：
     - `query.trim().length >= 3`：走 `archive_fts MATCH` + `bm25()` 排序 + `snippet()`，按 `archive_id` 去重聚合，主对话/主枝加权，侧枝命中标注 `inSideBranch: true`；
     - `query.trim().length` 为 1–2 字符：走 `archive_chunks` 的 `LIKE` 兜底；
     - `query` 为空：按 `archived_at DESC` 列出最近归档。
   - 返回：结构化 JSON 文本（含 `total`, `items: [{ archiveId, title, engine, role, cwd, archivedAt, updatedAt, messageCount, branchCount, subagentRunsCount, snippet, inSideBranch, lineageRootId }]`）。

2. **`archive_read`**
   - 参数：`{ archiveId: string, mode?: "summary" | "turns" | "around_match", query?: string, branchId?: string, offset?: number, limit?: number, includeToolResults?: boolean, subagentRunId?: string }`
   - 默认：`mode: "turns"`, `offset: 0`, `limit: 20`（上限 50），`includeToolResults: false`。
   - 返回：会话元信息、分支列表、关联子代理运行清单（`subagentRuns`）、按范围裁剪的消息轮次（每条消息有合理字符预算防止爆上下文；传 `subagentRunId` 时读取对应子代理账本快照详情）。

---

## 五、HTTP API v1（服务端 ↔ 客户端）

所有接口挂载在 `/plugins-api/session-vault/api/v1/...`，**必须严格遵守 `host.route` 的精确或 `/*` 通配规则**：

| 方法 | 注册路径 | 作用 |
|---|---|---|
| `GET` | `/api/v1/meta` | 状态摘要（vault/trash 数量、占用与压缩节省字节、各引擎/项目/角色统计、protectionMode、shadow 状态、degraded 原因） |
| `GET` | `/api/v1/active` | 扫描当前活跃会话列表（用于批量归档选择器与血缘关联，支持 `?cwd=&engine=&role=`） |
| `GET` | `/api/v1/items` | 检索与分页列出归档/回收站（`?bucket=vault\|trash&q=&cwd=&engine=&role=&lineage=&limit=&offset=`） |
| `GET` | `/api/v1/items/*` | 解析 `req.pluginPath`：`/api/v1/items/<id>` 返回详情+只读消息+分支+子代理清单；`/api/v1/items/<id>/export?format=md\|raw` 流式/文本下载；`/api/v1/items/<id>/subagent/<runId>` 读取子代理快照 |
| `POST` | `/api/v1/archive` | 归档单条或多条会话（body: `{ targets: [{ pathOrId, engine? }], includeFamily?, includeSubagents?, tags? }`） |
| `POST` | `/api/v1/restore` | 恢复归档或回收站条目（body: `{ archiveId, conflictPolicy?, restoreSubagents?, keepCopy? }`） |
| `POST` | `/api/v1/purge` | 彻底清除（body: `{ archiveIds: string[] }`） |
| `POST` | `/api/v1/items/*` | `/api/v1/items/<id>/meta` 更新标题/标签/备注 |
| `POST` | `/api/v1/rebuild` | 从 `<vaultDir>` 重建 SQLite + FTS5 索引 |
| `GET` | `/api/v1/rules` | 列出规则 |
| `POST` | `/api/v1/rules` | 新建/更新/删除规则、Dry-run 预览（`action: "upsert" \| "delete" \| "preview" \| "run"`） |
| `POST` | `/api/v1/shadow` | 手动触发一次影子同步/回收站清理（`action: "sync" \| "sweep" \| "status"`） |

---

## 六、UI 集成与客户端契约

1. **Manifest UI 槽位**：
   - `contextmenu.session`：`id: "archive-session"`, `label: "归档会话"`, `labelEn: "Archive session"`, `action: "session-vault:archive-one"`, `when: ["!session.isRunning"]`, `order: 85`
   - `leftpanel.history.actions`：`id: "open-vault-from-history"`, `label: "会话归档箱"`, `labelEn: "Session Archive"`, `action: "session-vault:open"`, `order: 80`
   - `bottombar`：`id: "session-vault-badge"`, `label: "归档箱"`, `labelEn: "Archive"`, `action: "session-vault:open"`, `badge: "0"`, `order: 18`
   - `topbar.primary`：`id: "__view"`, `kind: "view"`, `view: "plugin:session-vault"`, `align: "end"`, `order: 25`
2. **Preload 交互闭环**：
   - `manifest.json` 设 `"preload": true` + `"view": true`（或用 `view: false` + 顶栏 `view: "plugin:session-vault"`，同 `usage-ledger` 实测可用写法——注意核对：keel 当 `view: true` 或 `topbar.primary` 注册 `kind: "view"` 时都会挂载 `client/entry.mjs` 的 `mount(el, ctx)`！采用与 `usage-ledger` 相同的 `view: false` + `preload: true` + `topbar.primary` `kind: "view", view: "plugin:session-vault"` + `export default defineView({ mount })` 最稳妥，且顶层 `onUiAction` 在 preload 时立刻注册）。
   - 用户右键某历史会话点「归档会话」→ `onUiAction("session-vault:archive-one", (_itemId, _val, target) => ...)` → 读 `target.id`（Pi 路径或 Universal convId）调 `POST /api/v1/archive` → 服务端通过 `host.notify("info", ...)` 反馈归档成功（并提示压缩率与可随时恢复；若含关联分支或正在运行则清晰提示）。
3. **三栏工作台界面（`client/`）**：
   - 顶栏：标题、空间统计（`已归档 N 条 · 原 X MB → 压缩后 Y MB · 省 Z%`）、模式状态徽标（主动归档 / 影子保护已开启）、`批量归档活跃会话`、`智能规则`、`重建索引` 按钮。
   - 左栏（筛选导航）：`归档箱 (Vault)` / `防误删回收站 (Trash)` 切换、角色筛选（全部 / 主对话 / 分支 / 子代理）、引擎筛选（Pi / agy / claude / codex / ...）、项目列表。
   - 中栏（检索与列表）：实时全文搜索框（带防抖）、支持按血缘家族折叠/展开（显示 `🌱 分支`、`🤖 N 个子代理` 徽标）、多选批量恢复/彻底清除、分页加载。
   - 右栏（只读阅读器）：显示完整元信息（引擎、项目、原路径、SHA-256、压缩比）、**文件内分支切换器**（当 `branchCount > 1` 时切换主枝/历史侧枝）、消息时间线、**关联子代理折叠区**（点击展开 `subagent-runs` 快照或跳转到已归档子代理）、操作按钮：`无损恢复`、`导出 Markdown`、`下载原始文件`、`彻底删除`。
   - 样式与语言：统一前缀 `.sa-*`，仅使用宿主 CSS 变量（`--bg`, `--bg-elev2`, `--border`, `--text`, `--text-dim`, `--accent`, `--green`, `--amber`, `--red`），亮暗主题自动适配；使用 `./sdk/client.mjs` 的 `createPluginI18n()` 自动跟随宿主中英文切换。

---

## 七、验收命令（必须全部通过）

```powershell
# 1. 语法检查（全部 .mjs）
Get-ChildItem -Recurse -Filter *.mjs | ForEach-Object { node --check $_.FullName; if ($LASTEXITCODE -ne 0) { exit 1 } }

# 2. SDK 客户端越界与导入自检
node --input-type=module -e "import { checkPluginImports } from './sdk/import-check.mjs'; const r = checkPluginImports(process.cwd()); console.log(JSON.stringify(r, null, 2)); if (!r.ok || (r.errors && r.errors.length)) process.exit(1);"

# 3. 全量单元测试（核心 + 服务端 + 客户端）
node --test tests/*.test.mjs
```
