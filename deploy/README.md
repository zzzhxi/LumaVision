# LumaVision 单机部署

适用于 Debian、Node.js 24 LTS、systemd，以及 443 由 Nginx stream 按 SNI 分流到 8443 的服务器；部署目标为域名根路径的独立 HTTPS 站点。部署流程从空数据目录开始，画廊在有作品发布后才会出现内容。共享域名的子路径部署需要另行处理静态资源、API 与 JSON 媒体地址，不能直接使用本模板的独立站点配置。

共享域名子路径部署的额外约束：发布副本要把四个前端模块（`app.js`、`auth-ui.js`、`generation-ui.js`、`media.js`）里的 `/api/` 换成 `/lumavision-api/` 标记，交由 Nginx `sub_filter` 改写成 `/LumaVision/api/`；同时所有依赖 `sub_filter` 的 location 都要写 `proxy_set_header Accept-Encoding "";`，因为应用会对文本响应做 Brotli/Gzip，压缩过的响应体无法被 `sub_filter` 改写。

```text
浏览器 → Nginx :443 SNI → :8443 HTTPS → Node 127.0.0.1:5173
                                           └─ /var/lib/lumavision
```

1. 准备 Node.js 24 LTS 和 Linux ffmpeg。创建无登录权限的 `lumavision` 系统用户及同名组，创建供主站单元使用的系统组 `lumavision-ipc`（即使暂不启用 Muse 也需存在），准备由 root 管理、服务账号可读的 `/opt/lumavision`。发布根目录的 `*.mjs`、`*.js`、`*.css`、`index.html`、`favicon.svg`、`package.json` 即可；当前 `data.js` 无示例作品，`assets/` 参考图片也可省略。不要复制本地 `data/`、`mail.local.json`、`tools/` 或测试文件。
2. 将 [环境模板](lumavision.env.example) 复制到 `/etc/lumavision/lumavision.env`，设为 root 所有且权限为 0600。填入实际 HTTPS 来源和管理员邮箱，再选择 Gmail SMTP 或 Resend 并配置凭据。管理员用名单中的邮箱正常注册，邮箱须符合当前注册域名规则；首位普通注册者不会自动取得管理员权限。邮件未配置时验证码接口返回 503。公网模式只读服务环境中的邮件设置。
3. 使用 Muse 时，先按下文安装配套协议服务。将 [systemd unit](lumavision.service) 安装为 `/etc/systemd/system/lumavision.service`，核对 Node 与 ffmpeg 的绝对路径。systemd 会创建 `/var/lib/lumavision`，以后更新源码时不覆盖该目录。先执行 `systemd-analyze verify /etc/systemd/system/lumavision.service`，再执行 `systemctl daemon-reload` 和 `systemctl enable --now lumavision.service`。用 `curl -H 'Host: gallery.example.com' http://127.0.0.1:5173/api/auth/me` 验证本机服务，记得替换域名。生产模式拒绝未配置的 Host。
4. 确认 DNS 已指向目标服务器。在启用 [HTTP 站点](lumavision-http.conf) 前创建 ACME webroot `/var/www/lumavision-acme`；替换域名并用 `nginx -t` 检查，reload 后用 HTTP-01 webroot 签发证书。再启用 [HTTPS 站点](lumavision-https.conf)，在现有 stream 的 SNI map 中新增 `gallery.example.com 127.0.0.1:8443;`（使用实际域名）。保留现有映射和默认分支，检查配置后 reload。外部访问使用标准 HTTPS 443，应用端口 5173 保持回环监听。配置证书续期后 reload Nginx。
5. 验收域名访问、实际发信、普通用户与管理员注册、登录和退出、文件发布审核、图片与视频缩略图、视频 Range 播放、私有媒体权限，以及应用重启后的持久化。启用生图时，管理员在后台设置上游并单独验证。确认现有站点正常、系统时间同步，再为数据目录安排定期备份与恢复验证。

后续更新只替换发布目录中的应用文件，先校验源码包，再重启 `lumavision.service`。保留状态目录、邮件配置和 Nginx 配置。改动 Nginx 前保留原配置。回退时撤掉本站的 SNI 映射及独立站点配置，经 `nginx -t` 后 reload；需要时停用本站 systemd unit，保留状态目录。上传、缩略图和媒体继续通过 Node 路由，由应用检查权限和限制。

## Muse 对话配套服务

主站通过 `Wants=` 和 `After=` 启动本机协议服务。Muse 只使用协议驱动。未配置令牌时，主站仍可运行画廊与通用生成，Muse 停止自动维护并拒绝新消息。主站与服务使用同一版代码和同一份令牌文件。无需在服务器上安装浏览器或发布测试夹具。

1. 在 Linux 构建机编译发布版二进制（`services/muse-protocol/`，`cargo build --release --locked`），将 `muse-protocol-service` 安装到 `/usr/local/bin/muse-protocol-service`（`root:root`，权限 `0755`）。
2. 确认独立共享组 `lumavision-ipc` 已存在，创建无登录权限的系统用户 `lumavision-muse`（主组 `lumavision-ipc`，不加入 `lumavision` 组）。创建独立 IPC 交换目录（`ipcRoot`）`/var/lib/lumavision-muse-ipc`，属主设为 `lumavision:lumavision-ipc`、权限 `2770`（保留 setgid，使临时回合目录自动继承共享组）；协议服务运行于 `UMask=0027` 并启用 `--group-readable`，使 `cookies.ndjson` 与输出媒体对共享组可读（`0640`）。保持 `/var/lib/lumavision` 为 `0700`（`lumavision:lumavision`），协议进程无法遍历或读取账号池、会话与站点数据目录。如使用外置 `LUMA_MUSE_PROXIES_FILE`，由于单元启用了 `ProtectHome=yes`，须将代理配置文件放在 `/home`、`/root` 之外（例如 `/etc/lumavision/proxies.json`），并确保主站 `lumavision` 服务组可读（如 `root:lumavision`、`0640`）。
3. 将 [协议环境模板](muse-protocol.env.example) 复制到 `/etc/lumavision/muse-protocol.env`（`root:root`，权限 `0600`），写入 `openssl rand -hex 32` 生成的 64 字符 `MUSE_PROTOCOL_TOKEN`。**填妥 `MUSE_PROTOCOL_TOKEN` 前不要启用 `lumavision-muse-protocol.service`**：单元配置了 `ConditionPathExists=/etc/lumavision/muse-protocol.env`，文件缺失时会跳过启动；文件存在但令牌为空或格式无效时，协议服务会拒绝启动，主站则停用 Muse 自动维护并拒绝新消息。
4. 将 [协议 systemd unit](lumavision-muse-protocol.service) 安装为 `/etc/systemd/system/lumavision-muse-protocol.service`（已配置 `MemoryHigh=192M`、`MemoryMax=256M`、`--group-readable`、本机回环 `127.0.0.1:18421` 以及 `ExecStartPost` 下的 `--wait-ready 127.0.0.1:18421 --wait-timeout-secs 15` 就绪探测），运行 `systemd-analyze verify` 检查后执行 `systemctl daemon-reload && systemctl enable --now lumavision-muse-protocol.service`，再以 `curl -sf http://127.0.0.1:18421/healthz` 确认返回 `{"ok":true,"mode":"live",...}`。
5. 核对主站单元的共享组、环境文件及 IPC 路径。重载 systemd，启动或重启主站。进入「管理后台 → Muse 生成服务」检查协议服务健康状态、账号线路与可用数，使用授权测试账号核验发送、同步、媒体下载、删除和重启恢复。初始总并发和每用户并发均为 1，按空闲账号和资源实测逐步调整，上限与 `--max-concurrent-turns 8` 一致。

## 从阶段 4 升级和清理

1. 上线前核对跨日、多账号的灰度记录。文字至少 100 次、图片 50 次、视频 20 次、删除 10 次，成功率达到前 7 天基线，媒体源缺失显著下降。重复提交、错误批准、串轮、重复计费和存量旧浏览器会话均须为零。未通过时保持现有版本，暂缓卸载和清理。
2. 暂停新请求并等在途任务结束。备份旧版 Node 发布目录、协议二进制、两个服务单元及覆盖文件、环境文件、完整私有存储和独立 IPC 目录。另存外置 `LUMA_MUSE_PROXIES_FILE`（须位于 `/home`、`/root` 之外且服务组可读）。保留 `muse/accounts.json`、`muse/proxies.json`、`muse/proxy-settings.json`、`muse/proxy-settings.configured`、`muse-chat/`、身份、配额、媒体及所有未消费的 Cookie 日志。备份仅允许管理员读取，先验证可恢复。
3. 在新发布目录安装主站和协议服务，避免覆盖安装遗留旧模块。迁移站点定制项后，从生效配置移出旧的 `lumavision.service.d/muse-protocol.conf`，清除 `LUMA_MUSE_DRIVER`、`LUMA_MUSE_CHROMIUM` 和 `LUMA_MUSE_CDP_PORT`。执行 `systemd-analyze verify /etc/systemd/system/lumavision{,-muse-protocol}.service`（Bash），再执行 `systemctl daemon-reload`。先重启协议服务并核对健康状态，再重启主站并完成上述验收。核对生效线路、历史同步、待核对轮次及 IPC 日志恢复情况，禁止清空未处理目录。
4. 观察期通过后，确认站点不再启动 Chromium 或监听旧调试端口，并确认其他服务没有使用同一软件包或配置。记录已安装版本，先用 `apt-get -s remove chromium` 检查影响范围，再按实际安装情况执行 `apt-get remove chromium`。避免批量清理依赖。确认 `/var/lib/lumavision/muse/profile/` 是本服务的旧目录且无打开文件，在停写窗口将该目录单独移入受限备份区。确认回滚窗口结束后再按保留策略销毁该副本。不要移动整个 `muse/` 目录。
5. 回退时先暂停写入并保全新增数据，恢复匹配的上一版程序、单元及配置。旧版若需要浏览器，再恢复记录的软件包版本与旧配置目录。重新载入 systemd，按依赖顺序启动并核对账号、会话、交付和配额。当前版本无法通过切换环境变量恢复旧引擎。
