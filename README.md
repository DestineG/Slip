# Slip（轻笺）

面向 AI 时代的极简 Windows 桌面工作记忆便签（Agent-Native Minimalist Desktop Scratchpad）。

- **彻底独立解耦**：无外部业务概念、无登录、无云同步、无内置 AI；断网独立运行亦是极佳的桌面便签。
- **人机共享桌面**：单一 Rust `slip-core` 存储引擎（OS 文件锁 + 乐观锁 `rev` CAS + 原子落盘 + 块级 Diff/三方合并 + 30 天历史快照），同时服务 Tauri v2 桌面浮窗与通用 `slip-mcp` / `slip` CLI。

## 结构
- `docs/00-design.md`：五层自顶向下产品与协议设计规范
- `crates/slip-core`：单一真相源文档引擎与并发存储核心
- `crates/slip-cli`：`slip` 命令行工具（JSON stdin/stdout）
- `packages/slip-mcp`：通用 stdio MCP Server（8 个领域无关原子工具）
- `desktop/`：Tauri v2 + React + TipTap 扁平 4 块桌面浮窗（Warm Paper / Quiet Charcoal 双主题）
