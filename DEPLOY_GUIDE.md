# SmartLine 部署指南

本指南面向 Cloudflare Pages 正式部署。纯本地使用只需 `npm ci && npm run dev`，不需要 GitHub、Liveblocks 或 R2。

## 1. 部署架构

正式推荐链路：

```text
浏览器 → Cloudflare Pages 静态站点
       → /api/auth/* GitHub OAuth
       → /api/liveblocks-auth 房间令牌
       → Liveblocks 统一工作区
       → /api/whiteboards/*、/api/whiteboard-images/*（D1 REVIEW_DB）
       → /api/workspace-history/*、/api/archives/*（可选 R2）
```

不要把 `LIVEBLOCKS_SECRET_KEY`、GitHub Client Secret 或 session secret 暴露为 `VITE_` 变量。只有 Public Key 可以进入浏览器构建。

## 2. 前置资源

### 2.1 GitHub OAuth App

在 GitHub Developer Settings 创建 OAuth App：

- Homepage URL：正式站点 origin，例如 `https://smartline.example.com`
- Authorization callback URL：`https://smartline.example.com/api/auth/github/callback`

记录 Client ID 和 Client Secret。Preview 域名如需登录，应使用独立 OAuth App 或明确加入对应 callback；不要频繁修改 Production callback。

### 2.2 Liveblocks 项目

创建 Liveblocks 项目并获取：

- Secret Key：Pages Function 签发令牌使用；
- Public Key：只在旧房间兼容迁移阶段需要。

正式稳定后应使用 `/api/liveblocks-auth`，而不是让浏览器长期持有 Public Key。

### 2.3 白板数据库和可选归档

白板同步使用复盘已绑定的 D1 数据库 `REVIEW_DB`。在该数据库的控制台执行一次 [0003_whiteboards.sql](migrations/0003_whiteboards.sql)，然后发布新版。此脚本只创建白板用表。使用 Wrangler 时可以执行 `wrangler d1 execute smartline-review --remote --file migrations/0003_whiteboards.sql`，其中 `smartline-review` 是数据库名称。需要在 Preview 测试白板同步时，对其独立的 D1 数据库也执行一次。上线后用同一个 GitHub 账号登录两台设备，验证白板文字和图片都能打开。

R2 仅用于可选的每日云端恢复点和月度历史归档。需要这些功能时创建 Production 和 Preview 两个不同 bucket，并分别绑定为 `SMARTLINE_R2`。

### 白板发布前验证

GitHub CI 末尾会用开启登录的生产构建运行预发布测试。测试使用临时 SQLite 数据库和测试会话，执行现有复盘库到白板库的迁移，再验证旧浏览器数据升级、两端同步图片和早期备份恢复。可在本机 PowerShell 重跑。

```powershell
$env:VITE_LIVEBLOCKS_AUTH_ENDPOINT='/api/liveblocks-auth'
$env:VITE_DISABLE_PUBLIC_KEY_FALLBACK='true'
npm run build
npx playwright test --config=playwright.preview.config.ts
```

验证 Cloudflare Preview 时，在预览项目绑定独立的 `REVIEW_DB`，依次应用 `migrations/` 中的 SQL，并配置该 Preview 的 GitHub 登录回调。打开 Preview，用同一测试账号在两个浏览器中登录。在一个浏览器写字和插入图片，到另一个浏览器确认都能打开。随后用测试备份文件查看恢复预览并完成恢复。浏览器还开着旧版本时，刷新旧版标签页后再继续编辑白板。

验证复盘后台补传时，先打开复盘，再断网保存一段测试文字。返回日程后重新联网，留在日程页面。在另一台已登录同一账号的设备打开当天复盘，确认收到这段文字。升级前只有本地待传记录的旧复盘，可以在对应日期点一次「立即同步」，把它加入当前账号的待传队列。

### 2.4 数据覆盖范围

| 数据 | 多端路径 |
| --- | --- |
| 项目、任务与文档、日程、复习任务、知识大盘 | Liveblocks 统一工作区。 |
| 旧地图文档和图片 | 本机已有的内容包含在整站备份中。旧版本读取已有云端文件的接口仍兼容。 |
| 白板名称、图形、文本和图片 | 登录后自动通过 D1 同步。离线改动在本机保存，联网后上传。不同元素的改动可合并，同一元素或名称发生冲突时保留白板副本。白板也包含在手动整站备份和时间点恢复中。 |
| 已保存的每日复盘、转写和复盘结构 | 复盘 API 和 D1。 |
| 复盘输入框里尚未保存为记录的文字草稿 | 本机保存，包含在整站备份中。 |
| Markdown 笔记、附件和版本历史 | 登录后通过独立的笔记房间（Liveblocks）按目录和单篇同步；本机 IndexedDB 保留离线副本。不属于整站备份与时间点恢复，需用「导出笔记库」单独留存。 |
| 原始录音、设备界面设置、撤销历史和本地恢复点 | 保存在产生它们的设备。 |
| 云端每日恢复点（启用 R2 时） | 每天一份完整工作区快照保存到 R2，可在「时间点恢复 → 云端恢复点」列出并按天恢复。 |

## 3. Cloudflare Pages 配置

连接 Git 仓库并设置：

- Framework preset：Vite 或 None
- Build command：`npm run build`
- Build output directory：`dist`
- Node.js：22

Pages 会自动识别仓库根目录的 `functions/`。`public/_headers` 会进入构建产物并由 Pages 应用。

### 3.1 构建变量

正式认证模式：

```env
VITE_LIVEBLOCKS_AUTH_ENDPOINT=/api/liveblocks-auth
VITE_DISABLE_PUBLIC_KEY_FALLBACK=true
```

迁移观察期：

```env
VITE_LIVEBLOCKS_PUBLIC_KEY=pk_live_or_test_value
VITE_LIVEBLOCKS_AUTH_ENDPOINT=/api/liveblocks-auth
VITE_DISABLE_PUBLIC_KEY_FALLBACK=false
```

只有完成统一工作区迁移并稳定验证后，才把 fallback 设为 `true` 并删除 Public Key。

### 3.2 服务端 secrets/vars

在 Production 环境设置：

```env
LIVEBLOCKS_SECRET_KEY=sk_live_xxx
GITHUB_CLIENT_ID=xxx
GITHUB_CLIENT_SECRET=xxx
ALLOWED_GITHUB_LOGIN=your_github_login
SMARTLINE_SESSION_SECRET=至少32字符的随机值
AUTH_ALLOW_DEV_BYPASS=false
```

`SMARTLINE_SESSION_SECRET` 建议使用密码管理器生成 32 字节以上随机值。修改它会使现有登录会话全部失效。

Preview 环境使用独立 secrets 和 R2 bucket；不得复用 Production Secret Key、OAuth secret 或 bucket。

## 4. 首次上线检查

1. 运行 `npm ci`、lint、build、领域测试、系统测试和 E2E。
2. 运行 `npm audit`，处理运行时和构建链漏洞。
3. 部署后访问 `/api/auth/session`，未登录应返回 401/no-store 响应。
4. 完成 GitHub 登录，确认非白名单账号不能进入。
5. 打开同步对话框，连接统一工作区并确认房间形如 `workspace-{identity}-{code}`。
6. 在两个标签页修改不同数据域，确认字段都保留。
7. 断网修改后恢复网络，确认离线队列清空且无冲突副本。
8. 检查响应头 CSP、frame deny、nosniff 和 Service Worker no-cache。
9. 如启用 R2，确认 `/api/workspace-history` 能列出恢复点日期、当天恢复点可下载和恢复，并测试首次 PUT、带 ETag 更新和错误 ETag 的 409。
10. 导出完整 JSON，并实际验证一次本地时间点恢复流程（恢复后应先产生「恢复前」恢复点）。

## 5. 旧房间迁移

历史部署可能使用五个房间：Timeline 主房间、`ebb-`、`daily-`、`graph-`、`life-map-`。迁移步骤详见 [数据架构迁移指南](docs/data-architecture-migration.md)。关键原则：

- 迁移前导出两份完整备份；
- 迁移是复制，不删除旧房间；
- 摘要和 SHA-256 都一致后才切换；
- 至少观察 30 天再停用 Public Key fallback；
- 任一端有不同非空数据时，不允许自动覆盖。

## 6. 云端文件与 R2 历史备份

R2 保存可选的每日完整恢复点和月度归档。`/api/mind-map-files/{documentId}/{fileId}` 保留供旧客户端访问账号下的历史图片。

每日完整恢复点 API：

- `GET /api/workspace-history`：列出当前账号已有恢复点的日期，返回 `{ "dates": ["YYYY-MM-DD", ...] }`（倒序、去重）；服务端按账号前缀分页读取（最多 20 页）。未登录返回 401，未绑定 R2 返回 503，读取失败返回 502。
- `/api/workspace-history/{YYYY-MM-DD}`：支持 GET、HEAD、PUT，对应对象键 `users/{userId}/workspace-history/{date}.json`。PUT 使用 ETag 条件写入，多设备冲突返回 409。
- 客户端在当天首次完成云端校验后写入一次完整工作区快照；「时间点恢复 → 云端恢复点」读取日期列表，可按天恢复，恢复前仍会创建本机安全快照。

共享恢复点 API（手动、自动、恢复前保存的恢复点，同账号多设备共用）：

- `GET /api/workspace-points`：列出当前账号的恢复点元数据（按时间倒序）。
- `/api/workspace-points/{id}`：支持 GET、PUT、DELETE。PUT 提交 `{ version: 1, meta, chunks }`，按内容指纹和可读性去重。与同一 ID 的内容不一致返回 409，保留策略不接纳时返回 422，客户端保留本机副本。新备份各有独立的 R2 数据对象，只有 ETag 条件写索引成功才确认保存。旧分块继续可读，自动负载清理只处理从索引退役的新对象。单个 PUT 最大 10 MiB。
- `/api/workspace-settings`：GET/PUT `{ "autoSnapshotIntervalMinutes": 5..10080 }`，按账号共享自动恢复间隔。PUT 携带 GET 返回的 ETag，首次创建用 `If-None-Match: *`。共享恢复点及其设置请求须携带与登录会话一致的 `X-SmartLine-Account`。
- 未登录返回 401，未绑定 R2 返回 503，跨站写请求返回 403。

月度归档 API 路径为 `/api/archives/{YYYY-MM}`，支持 GET、HEAD、PUT：

- 必须有有效 GitHub session；
- 月份严格匹配 `YYYY-MM`；
- payload 必须为 JSON，`version` 为 1 且 `period` 与路径一致；
- 最大 10 MiB；
- 对象按 GitHub 用户 ID 隔离；
- 已存在对象的更新必须携带当前 ETag，否则返回 409。

两类 R2 对象都按 GitHub 用户 ID 隔离、最大 10 MiB，并使用 ETag 条件写入避免设备间静默覆盖。R2 不是 Liveblocks 的替代品，也不是逐笔实时日志。

### 统一工作区服务端提交预发布

使用独立 D1 并绑定为 `WORKSPACE_SYNC_DB`，在该库应用 [0004_workspace_sync.sql](migrations/0004_workspace_sync.sql)。前端预览构建设置 `VITE_WORKSPACE_SERVER_SYNC=true`，后端使用 `WORKSPACE_SYNC_ROOMS` 指定逗号分隔的已初始化统一房间 ID（仅支持 `workspace-gh_<GitHub ID>-<房间号>`）。未列入的房间继续使用原有连接方式。预览使用独立 Liveblocks 项目和 D1，同一套授权仍可用于笔记等独立房间。

加入名单前先安排短时暂停编辑，补传各端离线队列并导出源房间备份。入列后的授权将该 Liveblocks 房间设为浏览器只读，旧客户端已有的写令牌应先失效，尤其要确认不存在仍可写入的公开兼容连接。第一个新版连接从该房间原子导入一次。之后 D1 才是工作区的权威数据源，Liveblocks 用于通知，客户端还会定期检查版本。两台设备都验证过补传与恢复后再扩大名单。

排查时从名单移除已迁移房间会暂停提交，同时保留 D1 数据。回滚前端不能使旧 Liveblocks 副本重新成为权威，恢复服务时应保留 D1 并恢复原名单。

## 7. 回滚

静态版本回滚前先确认旧版本支持当前 `schemaVersion`。如果云端由更高版本写入，旧客户端会拒绝连接，这是保护行为，不应绕过。

推荐顺序：

1. 暂停多设备编辑；
2. 从当前版本导出完整备份；
3. 保留当前 Pages deployment；
4. 验证待回滚版本支持当前 schema 12，并能访问该工作区当前使用的提交方式；
5. 回滚静态部署但不删除 Liveblocks 数据或可选的 R2 归档；
6. 登录、hydrate、离线队列和导出全部验证后恢复使用。

## 8. 监控与维护

- 每次依赖更新运行完整测试和 `npm audit`；
- 定期检查 Pages Functions 4xx/5xx、Liveblocks 连接及文件额度和 R2 归档 409；
- 关注 IndexedDB 容量、恢复点数量和离线冲突副本；
- 保留至少一份不在浏览器中的完整 JSON；
- OAuth、Liveblocks 和 session secret 轮换要分阶段进行，避免同时失去登录和同步能力。

## 9. 常见问题

### 登录后立即返回登录页

检查 callback URL、HTTPS、cookie、session secret 长度和白名单用户名。Cloudflare Preview 域名必须在对应 OAuth App 中配置 callback。

### `/api/liveblocks-auth` 返回 503

`LIVEBLOCKS_SECRET_KEY` 缺失或不以 `sk_` 开头。变量必须配置在 Pages Functions 环境，不是前端构建变量。

### 统一工作区提示本地和云端冲突

这是失败关闭保护。新版同步弹窗会显示“以云端为准”和“以本机为准”，执行前自动保存双方本地恢复点。先确认哪台设备的数据更完整，再选择方向；不要清 localStorage 或 IndexedDB 规避提示。

### 新电脑输入房间号后看不到平板旧数据

认证模式会先检查统一工作区，再检查历史五房间架构。发现旧数据后会先保存恢复点并迁移；如果两端都有不同内容，会要求明确选择方向。确认生产构建设置了 `VITE_LIVEBLOCKS_AUTH_ENDPOINT=/api/liveblocks-auth`，且 Pages Functions 中的 `LIVEBLOCKS_SECRET_KEY` 和 GitHub 白名单配置正确。

### R2 返回 409

归档已被其他设备修改。重新 GET/HEAD 获取最新 ETag，合并或确认内容后再 PUT。

### 云端恢复点读取失败

「时间点恢复 → 云端恢复点」提示读取失败时，依次检查：是否已登录；Pages 环境是否绑定 `SMARTLINE_R2`；`/api/workspace-history` 是否返回 401/503/502。该错误不影响本地恢复点、完整 JSON 备份和云同步；恢复云端恢复点前仍会自动保存本机恢复点。

### PWA 更新后仍显示旧界面

确认 `service-worker.js` 响应为 `no-cache, no-store`，刷新并等待新 worker 激活；不要给 service worker 文件设置 immutable 缓存。
