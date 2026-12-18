# Slip（轻笺）— 自顶向下产品与架构设计规范

## 1. Target 与硬边界
- **Target**：对人类，是 0.05s 热键唤出、温润克制、像纸一样自由书写与顺滑勾选的桌面工作记忆；对 AI Agent，是自带稳定 `block_id`、乐观锁（CAS）、无打断热重载的通用本地共享桌面。
- **彻底解耦红线**：软件内部 0 行外部业务概念（无 Sagnex、无外部 ID、无同步按钮、不连外网、不存第三方 Token）。跨系统桥接完全由外部 Agent 及其私有账本负责。
- **严格不做**：不做任务管理器（无截止日/优先级/提醒/看板），不做知识库（无文件夹/标签/双链/表格图片），不做账号云同步，不做多窗口乱飘，不做静默自动覆盖人类输入。

## 2. 产品形态与编辑范式
- **单窗口 + 轻页签**（致敬 Tot）：始终一个简洁桌面浮窗，顶部极轻页签默认 3 页（`今日` / `随手记` / `临时`，双击改名，色点可选），`Ctrl+1..7` 秒切，硬上限 7 页；附带只读归档/历史抽屉支持一键恢复。
- **扁平 4 块流式编辑器**（无工具栏、无 Markdown 源码噪音）：
  - `text`（自由段落）、`heading`（轻小节标题）、`check`（真实可点击勾选框）、`divider`（极淡分隔线）；
  - 每块带隐藏稳定 `block_id` 与 `indent: 0 | 1`（`Tab` / `Shift+Tab` 1 级缩进，自然在条目下写备注或子项）。
- **双主题纸感美学**：`Warm Paper`（暖象牙纸 `#FAF7F2`）与 `Quiet Charcoal`（静谧暗夜 `#1E1F22`）；鼠标移出窗口时极薄顶栏自动淡出；全局热键 `Ctrl+Alt+N`、托盘、置顶 `Ctrl+Shift+P`、多屏位置记忆。
- **人机共编安全**：中文 IME 组字期间禁止替换编辑状态；外部更新到达时按 `block_id` 做三方增量合并，变更块 1.5s 微光高亮并支持一键撤销；同块冲突永远优先保住用户本地输入并轻提示对比。

## 3. 通用存储与 8 工具 MCP / CLI 契约
- **数据目录**：`%LOCALAPPDATA%\Slip\`（测试可用 `SLIP_DATA_DIR` 覆盖）
  - `meta.json`、`notes/<id>.json`、`history/<id>/rev-<n>.json`、`archive/<id>-<ts>.json`、`.lock`
- **8 个领域无关 MCP 工具**（底层全部走 `slip` CLI → `slip-core` 统一文件锁与 CAS）：
  1. `notes_list`
  2. `note_read`
  3. `note_diff(note_id, since_rev)`
  4. `note_patch(note_id, expected_rev, operations, request_id)`
  5. `note_append(note_id, expected_rev, blocks, request_id)`
  6. `note_replace(note_id, expected_rev, blocks, archive_previous, request_id)`
  7. `note_archive(note_id, expected_rev, archived, request_id)`
  8. `note_history` / `note_restore`

## 4. 技术架构与分期门禁
- **单一核心**：Rust `slip-core` 同时被 `desktop/src-tauri`（Tauri v2）与 `crates/slip-cli` 直接调用；前端采用 React + TypeScript + TipTap 扁平自定义节点。
- **Day 0 门禁**：本机 Tauri v2 编译通过、扁平 4 块 + `Tab` 缩进 + 中文 IME 正常、`slip-core` 并发 CAS/3-Way-Merge/幂等/原子落盘全测通过、桌面真机启动验收。
- **Phase 1**：完整桌面便签 MVP（多页签、托盘、热键、置顶、暖纸/暗夜、历史归档、外部变更微光与冲突对比）。
- **Phase 2**：`slip-mcp` 8 工具 + 外部独立 `sagnex-slip-bridge` Skill 与私有账本闭环。
