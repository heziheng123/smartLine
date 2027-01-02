# SmartLine 架构与数据说明

## 1. 总体架构

SmartLine 是本地优先单页应用。React 负责视图，Zustand 管理五个业务数据域，Markdown 笔记使用独立的 Yjs 文档域，IndexedDB 保存主数据；Liveblocks 是可选实时同步层，Cloudflare Pages Functions 提供认证、令牌和归档 API。

```mermaid
flowchart LR
  UI["React 六个业务视图"] --> CMD["领域命令与副作用规划"]
  CMD --> STORES["Zustand 数据域"]
  STORES --> IDB["IndexedDB / localforage"]
  STORES --> JOURNAL["字段写入日志与离线队列"]
  JOURNAL --> LB["Liveblocks 统一工作区"]
  UI --> BACKUP["完整备份与压缩快照"]
  BACKUP --> IDB
  BACKUP --> R2["Cloudflare R2 月度归档"]
  AUTH["GitHub OAuth + HMAC 会话"] --> TOKEN["Pages Function 签发房间令牌"]
  TOKEN --> LB
```

## 2. 技术栈

| 层次 | 技术 |
| --- | --- |
| UI | React 18、TypeScript、Framer Motion、Lucide |
| 构建 | Vite 6、PostCSS、gzip/Brotli 产物 |
| 状态 | Zustand 5、Liveblocks Zustand middleware |
| 本地存储 | localforage / IndexedDB；localStorage 保存设置、租约和紧急日志 |
| 日期与布局 | Day.js、本地日期函数、D3 层级/缩放/绘制 |
| 拖拽 | `@hello-pangea/dnd` |
| 安全渲染 | DOMPurify、CSP 与响应安全头 |
| 服务端 | Cloudflare Pages Functions、GitHub OAuth、Liveblocks REST、R2 |
| 测试 | Node test runner、系统模拟、Playwright |

## 3. 数据域

### 3.1 Timeline 域

字段包括 `tasks`、`groups`、`notes`、`milestones`、`lifeStages`。`Task` 同时代表年度项目和项目文档容器，`blocks` 是当前项目内容载体：文本块保存纯文本，智能任务块保存结构化 header 与富文本 body。

分组中的 `children` 是任务副本；`reconcileTimelineTaskCopies` 按 ID 维持顶层任务与分组副本一致，业务读取通过 `getUniqueTasks` 去重。

Timeline store 的 header 更新先运行任务规则校验，再规划知识节点、EBB 和每日排程副作用，提交各 store 更新，最后登记可撤销操作。

### 3.2 Daily 域

`schedules` 以 `YYYY-MM-DD` 为键，每日包含 `items`（时段有序事项）和 `blocks`（带起止时间的时间块）。

项目任务和复习任务不会复制完整业务对象，只保留稳定 `sourceId` 及显示快照。读取时从 Timeline/EBB 域解析源对象，避免用名称关联。

### 3.3 EBB 域

字段包括 `reviewTasks`、`inboxItems`、`outlineNodes`、`ebbSettings`。复习链身份优先使用 `graphNodeId`，旧数据回退为主题名。`roundOrder` 是稳定轮次身份，到期日改变不改变轮次。

复习调度步骤：

1. 解析复杂度或自定义间隔；
2. 计算 `dueDate = startDate + interval`；
3. 同主题同日冲突时向后移动；
4. 智能分散在最大窗口内检查任务数、积分负载和主题间隔；
5. 完成时验证所有前序轮次；
6. 按轮次和复杂度计算积分与预计时长。

### 3.4 Graph 域

知识节点保存父级、状态、归档、学习记录和显示信息。归一化删除悬空父级、自父级和循环关系。激活状态采用后序递归：叶节点读取自身状态，父节点由所有可见直接子节点状态派生。

绑定由独立 binding store 和领域函数处理。项目任务完成时，系统根据绑定数量、复习状态和用户选择决定是否激活节点、创建复习链或只完成项目任务。

### 3.5 历史地图数据

工作区继续读取早期人生地图字段和项目的 `planningAreaId`，以兼容备份、快照和旧工作区同步。整站备份也保留此前存在本机的思维导图文档和图片。白板使用独立存储。

### 3.6 笔记域

Markdown 笔记不进入统一工作区房间，而是使用独立的 Yjs 文档：

- 目录文档记录笔记元信息、回收站、双向链接与别名；每篇笔记是独立 `Y.Doc`，正文保存在 `markdown` 文本中；
- 本机通过 `y-indexeddb` 持久化到 IndexedDB；登录后目录与每篇笔记使用 `workspace-{owner}-notes-{id}` 房间经 Liveblocks Yjs provider 同步，离线编辑在重连后合并；
- 版本历史保存在文档内的 `versions` map（最多 20 个版本，超过条数或体积时淘汰最旧版本）；附件单独存放在 IndexedDB，登录后通过 `/api/note-attachments/*` 同步；
- 笔记域不包含在完整工作区备份、本地恢复点和云端每日恢复点中，导出使用 Markdown 或 ZIP。

## 4. 跨域业务事务

```mermaid
flowchart TD
  A["用户修改项目任务"] --> V["共享任务规则校验"]
  V --> P["planProjectTaskEffects"]
  P --> T["更新 Timeline header"]
  P --> D["同步 Daily 排程"]
  P --> E["创建或调整 EBB 轮次"]
  P --> G["更新 Graph 节点与记录"]
  T --> H["记录 operationHistory"]
  D --> H
  E --> H
  G --> H
  H --> J["统一工作区字段日志"]
```

撤销记录保存修改前 patch、预期修改后值和相关 Daily 快照。执行撤销时先比较当前值；若用户已在之后修改字段，撤销失败并提示冲突，避免覆盖新数据。

## 5. 日期、布局与顺延

业务日期统一使用 `YYYY-MM-DD`。`dateSafe.ts` 提供本地午夜构造、加减天、比较和差值，避免把无时区日期误按 UTC 解析。

年度时间轴先生成时间戳，再以区间着色思路分配行：主线任务优先布局，普通任务按开始日和结束日排序，放入第一个不重叠行；随后按月切片生成任务段、便签段、里程碑和分组边界。

整项目顺延使用“纯规划 + 命令提交”：纯函数生成新项目与新 schedules，命令层一次提交并登记撤销。时间块冲突时转为时段项，保证来源任务不丢失。

## 6. 持久化

每个 store 先从 IndexedDB hydrate，再允许 UI 进入完整工作区。写入有防抖、重试和状态标记。localStorage 仅承担同步设置、设备 ID、revision、跨标签页租约、少量 UI 偏好和 IndexedDB 不可用时的紧急日志。

启动时恢复 store、迁移旧数据、启动 revision 追踪、跨标签页广播和同步重连。Service Worker 延迟注册，不缓存 API、认证或 Liveblocks 请求。

## 7. 统一工作区同步

当前 schema 为 `12`。统一房间 ID 形如 `workspace-{identity}-{roomCode}`，工作区 store 映射到同一工作区的不同字段。启用服务端提交的房间由 D1 条件更新当前版本、数据和操作回执，Liveblocks 提供版本通知。客户端读到较新版本后重新合并，只有已确认的队列版本才出队。

schema 演进：schema 5 引入固定项目大类；schema 6 支持全局关键日期及项目—目标、关键日期—项目可选关系；schema 7 增加 `planningAreaId`；schema 8 增加实体投影和地图备份；schema 9 曾引入专注数据；schema 10 完整移除该功能及其同步字段；schema 11 为当前版本（专注数据移除后的同步格式修订）。

支持的 schema 版本为 1–12。云端要求更高的数据版本或写入协议时，拒绝旧版提交并保留本机队列。

- **首次连接保护**：比较远端与本地完整内容 hash 和摘要；双方非空且不同则拒绝连接，需用户显式选择以哪端为准。
- **版本门禁**：远端 schema 高于本地支持版本时立即拒绝连接，防止旧客户端覆盖更新格式的数据。
- **写入日志**（`workspaceLocalWriteJournal.ts`）：`createWorkspaceTrackedSet` 包装每个 store 的 `setState`，在 hydration 完成后捕获本地写入并送入离线队列，远端 Liveblocks 推送绕过此路径，不被误记为本地操作。
- **离线队列**（`workspaceSyncQueueCore.ts`）：队列保存在 IndexedDB，并有 localStorage 紧急副本；每次写入生成唯一 `writeId`，清除时比对 token 防止旧 flush 误删新数据。重连后由主标签页（`workspaceTabCoordinator.ts`）执行 flush。
- **三方合并**（`workspaceSyncCore.ts` `mergeWorkspaceValue`）：base/local/remote 三方递归合并。带 `id` 的实体数组**按实体 ID 独立合并**，设备 A 修改 task-1 与设备 B 修改 task-2 不会互相覆盖。叶节点冲突（两端都相对 base 做了不同修改且无法自动合并）记录冲突路径（如 `tasks[one].title`、`tasks[task-1].blocks[block-1].header.date`），整字段只有在同一叶节点真正冲突时才被标记，不会因数组中存在其他无关修改而误报。
- **实体/属性级冲突**：`parseWorkspaceConflictPath` 把冲突路径解析为字段 + 实体 ID + 属性链；`collectBlockedEntitiesFromConflictPaths` 归并出按字段分组的阻塞实体集合。只有冲突实体被保留为云端版本，同一字段中未冲突的实体/属性照常提交；`filterConflictingLeaves` 让冲突属性回退到云端值、其余属性保留合并结果。冲突路径记入 `WorkspaceConflictRecord.conflictPaths`，SyncDialog 以「实体 X 的 Y」展示；冲突副本恢复按属性级合并（仅替换冲突属性，其余保留当前值）。
- **冲突副本**：无法安全合并的字段及对应的远端快照保存成 `WorkspaceConflictRecord`，用户可在 SyncDialog 中查看字段详情并选择保留哪端，不静默覆盖。已解决的副本归档在折叠的历史区：内容相同（按规范化 JSON 指纹）的副本自动去重只留最新，保留上限 20 条，超过 30 天在界面提示清理；自动裁决后剔除与云端一致字段只留可恢复差异。恢复前先与当前数据比对，无差异直接提示无需恢复；恢复按实体 `id` 合并（副本缺失的实体找回、副本外的新数据保留），而不是整字段覆盖。待处理（active）冲突永不自动删除。
- **跨标签页协调**：`BroadcastChannel('smartline-workspace-v1')` 实时广播字段变更；写队列临界区优先使用 Web Locks API，Safari 等不支持的浏览器回退到 localStorage 租约（15s 过期 + 32ms 竞争窗口）。

旧架构使用 Timeline、EBB、Daily、Graph、Life Map 五个房间。迁移读取所有旧房间、生成完整备份并比较摘要和 SHA-256；验证一致后才切换统一房间，且不删除源房间。已迁移设备的 `localStorage` 中 `smart-line-sync-architecture-v1` 为 `{"architecture":"unified"}`。

- **时间点恢复**（`WorkspaceTimePoints`）：SyncDialog 主区域按时间倒序列出恢复点，显示相对时间、来源、来源设备与同步状态，可单条导出为备份文件；「恢复到此时间点」先调用 `previewWorkspaceRestore` 展示将变更的域与实体差异，确认后自动创建一条「恢复前」快照再整体还原，并按 `restore` 来源强制推送云端，避免恢复结果被旧队列覆盖。
- **共享恢复点**（`workspacePoints.ts` + `/api/workspace-points`）：登录且启用云端存储后，手动/自动/恢复前恢复点先写本机 IndexedDB（离线缓存 + 上传队列 `smart-line-workspace-point-outbox-v1`）再上传到 R2 `users/{userId}/workspace-points/index.json`（单对象元数据索引，ETag 条件写重试）与 `users/{userId}/workspace-point-chunks/{hash}`（压缩分块，内容寻址去重）。上传按内容指纹去重（忽略 header 这类易变段），服务端写入后按保留策略裁剪索引并回收超过 10 分钟宽限期的孤儿分块；客户端把云端列表镜像到本地快照缓存，实现离线列表与离线恢复。未登录或接口不可用时退回纯本机恢复点。
- **自动恢复点**：`useWorkspaceLifecycle` 按可配置间隔（`workspaceSnapshotSettings.ts`，默认 360 分钟，范围 5 分钟–7 天，存于 `smart-line-auto-snapshot-interval-minutes`）生成自动快照；`createAutoRecoveryPoint` 比较内容 hash（忽略 header 的导出时间/修订号/设备 ID），与最新快照一致时不新增，避免无意义堆叠。登录后该间隔通过 `/api/workspace-settings` 按账号共享。
- **云端每日恢复点**：R2 的 `users/{userId}/workspace-history/{YYYY-MM-DD}.json` 通过 `/api/workspace-history`（列表，按前缀分页）与 `/api/workspace-history/{date}`（读取）接入时间点面板，可直接「恢复到此天」，同样走预览 + 恢复前快照流程。
- **被覆盖的本地修改**：自动合并时保留落败一侧到 `workspaceAlternateHistory`（键 `alternate:{recoveryId}`，上限 500）。SyncDialog 的「被覆盖的本地修改」区可按实体路径单独找回（`applyWorkspaceAlternateToField` 只回写该路径，并支持 `$order` 重排），也可忽略丢弃。

笔记目录与正文使用独立的 `workspace-{owner}-notes-*` 房间，不参与上述统一工作区合并、冲突副本和整库恢复点。

## 8. 备份、快照和归档

完整备份顶层结构如下：

```text
kind: smart-line-workspace
schemaVersion: 11
revision / exportedAt / deviceId
timeline / lifeMap / ebb / graph / daily / settings
```

导入验证顶层类型、唯一 ID、日期/时间、跨引用和各域结构，恢复前创建本地快照。快照为 format 2，按 section（header、timeline、lifeMap、ebb、graph、daily、settings，以及可选的 mindMap、whiteboards、reviews）分块存储；支持 `CompressionStream` 时使用 gzip，相同内容块按 hash 复用，`retainSnapshots` 保留最新 3 个检查点、48 小时内每小时、30 天内每日及每月归档，总数上限 48。Markdown 笔记及其附件不在整站备份与快照范围内。

R2 归档以 GitHub 用户 ID 和 `YYYY-MM` 生成对象键（整库归档）；每日恢复点为 `workspace-history/{YYYY-MM-DD}.json`。PUT 最大 10 MiB，使用 ETag 与 `If-Match`/`If-None-Match` 防止多设备覆盖。未绑定 R2 时 API 返回 503，不影响本地和 Liveblocks 功能。

共享恢复点位于 `users/{userId}/workspace-points/index.json`（元数据索引）与 `workspace-point-chunks/`（分块）；自动保存间隔位于 `users/{userId}/workspace-settings.json`。

## 9. 认证与安全边界

- OAuth 使用随机 state、PKCE S256 和 10 分钟临时 cookie；
- 只有 `ALLOWED_GITHUB_LOGIN` 可创建会话；
- 会话由至少 32 字符密钥做 HMAC-SHA256 签名；
- cookie 为 HttpOnly、Secure、SameSite=Lax，有效期 30 天；
- 修改型 Pages API 检查同源 Origin；
- Liveblocks token 只授予请求房间写权限；
- 统一房间必须匹配当前 GitHub ID 或历史 login 前缀；
- R2 对象按 GitHub 用户 ID 隔离。

静态响应头包括 CSP、`nosniff`、禁止 frame、严格 referrer 和 Permissions Policy。富文本通过 DOMPurify 净化：禁止布局样式、类名/ID、表单、SVG/MathML、嵌入对象和 data URI 图片，外部图片只允许 HTTPS；安全扫描会防止高风险白名单被意外重新放开。

## 10. 加载与性能

主应用同步加载壳层，六个主视图、同步弹窗和表格导入均动态 import。Rollup 把 React、Liveblocks、D3、Day.js、Motion、Zustand、DOMPurify 和图标库拆为独立 chunk，并生成 gzip/Brotli 文件。

SheetJS chunk 较大，但仅在表格导入路径加载。各主视图由 Suspense 和 Error Boundary 包裹，模块加载或渲染失败显示局部恢复界面。

人生地图的滚动热路径使用 CSS sticky 保持 128px 分类栏、项目内部标签和人生时期标题，不再在 rAF 中遍历胶囊写入 transform。小地图关闭时滚动过程对画布不产生逐帧样式写入；开启时只更新小地图窗口。父子索引、分类范围和统计在 React 渲染前通过 `Map` 线性聚合，水平虚拟化保留稳定 overscan。

## 11. 兼容与迁移原则

- load/import 先归一化旧字段；Markdown 待办仅作一次性迁移来源，当前载体是 blocks。
- 旧 `graphNodeId` 与新 `graphNodeIds` 同时读取，写入逐步转向数组。
- 旧复习轮次缺少 `roundOrder` 时确定性补齐。
- Life Map schema 迁移保持旧字段可读，写入使用独立 store。
- 高版本工作区不允许旧客户端降级写入。
