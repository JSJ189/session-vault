# 会话归档箱 · session-vault

keel（`keel-agent` `apiVersion: 2`，Node ≥ 22.5）跨引擎无损会话归档插件：让历史会话不再只能在「左栏爆满」和「物理删盘不可恢复」之间二选一。

## 核心特性

- **双模式可选**：
  - **主动归档（默认）**：零后台磁盘占用，通过会话右键菜单「归档此会话」、批量归档弹窗或手动/定时规则归档。
  - **防误删影子保护（可选）**：设置 `protectionMode = "shadow"` 后，同盘采用硬链接（零额外空间）、跨盘降级 gzip 快照守护活跃会话；误点 keel 原生删除按钮也能在「回收站（Trash）」一键无损复活。
- **跨引擎全支持**：
  - **Pi 内置引擎**（`.jsonl`）：完整保留消息树、标题（`session_info`）、`nativeCli` 标记与 `parentSession`。
  - **Universal 全部外部引擎**（`agy`、`claude` / cc、`codex`、`opencode`、`dsh` 等）：按路径或 `convId` 定位，完整保留 `driverSessionId`、`cwd`、`pinned` 与统计；绝不触碰外部 CLI 原生目录。
- **分支对话全覆盖**：
  - **文件内树状分支**（编辑重问 / 回滚）：原样 gzip 保留全部叶子，FTS5 同时索引主枝与历史侧枝（标注 `[历史侧枝]`），阅读器支持切换查看任意分支。
  - **跨文件派生分支（Fork）**：自动维护家族血缘图谱，支持单条归档或连同空闲分支家族一并归档，恢复后父子路径自动重连。
- **主对话与子代理分层联动**：
  - 区分 `main` / `fork` / `subagent`；归档主对话时自动打包其关联的 `subagent-runs` 执行快照（防止宿主满 200 条滚动淘汰后丢失），并支持随主对话一并归档/恢复空闲的持久化子代理。
- **Agent 原生可检索**：
  - 注册 2 个只读工具 `archive_search` 与 `archive_read`（Pi 原生注入，Universal 引擎经内部 `pi_host` MCP 桥自动暴露），基于 SQLite FTS5 trigram + 短词兜底，支持中英文全文检索、主对话加权降噪、分页/关键词窗口与子代理快照读取。
- **卸载不丢资产**：
  - 归档实体与审计清单独立存放在 `<dataDir>/session-archives/`（可用 `vaultDir` 自定义），卸载插件时宿主仅清 `plugin-data/session-vault/` 派生索引，核心归档资产完整保留且可一键重建索引。

## 存储布局

```text
~/.keel/session-archives/              # 持久资产仓（卸载插件不删）
├── vault/
│   ├── pi/<cwd-slug>/<file>.jsonl.gz
│   ├── universal/<engine>/<cwdHash>/<convId>.json.gz
│   └── subagent-bundles/<archiveId>/<runId>.json.gz
├── trash/                             # 防误删影子保护回收站
├── shadow/                            # 硬链接 / 增量影子目录（仅 shadow 模式）
└── vault-manifest.jsonl               # 只追加自描述清单

~/.keel/plugin-data/session-vault/   # 派生索引（可随时重建）
├── archive.sqlite                     # SQLite WAL + FTS5 trigram
└── shadow-state.json
```

## 安装

- **插件市场**：keel 设置 → 界面插件 → 插件市场，搜「会话归档箱」。
- **手动添加**：插件来源填 `JSJ189/session-vault`（只支持公开仓库）。
- **本地开发**：把仓库链接或复制到 `~/.keel/plugins/session-vault`，在 keel 里重载插件并刷新浏览器即可生效。

## 本地验证与测试

```powershell
# 全量单元测试（核心 + 服务端集成 + 客户端）
node --test tests/*.test.mjs

# 客户端导入边界自检
npm run check:imports
```

完整接口与架构约束见 [docs/CONTRACT.md](./docs/CONTRACT.md)。
