# 更新日志（CHANGELOG）

本项目遵循语义化版本规范，所有变更均以简体中文记录。

---

## [v1.2.8] — 2026-11-29

### 新增与改进
- **`/update` 热重启完毕后主动向 QQ 发送新版就绪提示**：
  - 执行 `/update`（覆盖 `npm-global` / `standalone` / `git` 全部三种模式）在触发优雅重启前于 `state/update-restart-notice.json` 持久化回执标记；
  - 新版 `bridge` 启动监听就绪后自动消费并清理该标记，主动回推「热重启完成，新版服务已就绪（v旧 -> v新 / commit 范围）。现在可以继续对话了。」；
  - 优先复用 `/update` 消息的被动回复通道（兼容未开主动推送配额的机器人，含短暂网络抖动重试），若原 `msg_id` 过期则自动降级为主动推送，超过 15 分钟的陈旧标记自动忽略清理。
- 新增热重启就绪回执单元测试（95 项用例全通）。

---

## [v1.2.7] — 2026-11-29

### 新增与修复
- **新增 `/log`（别名 `/logs`、`/日志`）一键诊断日志回传功能**：
  - 用户在 QQ 中直接发送 `/log` 即可自动打包当前版本、安装形态、活跃会话/观测态快照以及 `bridge.log` / `gateway.log` / `service.log` 最近日志（支持跨轮转 `.1` 补齐、自动脱敏 `Bearer`/凭据/长 OpenID），并以 `.txt` 文件形式回传 QQ 便于直接转发排障；支持 `/log 300`、`/log error`、`/log bridge`、`/log text` 等组合参数，且即使 T3 离线也可用；若 QQ 文件上传受限则自动降级为精简文本摘要。
  - 为 `gateway.log` 补齐 10 MiB 自动日志轮转（保留 `.1`/`.2`），与 `bridge.log` / `service.log` 保持一致。
- **QQ 入站消息默认改为原生 `steer`（插话引导），彻底解决虚假排队提示与僵尸恢复泄漏**：
  - `dispatchMessage` 默认以 `deliveryIntent: 'steer'` + `dispatchMode: { type: 'start_immediately' }` 派发，空闲时立即启动、活跃轮次运行中直接插话引导而非排队干等；遇到不支持 steer 的状态或供应商时自动无损回退一次 `queue_after_active`。
  - 依据 T3 `orchestration.getThreadProjection` 真实派发结果区分 `started` / `steered` / `queued`（含 `steerWhenReadyRunId` 暂存晋升与未读 steer 自动续跑跟进），彻底淘汰易误报的本地计数器猜测，仅在真正排队时提示。
  - 启动自动恢复改为按 `threadId` 预查 T3 投影，跳过已裁剪/缺失或全部分片已投递的旧记录；`readReply` 新增 `abortIfMissingInSnapshot` 防护，避免历史 `.run.json` 挂满 40 分钟泄漏连接。
  - 慢任务提示「任务处理中，请稍候…」收敛为仅在无原生打字状态的群聊触发，私聊（C2C）保持「对方正在输入…」不刷屏。
- **全链路流式、重连、鉴权与安全加固**：
  - C2C 后台子任务汇报支持 Markdown 流式渲染（失败自动回退普通文本），并在恢复态跳过 live 流式；完善流式分片、围栏代码块跨片闭合/重开、首帧竞态与孤儿气泡兜底收口。
  - 强化 `Observer` / `T3Cli` 临时会话生命周期与并发 401 续期、出站非公网链接与特殊 URI 净化、`readReply` 半开 WebSocket ping/pong 探活重连与乱序帧防护、`saveAttachment` 实时超时/信号中断与 `.part` 清理。
  - 强化网关转发重试、斜杠指令校验与未知指令提示、CLI / `init` / `config` / `qr-login` / `service` 边界校验与 Windows 守护日志轮转。
- **发布自动化与测试**：
  - 新增 GitHub Actions OIDC Trusted Publishing 工作流（`.github/workflows/publish.yml`），发布 GitHub Release 自动无密钥同步 npm。
  - 13 套单元测试套件扩展至 94 项用例全部通过。

---

## [v1.2.6] — 2026-11-28

### 修复与增强
- **彻底修复 QQ 私聊流式输出遇到 T3 内部链接卡半截与降级双气泡问题**：
  - 新增出站文本清洗器 `sanitizeOutboundQQText`，在流式帧、普通文本及后台汇报切片前自动将 `t3-thread://`、`file://`、`conversation://`、`vscode://` 等非公网协议 Markdown 链接转换为纯文本 `「标题」`（避免双层套娃、移除空标题、保护围栏代码块/行内代码与正常 `http(s)://` 链接，并防护流式未闭合尾部链接与裸内部协议链接），保留流式 Markdown 渲染效果。
  - 修复 `StreamSession` `logger.error`（带有限集合去重防刷屏）与 `stream.session.complete()` `catch` 吞异常问题，完整记录 `httpStatus`、`bizCode`、`bizMessage` 等排障字段。
  - 已建泡终帧若因其他链接策略失败，先尝试在原气泡补发剥离全部 Markdown 链接的 `DONE` 终帧收口，尽量不残留半截死气泡。
  - 新增可配置开关 `bridge.enableStreaming`（默认 `true`，支持 `config.json` 与 `t3-qqbot config set bridge.enableStreaming false`）。
- **附件收发链路、反 SSRF 与引用消息全面升级**：
  - 入站附件从易失效的静态 CDN 域名白名单改为内置 **HTTPS + DNS 反 SSRF 校验**（拦截本机/私网/链路本地/云元数据/CGNAT IP，兼容 Clash `198.18.0.0/15` Fake-IP；同时仍支持按需填写 `attachmentHosts` 收紧白名单）；
  - 支持流式下载落盘与大文件分级交付（默认单件 200 MiB / 单消息 10 件，可在 `attachments` 自定义；`≤ 10 MiB` 图片走原生图片、`≤ 50 MiB` 走原生流式文件、超出 50 MiB 自动工作区落盘并附本地绝对路径交付），补充引用消息上下文提取与持久会话列表缓存；
  - 新增面向本机真实 T3 Code 的无 Mock 契约验收脚本 `npm run verify:live`，新增品牌视觉资产与架构总览图。
- 单元测试覆盖全量核心模块（58+ 项用例全通）。

---

## [v1.2.5] — 2026-11-26

### 修复与增强
- **修复 QQ 语音消息因 CDN 域名不在白名单被拦截的问题（`Unrecognized QQ attachment origin: qqbot.ugcimg.cn`）**：
  - 将腾讯官方 QQ 机器人语音 WAV 转码 CDN 域名 `qqbot.ugcimg.cn` 加入默认附件域名白名单 `DEFAULT_ATTACHMENT_HOSTS` 及 `config.example.json`；
  - 对存量已由旧版 `init` 写入旧 4 个默认域名的 `config.json`，`parseConfig` 自动无感补齐 `qqbot.ugcimg.cn`（同时严格保留用户主动收紧的自定义子集白名单）。
- **语音入站链路全面加固**：
  - `gateway.ts` 补齐裸域名 URL 规范化，透传 QQ 自带语音转文字 `asr_refer_text`，并在 `voice_wav_url` 与原始 `url` 不同时保留 `fallback_url`；
  - `protocol.ts` 新增 `.amr`/`.ogg`/`.m4a`/`.aac`/`.flac`/`.webm` 音频 MIME 与 `AMR`/`MP3`/`OGG` 文件头魔数嗅探，并支持最多 2 次严格校验白名单与 HTTPS 的安全重定向；
  - `bridge.ts` 在继续上传原生 `.wav` 音频附件的同时，自动附带 `[语音转写参考]` 或纯语音兜底文本 `[语音消息]`（兼容不支持原生音频输入的后端），主链接拉取失败时依次自动回退 `fallback_url` 或转写文本。
- 新增配置升级、音频魔数、白名单重定向及语音文本组装测试（总计 40 项用例全通）。

---

## [v1.2.4] — 2026-11-25

### 新增与改进
- **旧版 Windows `run-service.ps1` 计划任务全自动无感热迁移**：
  - 在 `bridge.mjs` 启动就绪与 `t3-qqbot service start / restart` 时自动检测仍指向旧版 `state\run-service.ps1` 的 Windows 计划任务；
  - 自动生成 UTF-16 LE BOM 的 `state\run-service.vbs` 并原子替换任务入口为 `wscript.exe //B //Nologo`，清理旧 `run-service.ps1`；
  - 若旧版 PowerShell 黑框进程仍在运行，自动派生一次性无窗自毁脱壳脚本关闭旧黑框，并在约 3 秒内由零窗口 `wscript.exe` 守护无缝接管。
- 补齐 `renderWindowsHandoverVbs` 单元测试（总计 39 项用例全通）。

---

## [v1.2.3] — 2026-11-25

### 修复与架构升级
- **Windows 后台守护彻底零窗口（解决 Windows 11 黑框残留）**：
  - 彻底移除 `powershell.exe -WindowStyle Hidden` 包装层，`service install` 与 `scripts/install-windows-task.ps1` 全面切换至 GUI 子系统宿主 `C:\Windows\System32\wscript.exe` + UTF-16 LE BOM `state\run-service.vbs`（`WScript.Shell.Run(cmd, 0, True)`）；
  - `t3-qqbot start` 新增 `--log-file <路径>` 原生带时间戳落盘，子进程显式启用 `windowsHide: true`。
- **斜杠控制指令全量迁移至 T3 原生 WebSocket（默认 `full-access`）**：
  - `/model`、`/think`、`/provider`（新增 `/provide` 别名、`/model all` 与 `orchestrator_capabilities({ search })` 回退）、`/new`（默认 `full-access`）、`/stop`、`/cancel all` 与 `autoSettleThread` 改走原生 WS，彻底消除 `runtime_mode_escalation_denied` 权限拒绝。
- **`/update` 全模式自动更新与零等待热重启**：
  - 完整支持 `npm-global`（`npm-cli.js` 在 `tmpdir()` 执行避免 Windows `EBUSY`）、`standalone`（从官方 npm 拉取 `.tgz` 仅替换运行时文件并保留配置与状态）及 `git` 源码仓库模式；
  - 引入 `SELF_UPDATE_EXIT_CODE = 75` 优雅退出码，配合 `--supervise` 零等待热重启。
- **交互细节完善**：修复 `/compact` 透传静默结束问题，CLI `--help` 全面中文化。

---

## [v1.2.2] — 2026-11-25

### 修复与规范
- 修复 `/rewind` 回退至第 0 轮基线时，因 T3 裁剪第 1 轮导致 `lastRunOrdinal` 变为 `null` 触发的等待超时问题。
- 确立项目全简体中文文档约定（`AGENTS.md`），中文化 `package.json` 描述与仓库文档。

---

## [v1.2.1] — 2026-11-25

### 新增与修复
- `/rewind`（`/undo` / `/撤回`）切换至 T3 Code 原生原地回滚协议 `checkpoint.rollback`（支持 1-10 轮及可选 `--files` 还原工作树文件）。
- 私聊（C2C）新增「对方正在输入…」状态提示并每 50 秒自动续期保活直至回复完成。

---

## [v1.2.0] — 2026-11-25

### 新增功能
- 完整移植 QQ 聊天内斜杠指令面板（`/help`、`/model`、`/think`、`/provider`、`/new`、`/threads`、`/use`、`/rewind`、`/compact`、`/status`、`/tasks`、`/cancel`、`/update`）。
- 集成 `@tencent-connect/qqbot-connector`，新增 `t3-qqbot login` 终端扫码一键获取 `AppID`、`AppSecret` 与 `user_openid`。

---

## [v1.1.0] — 2026-11-25

### 新增功能
- 新增交互式安装向导（`t3-qqbot init`）与交互式配置菜单（`t3-qqbot config`）。
- 新增跨平台后台守护命令（`t3-qqbot service install/status/start/stop/restart/uninstall`），支持 Windows 计划任务与 Linux `systemd --user`。
- 新增可选侧边栏自动收纳（`bridge.autoSettleThread`）与补丁版静音线程配置支持。

---

## [v1.0.0] — 2026-11-25

### 首个正式版本
- 跨平台（Windows 10/11 & Linux）T3 Code 官方 QQ 机器人桥接与富媒体 MCP（`qqbot_send_media`）发布。
- 支持原生 T3 WebSocket 投递与流式回包、双向图片/语音/文件收发、幂等状态持久化与 `recover <runId>` 断点补发、6 步 `doctor` 体检及单机/双机分离部署。
