# T3 Code QQBot（`v1.2.6`）端到端深度审计与安全加固报告

- **审计日期**：2026-11-28
- **审计基线版本**：`t3-code-qqbot@1.2.6`（基线提交 `0e8162d`）
- **审计范围**：端到端客户端/桥接链路、`v1.2.6` 当日四笔核心提交（`1f5debe`、`ce95c9c`、`0e8162d`、`5211e92`）、反 SSRF 与出站链接净化安全对抗、Windows 零窗口后台守护合规性、CLI 交互与报错体验，以及开源级全量文档对齐。
- **验证方式**：离线静态代码深审 + 全量 `tsc --noEmit` + 原生 `node:test` 自动化对抗测试（纯离线 Mock，零外发真实 QQ 消息，零干扰本机生产守护进程）+ `esbuild` 打包语法检验 + `npm pack --dry-run`。

---

## 一、 执行摘要与核心结论

| 审计维度 | 基线状态 | 发现问题数 | 修复/加固情况 | 最终状态 |
|---|---|---|---|---|
| DNS 反 SSRF 与入站附件安全（`ce95c9c`） | 中高风险边界缺陷 | 4 项（IPv6 变体、尾点绕过、DNS 故障放行、畸形重定向） | 已全部完成 128 位解析器与 fail-closed 修复 | **通过** |
| 出站非公网链接净化（`1f5debe`） | 中低风险边界缺陷 | 3 项（含空格非公网协议、非斜杠自动链接、`https` 查询参数误伤） | 已全部精准修复并补齐回归用例 | **通过** |
| C2C 流式分片、竞态与重连幂等（`1f5debe`） | 存在首帧并发竞态 | 2 项（首帧在途失败与 `complete()` 竞态、`threadLocks` 成功未回收） | 已精准消除竞态并补全分片/重连/恢复幂等测试 | **通过** |
| CLI 交互与子命令错误友好度 | 多处静默回退或裸异常 | 5 项（缺失 `--version`、空参数静默回落、`config` 子命令误落菜单、`recover` 裸 `ENOENT`、`::1` 未加括号） | 已全部修复并覆盖 CLI 进程级集成测试 | **通过** |
| Windows 零窗口守护与 Linux 守护合规性 | 架构合规，细节可加固 | 3 项（`stopProcessesScript` 漏匹配 `pwsh.exe`、`install-windows-task.ps1` 未清旧 `.ps1`、systemd 模板缺 `KillMode`） | 已全部补齐并确认零 `powershell -WindowStyle Hidden` | **通过** |
| CI/OIDC 发版链路（`0e8162d`）与品牌资产（`5211e92`） | 规范完整 | 0 项阻塞问题 | 已逐行核对权限最小化、Node 24 OIDC 版本门禁与 SVG 架构图标签 | **通过** |
| 开源级文档与配置样例全量对齐 | 存在若干过时描述与死锚 | 10 项（`docs/SETUP.md` 过时 FAQ/协议名/目录死锚/缺失字段、`AGENTS.md` 过时单测计数、`config.example.json` 缺字段等） | 已全量对齐至 `v1.2.6` 真实源码行为 | **通过** |

**最终验证结论**：
- `npm run typecheck`：**Exit Code 0**
- `npm test`：**58 / 58 项测试全部通过**（较基线 51 项新增 7 组高价值对抗与端到端回归测试，耗时约 1.9 秒）
- `npm run build`：**Exit Code 0**（`dist/bridge.mjs`、`dist/cli.mjs`、`dist/publish.mjs`、`dist/gateway.mjs` 全部通过 `node --check`）

---

## 二、 当日四笔提交深度审计（`1f5debe` / `ce95c9c` / `0e8162d` / `5211e92`）

### 2.1 `ce95c9c` — HTTPS + DNS SSRF IP Guard（`src/protocol.ts`、`src/config.ts`）

**原始设计亮点**：
- 淘汰脆弱的静态腾讯 CDN 域名白名单，改为「强制 HTTPS + 禁用非默认端口与 URL 凭据 + DNS 解析 IP 黑名单（同时显式放行 Clash/Mihomo TUN Fake-IP `198.18.0.0/15`）」，兼顾安全性与 CDN 动态迁移兼容性。
- 保留可选 `attachmentHosts` 白名单供企业收紧，并自动升级旧版默认 4 域名配置。

**发现的真实安全边界缺陷与修复**：
1. **IPv6 展开形态、Zone ID 与内嵌 IPv4 绕过风险（高危）**
   - **原缺陷**：`isBlockedIpAddress` 仅靠字符串前缀匹配 `::ffff:` 和字面量 `::` / `::1`，且 `split('%')[0]` 位于 `::ffff:` 检查之后；导致 `0:0:0:0:0:0:0:1`、`::0001`、`0:0:0:0:0:ffff:127.0.0.1`、`::ffff:127.0.0.1%eth0`、`[::1]`、`::ffff:0:10.0.0.1`（IPv4-translated）、`::127.0.0.1`（IPv4-compatible）、`64:ff9b::127.0.0.1`（NAT64）、`2002:7f00:0001::1`（6to4）、`2001:0000:...`（Teredo）以及非法格式 IP 均返回 `false`（放行）。
   - **修复**：在 `src/protocol.ts` 重写为严格的 128 位 IPv6（8 组 16-bit hextet）+ IPv4 解析器；先剥离 `[...]` 与 `%zone`，对全部私有/回环/链路本地/元数据/CGNAT/IETF/组播及内嵌 IPv4 隧道前缀精确拦截，对非法不可解析地址实行**故障关闭（fail-closed）**，同时保持 `198.18.0.0/15` 与公网 IPv4/IPv6 正常放行。
2. **FQDN 尾点绕过本地主机检测（中高危）**
   - **原缺陷**：`isIpOrLoopbackHost` 未剥离尾部 `.`，导致 `https://localhost./`、`https://sub.localhost./`、`https://printer.local./`、`https://metadata.internal./` 绕过本地后缀检查。
   - **修复**：引入 `stripTrailingDots`，在 `isIpOrLoopbackHost`、`isValidAttachmentHostPattern` 与 `isHostAllowed` 中统一规范化尾部点号。
3. **DNS 解析异常与空记录呈故障开放（fail-open）（中高危）**
   - **原缺陷**：`verifyPublicDnsResolution` 捕获 `lookupImpl` 异常后直接 `return`，且未检查 `records.length === 0`，会继续放行至 `fetchImpl`，存在绕过反 SSRF 校验的风险，且异常落入用户侧时误报为 T3 Code 不可用。
   - **修复**：新增结构化错误码 `AttachmentErrorCode = 'DNS_FAILED'`；当 DNS 解析抛错或返回空记录时一律 fail-closed 中止下载，并在 `src/bridge.ts` 的 `formatUserFacingBridgeError` 中返回明确的简体中文域名解析失败提示。
4. **重定向 `Location` 畸形未包装为结构化错误（低危）**
   - **修复**：在 `saveAttachment` 中捕获 `new URL(location, currentUrl)` 的解析异常，统一转换为 `AttachmentError('REDIRECT_REJECTED')`。

### 2.2 `1f5debe` — 出站非公网链接净化与 C2C 流式诊断（`src/protocol.ts`、`src/bridge.ts`）

**原始设计亮点**：
- `sanitizeOutboundQQText` 通过手写状态机保护围栏代码块（`` ``` `` / `~~~`）与行内代码，精准改写 `t3-thread://`、`file://` 等内部协议链接，兼容流式未闭合尾部并避免双层 `「「...」」` 套娃。
- `ReplyStreamApi` + `formatQQApiError` 完整保留 `httpStatus`、`bizCode`、`bizMessage`，并在已建泡终帧失败时尝试原地剥离 Markdown 链接补发 `DONE` 帧收口。

**发现的真实边界缺陷与修复**：
1. **含空格的非公网 `scheme://` 链接解析破裂**
   - **原缺陷**：`tryParseMarkdownLink` 仅对 `scheme === 'file'` 允许链接目的地含空格，遇到 Windows 常见路径 `[源码](vscode://file/C:/Program Files/My App/index.ts:12)` 时会解析失败并回退到裸 URI 扫描，产生残留半截文本 `[源码](「内部链接」 Files/My App/index.ts:12)`。
   - **修复**：对任意非公网 `scheme://` 链接目的地均允许同行空格直至闭合 `)`（仍保留对 `[A](note: see below)` 这类冒号后紧跟空白的自然语言注释的排除）。
2. **合法公网 `http(s)://` URL 的查询参数被误伤**
   - **原缺陷**：裸 URI 扫描遇到 `https://` 时仅前进了 `https://` 前缀长度，随后循环扫描到查询参数 `https://example.com/open?target=vscode://file/a` 中的 `vscode://` 时将其误替换为 `「内部链接」`，破坏了原本合法的公网链接。
   - **修复**：遇到公网 `http://` / `https://` 裸链接时，按相同边界规则原子消费整段公网 URL，确保其查询参数与片段不被拆改。
3. **尖括号非斜杠自动链接漏网**
   - **原缺陷**：`<...>` 自动链接扫描仅匹配 `scheme://`，导致 `<mailto:ops@example.com>`、`<javascript:alert(1)>` 未被净化。
   - **修复**：扩展 `<...>` 扫描以覆盖常见非斜杠危险/内部协议（`mailto:`、`tel:`、`javascript:`、`data:`、`blob:`），同时不误伤 `<svg:rect>` 或 TypeScript 泛型 `Map<string, number>`。
4. **首帧在途失败与 `stream.session.complete()` 并发竞态**
   - **原缺陷**：当首帧（`index=0`）HTTP 请求仍在途时若 T3 已极快完成并进入 `sendMessage`，原代码会立刻将 `stream.finishing = true` 并调用 `complete()`；若此时首帧失败，`logger.error` 因 `finishing === true` 跳过设置 `failedBeforeLive`，进而导致 `StreamSession.complete()` 在无 `stream_msg_id` 的情况下多发一帧注定被拒的 `index=1` `DONE` 帧。
   - **修复**：在 `src/bridge.ts` 中，若 `!stream.api.hasLiveBubble` 且存在在途 `flushPromise`，先在 `finishing = false` 状态下等待首帧落地，让失败状态正确置位 `failedBeforeLive`，再决定是否执行 `complete()`，否则直接无缝降级 `sendText`。
5. **`threadLocks` 成功解析后未清理条目**
   - **修复**：将 `resolveThreadForBinding` 中 `threadLocks.delete` 从 `.catch` 升级为 `.finally`（比对当前 Promise 引用），避免长期运行的桥接进程在 `Map` 中保留已完成的 Promise 引用。

### 2.3 `0e8162d` — npm OIDC Trusted Publishing Workflow（`.github/workflows/publish.yml`）

- **审计结论**：**合规通过**。
  - `permissions` 严格限定最小权限（`contents: read` + `id-token: write`）；
  - 正确省略 `setup-node` 的 `registry-url` 以避免注入空的 `NODE_AUTH_TOKEN` 干扰 npm OIDC 无密钥发布；
  - 显式校验 `npm --version >= 11.5.1`（OIDC Trusted Publishing 最低 CLI 版本）；
  - `npm publish --access public` 会自动触发 `package.json` 中的 `prepublishOnly`（`typecheck && test && build`）完成发布前全链路门禁。

### 2.4 `5211e92` — 品牌资产与架构总览（`assets/`、`scripts/render-assets.mjs`、`README.md`、`docs/ARCHITECTURE.md`）

- **审计结论**：**合规通过**。
  - 核查 `assets/architecture-overview.svg` 全部 `aria-label` 与 `desc` 文案，与 `v1.2.6` 四进程拓扑（QQ 手机端 -> `QQ Bot Gateway` -> 零窗口守护 `bridge.mjs` -> T3 Code Server 原生 WS / HTTP MCP -> 多模型代理 -> stdio `qqbot_send_media`）完全一致。
  - `README.md` 明暗横幅（`<picture>`）与架构图链接、`docs/ARCHITECTURE.md` 相对路径引用均有效无死链。

---

## 三、 CLI 体验、Windows 零窗口守护与跨平台一致性核查

### 3.1 CLI 子命令与报错友好度加固（`src/cli.ts`、`src/config.ts`、`src/menu.ts`、`src/bridge.ts`）

- 新增 `-v` / `--version` 输出 `t3-code-qqbot v1.2.6`，同步写入 `--help`。
- 新增 `getOptionalStringFlag` 校验：对 `--config`、`--dir`、`--log-file`、`--name`、`--scope`、`--workspace`、`--thread` 传入空值时明确报错，杜绝静默回落默认路径。
- 修复 `t3-qqbot config <未知子命令>` 静默落入交互式 TTY 菜单的问题，改为输出清晰的用法提示。
- 优化 `loadConfig` 在配置文件缺失时的报错，提示运行 `t3-qqbot init` 或传 `--config <path>`（保留 `error.code === 'ENOENT'`）。
- 优化 `t3-qqbot recover <runId>` 在持久化 `.run.json` 不存在时的报错，给出明确中文指引（引导查阅 `state/bridge.log` 的 `T3 accepted` 或 `state/*.run.json`），替代原始哈希文件名 `ENOENT`。
- 修复 `menu.ts` 中 `applyConfigSet` 在 `bridge.host = "::1"` 时同步生成 `gateway.bridgeUrl` 漏加 `[::1]` 方括号的 Bug，并在交互式菜单 `[3]` 补齐 `bridge.enableStreaming` 展示与切换项。

### 3.2 Windows 零窗口后台守护与 Linux 守护合规性核查（`src/service.ts`、`scripts/`）

- **零 `powershell -WindowStyle Hidden` 确认**：经全仓检索，所有 Windows 计划任务注册入口（`src/service.ts` 与 `scripts/install-windows-task.ps1`）均严格采用 GUI 子系统 `C:\Windows\System32\wscript.exe //B //Nologo` + UTF-16 LE BOM 编码 `state\run-service.vbs`（`WScript.Shell.Run(cmd, 0, True)`）+ `node.exe start --supervise --log-file`，且 `cli.ts`、`t3-cli.ts`、`slash-commands.ts`、`service.ts` 中全部子进程派生均显式传入 `windowsHide: true`。
- **补齐的 3 处一致性加固**：
  1. `src/service.ts` `stopProcessesScript` 进程回收过滤器补充 `OR Name='pwsh.exe'`，与迁移逻辑保持一致，确保停止/卸载时彻底清理旧版 PowerShell 7 包装进程；
  2. `scripts/install-windows-task.ps1` 在生成 `run-service.vbs` 后同步清理遗留的 `state\run-service.ps1`；
  3. `scripts/t3-code-qqbot.service` 手工模板补齐 `KillMode=control-group`，与 `renderSystemdUnit` 保持 100% 一致；
  4. `service status` 与 `bridge.ts` 启动监听日志对 IPv6 `::1` 统一格式化为 `http://[::1]:<port>`。

---

## 四、 开源级文档与配置样例对齐清单

本次逐项核对了全部核心文档与配置样例，修正了以下过时参数、死锚与表述偏差：

| 文件 | 修正内容 |
|---|---|
| `README.md` | 补全核心特性中的出站非公网链接净化与 `bridge.enableStreaming` 说明；CLI 表格补全 `start [--log-file <path>]` 与 `service [--config <path>] [--name <name>]` 选项。 |
| `docs/SETUP.md` | 修复目录第 4 节、第 9 节死锚；交互式菜单补全 `[3]` 私聊流式、`[5]` 反 SSRF 说明与 `[9]` 配置摘要；§11 修正 `autoSettleThread` 过时的 `t3_thread_organize(settle)` 描述为原生 WS `thread.settle`，补全 `attachmentHosts` 与全部 6 项 `attachments.*` 配置项；§12 更新过时的 `Unrecognized QQ attachment origin` FAQ，对齐 `v1.2.6` 默认空表 + 反 SSRF 策略。 |
| `docs/ARCHITECTURE.md` | 原生 WS 协议表统一补充底层命令名（`thread.model-selection.set`、`thread.create`、`thread.stop`、`thread.settle`）；§3 补充出站链接净化（`sanitizeOutboundQQText`）、`bridge.enableStreaming` 与已建泡终帧收口机制。 |
| `SECURITY.md` | 同步补充 128 位 IPv6/内嵌 IPv4 拦截范围、尾点本地主机防御、DNS 故障关闭（fail-closed）策略及出站非公网协议链接净化说明。 |
| `AGENTS.md` | 更新 `protocol.ts` 模块职责描述，并将单测数量从过时的 44 项更新为当前 58 项。 |
| `config.example.json` | 补齐 `bridge.autoSettleThread: false` 与 `bridge.enableSlashCommands: true`，与 `createDefaultRawConfig()` 默认项 100% 对齐。 |
| `docs/OPERATIONS.md` / `CONTRIBUTING.md` / `CHANGELOG.md` / `CLAUDE.md` / `credentials.example.json` | 逐项核对确认与 `v1.2.6` 源码默认项、发版 SOP 及安全规范完全一致，无过时项或死链。 |

---

## 五、 新增对抗性自动化测试清单（`test/`）

所有新增测试均为纯离线 Mock，不访问外网，不向 QQ 开放平台发包：

1. **`test/protocol.test.ts`（+3 项）**：
   - `isBlockedIpAddress` 全面对抗矩阵：覆盖 IPv4 全部保留段、IPv6 展开/前导零/方括号/Zone ID、IPv4-mapped/translated/compatible、NAT64、6to4、Teredo、畸形 IP 故障关闭，以及公网 IPv4/IPv6 与 Clash `198.18.0.0/15` 放行。
   - `saveAttachment` 反 SSRF 全面对抗矩阵：覆盖 `localhost.` / `*.local.` / `*.internal.` 尾点绕过、非默认端口、URL userinfo、DNS 解析异常与空记录 fail-closed（断言 `fetchImpl` 零调用）、重定向跳转至展开 IPv4-mapped IPv6 回环拦截、重定向超限与畸形 `Location`。
   - `sanitizeOutboundQQText` 边界矩阵：覆盖 IPv6/端口裸内部协议 URI、含空格的 `vscode://` Markdown 链接、非斜杠自动链接（`<mailto:...>` / `<javascript:...>`）与 XML/泛型保护、含内部 URI 查询参数的公网 `https://` 完整保留、以及流式截断边界。
2. **`test/bridge-http.test.ts`（+2 项 + 错误格式化扩展）**：
   - C2C 多分片流式发送 + 第 2 片瞬断失败 + `.delivered` 回执局部断点恢复 + 重复 `recover` 零重发幂等性验证。
   - 首帧（`index=0`）在途失败与 `onMessage` 并发到达竞态验证（断言绝不发送无 `stream_msg_id` 的 `index=1` `DONE` 帧，平滑降级 `sendText`）。
   - `formatUserFacingBridgeError` 补充 `DNS_FAILED` 与私网/回环反 SSRF 报错文案断言。
3. **`test/t3-ws.test.ts`（+1 项）**：
   - `readReply` 订阅中途 WS 强制断连 $\to$ 自动携带 `afterSequence` 游标重连 $\to$ 快照重放去重，确保终态消息仅投递 1 次。
4. **`test/cli.test.ts` & `test/menu.test.ts`（+1 项 + IPv6 断言）**：
   - CLI 子进程端到端验证：`--version`、`--config` 缺值、`config <未知子命令>`、`service <非法动作>`、`doctor` 缺配置、`recover` 未知 `runId` 友好报错；
   - `applyConfigSet` 验证 IPv6 `::1` 主机与端口联动正确生成 `http://[::1]:<port>/events`。
