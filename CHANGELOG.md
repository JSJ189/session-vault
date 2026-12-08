# Changelog

## 1.1.1 (2026-12-09)

- 修复「已归档过的会话再点归档」只报「找不到会话」：源文件由本插件删除后，宿主左栏/统一索引仍留着那行，现在会回查索引并提示「已在归档箱（标题），左栏那行是宿主缓存」，不再计入失败。
- 接口层面区分新状态：`POST /api/v1/archive` 对已归档目标返回 `{ ok:true, code:"already-archived", alreadyArchived:[...] }`。

## 1.1.0 (2026-12-06)

- 新增恢复前目录预检（`GET /api/v1/items/:id` 返回 `cwdExists`，新增 `POST /api/v1/restore/preflight` 单条/批量预检）。
- 新增跨目录迁移恢复：原项目目录被删除或改名时，可把 Pi / Universal 会话迁移到任意已存在项目目录；Pi 仅改写 session 头部 `cwd`，其余字节逐行保留；Universal 同步 `cwd`、必要时更新 `id` 并默认清除 `driverSessionId`。
- 迁移恢复默认保留归档箱原始压缩包（`keepCopy: true`），并同步改写随附 `subagent-runs` 快照的 `cwd` / `parentSessionFile`。
- 阅读器新增「原目录缺失」角标与琥珀色提醒横幅；恢复时弹出迁移选择弹窗，支持候选项目下拉、手填路径、保留副本与「留在归档箱」。
- 新增错误码 `cwd-missing` / `target-cwd-missing` / `invalid-session` 及中英文案，保持 `zh`/`en` 键对称。

- 归档主对话不再无条件全量扫描 1000+ 会话（约 9 秒）：只有运行账本命中或转录里出现 `subagent` / `delegate` / `conversation` 工具调用时才扫描并级联子代理，普通归档降到百毫秒级。
- 右键「归档此会话」先弹「正在归档并压缩…」，宿主缺 `sessions.refresh` 时弹带「立即刷新 / 稍后」按钮的通知条（`keel-agent@0.130.1` 无此接口）。
- 写操作（归档 / 恢复 / 预检 / 彻底删除 / 重建索引）HTTP 超时从 10 秒放宽到 120 秒，避免大会话被客户端误报失败而服务端已归档。

- 批量归档弹窗默认只扫当前项目（`projectDir` 直接进项目会话目录），新增「扫描全部项目（约 9 秒）」开关；实测当前项目 341 ms、全部项目 8.2 s。
- 新增进程内摘要缓存（mtime+size 失效，只存列表字段，不含 turns）：当前项目热查询 16 ms、全部项目热查询约 0.5 s。
- 扫描排除 `observation-pack` / `objects` 目录：461 个 `ledger.jsonl` 曾被当成「未命名会话」混入活跃列表；无 Pi 会话头的文件一律拒绝归档（`invalid-session`）。实测 1013 个 `.jsonl` 里只有 559 个是真会话。
## 1.0.0 (2026-12-05)

- 初始发布 `session-vault`（会话归档箱）keel 插件（`apiVersion: 2`，零第三方运行时依赖）。
- 完整支持 Pi（含文件内多分支树与跨文件 fork 血缘）与全 Universal 引擎（`agy` / `claude` / `codex` / `opencode` / `dsh`）无损 gzip 归档与 SHA-256 校验恢复。
- 支持主对话与子代理分层归档，自动打包关联 `subagent-runs` 快照。
- 内置 SQLite WAL + FTS5 trigram 全文检索（中英文与短词兜底）及只读 Agent 工具 `archive_search` / `archive_read`。
- 默认主动归档模式，可选开启防误删影子保护（同盘硬链接 / 跨盘快照 + Trash 回收站）。
- 提供智能归档规则（强制 Dry-run 预览）与响应式三栏只读工作台（中英双语、主题自适应）。
