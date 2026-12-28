# Muse 协议服务 · 阶段 0A / 0B 与阶段 1–3

独立 Linux 无界面 Rust 协议守护进程（`muse-protocol-service`）支持模拟上游模式（传入 `--mock-http` 与 `--mock-noise`，`/healthz` 返回 `mode=mock`）和真实上游模式（省略 `--mock-*`，`/healthz` 返回 `mode=live`）。LumaVision 的 Muse 对话统一使用本机协议服务。阶段 0B 命令行探针保持独立。

## 在 WSL2 中验证

在 Ubuntu 24.04 x86_64 的仓库根目录执行。下列命令使用已安装到当前 WSL 用户目录的项目专属 Rust 工具链，构建缓存留在 Linux 文件系统中。需要 Linux 的 `/proc/self/fd` 和可用的 C 链接器。

```bash
(
  set -eu
  base="$HOME/.local/share/lumavision-rust"
  export RUSTUP_HOME="$base/rustup" CARGO_HOME="$base/cargo"
  export PATH="$CARGO_HOME/bin:$PATH" CARGO_TARGET_DIR="$base/target"
  cd services/muse-protocol
  cargo fmt --check
  cargo build --locked
  cargo test --locked
  cargo clippy --locked --all-targets -- -D warnings
  cargo test --locked --features phase0b
  cargo clippy --locked --all-targets --features phase0b -- -D warnings
  cargo tree --locked --prefix none > "$base/dependencies.txt"
  if grep -Ei '^(tauri|wry|rusqlite|xcap|enigo|arboard|objc2|windows|gtk|libsqlite3|webkit|webview|x11|wayland)' "$base/dependencies.txt"; then
    exit 1
  fi
)
```

已有缓存可加 `--offline`。在干净环境中可用独立的 rustup-init 安装到上述两个 HOME 目录，参数为 `-y --no-modify-path --profile minimal --component rustfmt,clippy --default-toolchain stable`。本轮使用 Rust 1.100.1。依赖版本、许可证与上游提交见 [第三方声明](THIRD_PARTY_NOTICES.md)。

## 阶段 0B 探针

在上面的 WSL 环境中运行 `cargo build --locked --features phase0b`。默认构建拒绝 `--probe`。两种构建的测试只使用合成数据和回环代理。

| 入口 | 操作和边界 |
| --- | --- |
| `muse-protocol-service --probe` | 先读取 `/api/session` 并应用 Cookie 轮换，确认工作区已分配，再检查 `/api/auth/check` 和订阅 action。报告额度及轮换计数，不调用 VM 唤醒接口。 |
| `muse-protocol-service --probe --wake-lease` | 还会唤醒 VM 并请求租约、令牌和 Noise 连接，读取会话列表并只输出数量。会改变上游 VM 状态。 |
| 追加 `--create-b` | 仅在 A 的专用标题和单轮历史均已确认后新建持久会话 B。以独占创建的私有文件 `B` 保存回执，再命名并重新读取列表。创建中断时保留工作目录核对，禁止自动重试。 |
| 追加 `--media` | 从指定测试会话的助手回复提取单个唯一原件，排除参考图。仅允许工作区相对路径，按块写盘，校验文件签名，单件上限 128 MiB。只在成功后生成 `original-a` 或 `original-b`，已有同名文件时失败。 |
| 追加 `--verify-a` 或 `--verify-b` | 对已执行删除的专建会话检查后置条件。此项只核对状态，不能替代删除操作的成功回执。 |
| 追加 `--delete-b` | 唯一的协议删除入口。只允许本目录的 B 回执、专用标题、唯一用户标记及视频记录全部匹配的会话。发送前独占创建 `delete-b.started`，结果不明时仅核验状态，不再发送。 |

用受控进程通过标准输入管道一次传入不超过 256 KiB 的 JSON 对象，然后关闭管道。禁止把真实账号信息写入命令行、仓库或测试日志。仅使用单个获授权的空闲测试账号和隔离工作目录。

- `proxy` 必填，支持 `http://127.0.0.1:<端口>` 和 `socks5://127.0.0.1:<端口>`。HTTPS 和 WSS 必须经同一代理，拒绝直连回退和重定向。网关仅允许 `metaaivm.com` 下的子域名，使用 WSS 443。
- `cookies` 为快照条目数组，包含 `name`、`value`、`domain`、`path`、`secure`、`hostOnly` 及可选的整数秒时间戳 `expires`。只在本进程使用轮换结果，临时日志采用匿名文件，退出后不恢复、不写回账号池。上游轮换可能影响原会话。
- `testThread` 仅用于带租约的探测，上述追加选项互斥且都需要该字段。A 使用网页 UUID 作为 `id`，另传独立随机的 32 位十六进制 `marker`。B 直接使用回执对象，含 `video: true`。标题和唯一用户消息都需含对应的 `LumaVision-0B-A-<marker>` 或 `LumaVision-0B-B-<marker>`，标题必须完全匹配。网页若自动命名，先在网页核准 UUID 与消息标记后重命名。普通历史读取前必须在列表中唯一匹配且未删除或归档。响应有顶层会话 ID 时必须一致，真实 `chat_events` 逐条核对 `payload.session_id`。省略该字段时不请求历史。
- 订阅 action 默认使用与 `muse-accounts.mjs` 相同的初始标识。若页面已发布新版，传入同源公开脚本路径 `subscriptionScript`（仅 `/_next/static/…js`），通过同一代理无 Cookie 读取并匹配 `fetchSubscriptionAction` 引用，不执行脚本。409 或载荷无法识别时，已授权的租约检查可以继续，禁止新建或删除，最终以非零状态退出。遇到登录失败、拒绝访问、风控挑战或 CVM 阻断时停止。日志仅含阶段、状态、计数、格式、额度比例及固定错误码。

工作区 `assigned` 只说明已有分配记录。只有独立鉴权通过才能继续。若 403 带有明确挑战标志、登录失效标志或通用 HTML，分别报告 `waf_blocked`、`auth_required` 或 `forbidden_html`。证据不足时保留 `forbidden`，不自动切换账号或代理。已知实测中，同一会话可能在轮换 Cookie 后仍被拒绝。

使用权限为 0700 的全新隔离目录，独占进程运行。发送、参考图上传和生成由隔离浏览器执行，探针没有聊天发送或工具审批入口。只有明确授权的专建会话才能进行有副作用的验证。两个会话的媒体和删除证据均核对完毕后，清理测试目录。

## 阶段 0B 实证（2026-12-25）

仅使用获授权账号的隔离快照及绑定的回环代理。测试前后生产服务保持运行。下列结果限于当时的客户端和线路。

| 检查 | 实测 |
| --- | --- |
| 登录和订阅 | 浏览器隔离验证需要同时提供 `cookies` 和 `cookie_entries`。协议补齐同源请求上下文后鉴权 200。旧 action 返回 409，按当前网页静态脚本更新后返回 200。会话和鉴权各发生一次 Cookie 批次轮换，订阅响应没有 Set-Cookie。剩余比例由 100% 变为 98%。 |
| VM 和传输 | 唤醒、租约和令牌均返回 200。将租约地址用于令牌请求的 `vmAddress`，按网页使用公共 WSS 入口，核对 VM 身份后完成 Noise 握手。令牌响应内联公证凭据。 |
| 会话 A | 网页上传测试色彩图并发送一次生图请求，Rust 使用相同 UUID 读取 4 条事件。重复出现的原件路径仅下载一次。WebP 为 1600×1600，296496 字节，19 个非空数据块。 |
| 会话 B | Rust 创建并命名，网页可直接打开该 UUID，发送一次短视频请求。协议读取 4 条事件。MP4 为 H.264、1280×720、无音轨，2748985 字节，168 个非空数据块。`ffprobe` 与项目 `readVideoDuration` 均测得 4 秒。 |
| 删除 A | 在网页会话切换器中核对当前行、标题和消息后选择 Delete。观察到一次 `session.delete`，业务参数为 `method=/api/session/delete` 和 `session_id`。客户端映射为 `POST /session/delete`。响应 `ok=true`，数据的 ID 匹配且 `deleted=true`。列表 55 → 54，独立历史检查明确不存在。 |
| 删除 B | 自研探针在相同连接上发送一次上述 POST，收到 200、匹配的 ID 与 `deleted=true`。列表 200，数量 54 → 53，其他 ID 集合不变。历史检查及重新建连复查均明确不存在。 |

删除要求正向回执和二次检查同时成立。当前上游会在历史查询返回 404、`ok=false`、`error.code=NOT_FOUND` 且 `error.message=Session not found`（大小写不敏感）。探针仅将此完整组合或明确的 `session_not_found` 错误识别为会话不存在。单独的 404、列表缺项、仅归档、401、403 和不匹配的 ID 均不可证明删除。无法确认时不得重发。

阶段 1 需在模拟上游补齐独立公证令牌请求、CVM 强制验证、明确的 WAF 挑战、审批与拒绝、额度耗尽、订阅响应轮换、生成时断流及重启恢复。实测早期出现过 403，证据不足以认定 WAF。真实文件上传和生成由网页触发，纯协议上传、发送与长时订阅仍需联调。当前静态脚本路径由外部提供，需处理后续发布导致的路径变化。

## 阶段 1 协议能力与验证边界（2026-12-25）

- **Rust 守护进程（`services/muse-protocol/`）**：
  - 路由覆盖 `GET /healthz`（公开）、`GET /v1/healthz`（Bearer 鉴权）、`POST /v1/sessions/create`、`POST /v1/turns/stream`、`POST /v1/turns/sync`、`POST /v1/sessions/delete`、`POST /v1/sessions/verify-delete`、`POST /v1/accounts/test`、`POST /v1/accounts/quota`、`POST /v1/accounts/keepalive`、`POST /v1/egress/probe`。
  - 双信号量隔离并发：`turn_slots`（大小 `max`，仅用于 `turns/stream` 与 `turns/sync`）与 `ops_slots`（大小 `max.max(16)`，用于会话、账号、保活与探测等控制面操作）；健康端点同时返回 `used`/`max` 与 `opsUsed`/`opsMax`。
  - Bearer 鉴权失败统一返回 JSON 401：`{"type":"error","error":"protocol_unauthorized","submissionState":"not_submitted"}`。
  - 提供独立 CLI 就绪探针 `muse-protocol-service --wait-ready 127.0.0.1:18421 [--wait-timeout-secs 15]`（1–60 s，默认 15 s，在检查 `MUSE_PROTOCOL_TOKEN` 前每 200 ms 探测 `GET /healthz`，HTTP 200 返回 0，超时返回 1）。
  - 支持从 `<ipc-root>/<turnId>/input/` 安全读取参考素材与技能包（固定目录 fd、拒 symlink/越界、单件 40 MiB / 总计 100 MiB 上限），通过 Noise `/fs/write` 上传至 `workspace/user/files/...` 并在 `/chat/stream` 附带文件项，同时在交付阶段过滤回显的上传路径；上传失败发生在 `/chat/stream` 之前，保持 `submissionState=not_submitted`。
  - 长时订阅支持请求级 `timeoutMs`（1–900 s）、心跳与工具/子代理无正文进度事件，识别 `delta.message_done` 未完成工作标志并等待后续气泡；流提前中断或未确认完成返回 `pending_verification` 并保持 `submissionState=submitted`。
  - `POST /v1/sessions/delete` 复用阶段 0B 实证的 `POST /session/delete` 与列表/历史二次证据核验（拒绝 401/403/归档/普通 404）；`POST /v1/accounts/quota` 在遇到 409 或无法识别时自动拉取首页与 `/_next/static/...js` 刷新 `fetchSubscriptionAction` 并重试一次，所有 `Set-Cookie` 先写 `cookies.ndjson` WAL 再推事件。
  - 模拟上游故障注入补齐了独立/内联公证令牌、CVM 强制验证、明确 WAF 挑战、审批与拒绝、额度耗尽、订阅刷新与 Cookie 轮换、上传回显过滤与越界拦截、长时多阶段订阅与断流、IPC 删会话矩阵及出口探测。
- **Node 协议驱动与状态机（零新增依赖）**：
  - 新增 `muse-media-utils.mjs`（抽离无浏览器工具与 `MuseCvmUnsupportedError`、`validateDeliveredMedia` 200 MiB / 3600 s 交付校验）与 `muse-protocol-driver.mjs`（loopback 校验、结构化 Cookie、实时 NDJSON + `cookies.ndjson` WAL 断流与重启孤儿目录补消费、正交 `submissionState` 映射）。
  - `muse-accounts.mjs` 导出 `parseSetCookieHeaders`，增加 `protocol_cvm_blocked` 标记与自动选号过滤（已绑定会话不换号）；`muse-chat.mjs` 实现统一绑定抽象（`canSync`）、新会话两步建会话落盘（V3-01）、严格 `isNewConversation && submissionState === 'not_submitted'` 重试边界（V3-02）、多轮 `musePendingTurns[]` + 续聊前自动补拉 + 跨轮迟到附件独立稳定 `settlementId` 按原受理日结算防 409（V3-04）、协议重启保留待核对轮次不作废，以及协议远端删会话调度与运营日志（V3-03）。
  - 阶段 2 已完成全栈 HTTP 端到端联调（`tests/muse-protocol-e2e.test.mjs`、`tests/muse-protocol-driver.test.mjs`）及 LumaVision 全栈服务端 ↔ WSL2 编译二进制跨进程联调（覆盖文本、多图/视频、参考图与全局/个人 Skills、续聊前自动补拉、CVM 筛查与恢复、WAF 双代理冷却换路与出口探测、协议删会话、额度与运营日志），全仓库 395/395 串行回归通过。未切换生产引擎，真实上游纯协议文件上传与长时生成将在受控实测/灰度阶段验证。

## 阶段 3 部署隔离、过渡回退与资源基线（2026-12-25）

- **跨用户 IPC 隔离**：守护进程新增 `--group-readable` 选项（将 `cookies.ndjson` 与输出媒体设为 `0640`），Node 驱动支持 `LUMA_MUSE_IPC_ROOT` 与 `LUMA_MUSE_IPC_GROUP_SHARED=1`（将回合目录设为 `2770`、输入文件设为 `0640`，`meta.json` 维持 `0600`），并支持从 `MUSE_PROTOCOL_TOKEN` 环境变量回退读取共享令牌。
- [标准部署单元](../../deploy/README.md)中，`lumavision.service` 通过 `Wants=` 和 `After=` 引入 `lumavision-muse-protocol.service`。协议服务使用独立用户 `lumavision-muse`、共享组 `lumavision-ipc`、`MemoryHigh=192M` / `MemoryMax=256M` 和单独的 IPC 目录。主站状态目录 `/var/lib/lumavision` 维持 `0700`。
- **无界面 Linux `--release` 资源基线**：运行 `cargo test --release --locked --offline --test resource_baseline -- --ignored --nocapture` 测得发布二进制 **7.5 MiB**，空闲 RSS **5.1 MiB**（8 FD），单件 100 MiB 加密视频流式落盘 RSS **7.1 MiB**（748 ms，8 FD），4×32 MiB 并发加密下载峰值 HWM **9.1 MiB**（451 ms，峰值 35 FD / 结束后 11 FD），中途取消后 HWM **9.3 MiB**（10 FD，`ipcLeftover=0`）。
- **过渡与回退演练**：`tests/muse-protocol-stage3.test.mjs` 使用注入的旧驱动替身验证了 `browser` → `protocol` 旧会话无缝续聊/同步/删除、`protocol` → `browser` 回退并清理残留 `musePendingTurns`、协议进程未启动/慢启动时主站无感与零重启恢复，以及整机重启恢复挂起轮次、待执行/中断中删除任务与孤儿 WAL Cookie。

## 阶段 4 前真实上游纯协议实测与灰度上线（2026-12-25）

- 对齐真实上游 4 项协议细节：登录后 120 个 Turbopack 分片倒序并发扫描（上限 256）定位 `fetchSubscriptionAction`、`/fs/write` 128 KiB 分块写入（`overwrite`/`append`/`create_parent`）与 `file_ref` 附件项、`/chat/subscribe` 常驻多路复用流（`open_subscription` / `stream_chat`）+ `agent.status` 主代理完结判定，以及 `/approvals` 与 `/chat/history` 实盘响应兼容与语义级下载后复核。
- 受控实测（生产 Debian 12 隔离目录 + 空闲测试账号 + 回环代理 `jp-02`，同会话完成并已协议删净）：参考图上传 + 生图耗时 22.7 s（`image/webp` 123,272 字节，`isRefEcho=false`）、4 秒短视频长时生成耗时 63.2 s（`video/mp4` 1,621,961 字节，`duration=4s`）、自研协议删除与二次核验通过，实盘 `VmRSS`/`VmHWM` 仅 **5.3 MiB**（8 FD）。
- 阶段 5 已将 Chromium 和 CDP 移至仓库的测试目录。线上切换仍需单独验收阶段 4 灰度样本、事故记录和旧会话清零。清理前保留旧版程序、服务配置和可回滚备份，按[升级步骤](../../deploy/README.md)执行。

## 协议模式的恢复边界

- 发送前检查待审批项。流中定期检查工具请求。仅当前会话和请求节点的白名单工具可按管理员设置批准一次，整轮最多 4 次。重复调用、选项冲突、版本变化与来源不明都会停止自动批准。
- 合并核对审批响应中根对象及 `data`、`result`、`result.data` 下的列表。空的 `approvals` 不能抵消其他列表的待审项。新增 review 和任务列表仅用于判断是否阻断，不能触发自动批准。同一请求节点已处理的 `call_id` 在本轮轮询间保留，更换审批 ID 也不能再次自动批准。历史中的 `task_approval` 只有状态明确结束且没有相冲突的待审标记时才解除等待。
- 当订阅或聊天首个完整响应以 502/503 明确拒绝工作区启动期间的请求时，按 2、3、4、5、6 秒退避并重新连接。两条路径共用重试次数和原回合超时，沿用会话、节点和已上传的附件。订阅心跳不能确认提交。聊天已接受、出现其他执行证据、普通网关错误或响应丢失时，不自动重发已写出的聊天请求。
- 启动拒绝必须符合已知响应格式。重复字段、混入受理信息或无法辨认的错误说明均不能作为聊天重发依据。
- 根代理忙碌状态可以由后续空闲状态解除。重复的 `message_id` 可以补充内容，不能清除之后出现的忙碌状态。审批、未完成的工具调用和后台任务仍需独立核对。历史快照在尚无媒体时识别分阶段生成通知，明确取消的文本不再单独触发等待。
- 请求被接受后保留会话、请求节点、可用的 ACK、受理日和交付策略。停止等待会断开本站的流，无法保证终止远端运算。丢失删除响应后使用只读的 `POST /v1/sessions/verify-delete` 核对，无法确认时在管理记录中标为失败。
- 每批最多核对 32 轮，历史窗口从 100 条扩至最多 1600 条。自动补拉还会检查 24 小时内最近 8 轮已完成回复。媒体清单标记仅用于跳过自动补拉时未变化的文件，原路径内容可能被覆盖，可手动同步重新读取。身份不明确时保留待核对记录。
- 同步时，文件读取返回 404 或 410 会计入缺失附件，保留通过二次核验的文字与其他可交付内容。单轮触发媒体大小限制后，同批后续轮次重新建连，避免读取上一轮未消费的数据。多个轮次共用同一个 ACK 时，不用这个 ACK 认领回复。
- 当前上传按 128 KiB 分块，最多同时上传 4 份文件。仅追加分片返回 HTTP 400 时，允许不超过 8 MiB 的文件在原路径尝试一次整包覆盖，同一时刻仅允许一次整包写入。独立 release 测试覆盖 4 路及 8 路各 40 MiB 的输入、8 MiB 整包回退、下载、取消、文件描述符回收和剩余 IPC 目录。进程驻留内存峰值不等于服务所在 cgroup 的总内存。
- 成功会话按会话 ID、登录状态及线路复用连接，池内最多保留 16 条。超过 30 秒的空闲连接在下次取放或每 5 秒一次的定时检查时关闭。取消上传或下载会直接释放正在使用的连接。
- 视频日限额、周限额、周期未知的限额和地区限制分别返回 `video_daily_limit`、`video_weekly_limit`、`video_limit`、`video_region_blocked`。应用将这些错误和明确的回复提示记入账号最近的视频状态，保留线路与登录会话标识。视频提示不会停用通用额度或自动切换绑定账号。
- 本机并发用尽返回 `protocol_busy`。上游限流返回 `rate_limited`，均不计入账号额度耗尽。Cookie 恢复按接收时间计算有效期，回写失败保留日志待后续启动重试。

## 模拟服务验证边界

- `cargo test` 自行启动临时端口和目录。可用 `cargo test --locked protocol_muse::mock` 单独运行模拟测试。测试通过 HTTP/1.1 调用服务，模拟端独立完成 WebSocket Noise XX 握手，解析 Protobuf 请求并发送加密响应。模拟模式将启动退避的时间单位缩短为毫秒，保留重试次数、审批复核与提交判定。
- 手工运行二进制需提供环境变量 `MUSE_PROTOCOL_TOKEN`（至少 32 个可见 ASCII 字符）以及 `--ipc-root`，默认监听 `127.0.0.1:18421`（仅限 IPv4 本机）。同时传入 `--mock-http 127.0.0.1:<端口>` 与 `--mock-noise 127.0.0.1:<端口>` 进入模拟模式（`mode=mock`）；两者均省略进入真实上游模式（`mode=live`）；不可只传其一。
- 除 `GET /healthz` 外，接口（含 `GET /v1/healthz`）均要求常量时间 Bearer 鉴权；失败返回 `401` JSON（`error: "protocol_unauthorized"`）。除 `POST /v1/egress/probe` 外，每次操作使用新的 `turnId`，预先准备 `<ipc-root>/<turnId>/{input,output}`。已有 `cookies.ndjson` 的目录拒绝复用。每次轮换先以 0600 追加并同步日志，再发送事件。
- `POST /v1/accounts/keepalive` 不做 Noise 握手，经 `ops_slots` 复用 `/api/session`（保留 Cookie 轮换与 WAF/429/401 检测），支持可选 `wakeVm`：已分配返回 `ok: true, assigned: true, vmState, wakeOk, setCookies`；未分配返回 `ok: false, assigned: false, vmState, setCookies`（非错误响应）；`vm_state == "DISABLED"` 返回 `vm_disabled`。
- `POST /v1/sessions/create` 仅建会话和重命名。`POST /v1/turns/stream` 要求已有的 `sessionId`、`requestNodeId` 以及非空文本或附件。流中先发 Cookie 与无正文的进度事件，完成复核后才发正文和文件信息。首次写出前进入 `submission_unknown`，收到成功响应头进入 `submitted`。错误原因单独返回且不覆盖 `submissionState`。
- `POST /v1/turns/sync` 逐项核对同一会话的 `pendingRequests`。仅接受有明确归属和完成证据的结果。文件按块写入。批次内单轮未匹配或仍在生成时，其余已确认轮次仍可返回。整次请求失败会清理本次输出并保留 Cookie 日志。默认并发 8，单文件 200 MiB，单次操作总量 400 MiB。

## 上游测试映射

编号按上游 `protocol_muse.rs` 的 17 个测试顺序排列。当前测试在 `src/protocol_muse/tests.rs`，额外的跨轮、故障和传输测试在同目录 `mock.rs`。

| 编号 | 主题 | 本工程覆盖 |
| --- | --- | --- |
| 1 | Protobuf、Noise、网关 | 往返编解码与网关筛选 |
| 2 | RSC 订阅 | 用量、额外额度及 action 提取 |
| 3 | 多气泡 | 魔数、内嵌图和文件引用 |
| 4 | 路径和工具元数据 | 资源归一化和占位文本清理 |
| 5 | 媒体变体 | 标签、子代理与当前轮隔离 |
| 6 | 等待子代理 | 未完成工作、去重与多气泡合并 |
| 7 | 旧子代理状态 | 新气泡和工具终态 |
| 8 | 历史回复 | 精确匹配发送节点 |
| 9 | 用户标识 | 别名字段识别 |
| 10 | 审批范围 | 保留原始选项，拒绝永久授权，额外测试缺项、跨会话、突变及 409 |
| 11 | 工作会话 | 独立持久会话参数和历史媒体 |
| 12 | 用户参考文件 | 排除上传原图并识别视频 |
| 13 | 异步视频 | 同轮后续执行及冲突请求，另测跨轮归属 |
| 14 | 倒序和缺失标识 | 保留倒序，缺失或歧义返回 `unmatched` |
| 15 | 通用载荷与 HTML | 保留通用 `result.content` 解包，移除预览识别 |
| 16 | HTML 资源相对路径 | 随 MuseSpace 预览移除 |
| 17 | 预览缓存 | 随 MuseSpace 预览移除 |
