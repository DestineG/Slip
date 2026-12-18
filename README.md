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

## Ecosystem (Optional)

**Slip 本身 100% 独立运行，源码与数据模型零外部业务依赖、零硬编码耦合**——不依赖任何外部规划软件或云端服务即可作为纯本地桌面便签与通用 Agent 工作区使用。

如果你需要将其作为长期规划系统的轻量 L1 执行便签，可通过外部 AI Agent 桥接层可选搭配（均归属 GitHub Topic `sagnex-suite`，保持完全独立仓库）：

- **[Sagnex](https://github.com/DestineG/Sagnex)**：本地优先的个人事件与任务依赖图（DAG）长期规划系统（主存 + Focus 工作集）。
- **[sagnex-slip-bridge](https://github.com/DestineG/skills/tree/main/sagnex-slip-bridge)**（位于 [DestineG/skills](https://github.com/DestineG/skills)）：外部 Agent 桥接技能与私有映射账本，在不向 Slip 纸面写入任何外部 ID/语法的前提下完成「拉取今日重点 → 回写进展」闭环。
