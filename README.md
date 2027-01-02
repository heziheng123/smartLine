# SmartLine

SmartLine 是一个面向个人长期规划、项目执行、每日安排与复习管理的本地优先 Web 应用。它把年度项目、项目任务、每日时间安排、Markdown 笔记、艾宾浩斯复习和知识树放在同一个工作区中，并通过统一的数据协议保持跨视图联动。

项目基于 React 18、TypeScript、Vite 和 Zustand。浏览器端以 IndexedDB 为主存储；可选接入 GitHub OAuth、Liveblocks 实时同步和 Cloudflare R2 历史归档。应用同时提供 PWA、离线写入队列、完整工作区备份、整库时间点恢复和冲突恢复。

## 功能概览

- **项目规划**：年度时间轴、项目分组、里程碑、便签、块式项目文档和整项目顺延。
- **日程**：打开默认显示今天，汇总下一场事件、当天任务和未来七天的关键日期。支持列表与时间线展示、任务池拖拽、自由事项和数量进度。
- **笔记**：Markdown 笔记库，支持双向链接与反向链接、文件夹、全文搜索、版本历史、附件以及 Markdown/ZIP 导出，登录后逐篇同步。
- **周矩阵**：按周组织任务，提供待规划河流、跨日拖拽、批量处理和冷冻仓。
- **艾宾浩斯复习**：按复杂度与间隔生成复习轮次，支持负载分散、逾期调整和每日复习规划。
- **知识大盘**：树形知识结构、节点激活、项目任务绑定、复习联动、学习摘要和归档。
- **白板**支持绘图、文本、图片和模板，登录后可跨设备同步。
- **数据安全**：完整 JSON 备份、整库时间点恢复（可配置自动恢复点、单条导出、云端每日恢复点）、跨标签页协调、离线队列、三方合并、GitHub 准入和 R2 归档。

详细使用说明见 [产品与功能手册](docs/product-guide.md)，技术设计见 [架构与数据说明](docs/architecture.md)。

## 快速开始

环境要求：Node.js 22（CI 使用版本）、npm 10 或更高版本；Chromium 仅在端到端测试时需要。

```bash
npm ci
copy .env.example .env
npm run dev
```

默认开发地址为 `http://localhost:5173`。未配置 Liveblocks 时仍可使用本地功能；如需云同步，按 [部署指南](DEPLOY_GUIDE.md) 配置环境变量和 Pages Functions。

## 常用命令

| 命令 | 用途 |
| --- | --- |
| `npm run dev` | 启动 Vite 开发服务器 |
| `npm run dev:e2e` | 启动 E2E 专用开发服务器（关闭 HMR 与文件监听） |
| `npm run build` | TypeScript 检查并生成生产包 |
| `npm run lint` | 运行 ESLint |
| `npm run test:all` | 运行安全、测试类型、全部单元、系统和端到端测试 |
| `npm run test:unit` | 自动发现并运行全部单元测试 |
| `npm run test:sync` | 自动发现并运行同步、版本门禁、队列和 Service Worker 策略测试 |
| `npm run test:system` | 运行 store、迁移、跨域联动与持久化系统模拟 |
| `npm run test:auth` | 运行 OAuth、会话、Liveblocks 与 R2 鉴权测试 |
| `npm run test:types` | 严格检查测试代码类型 |
| `npm run test:e2e` | 运行桌面与小屏 Chromium 测试（自动启动 4173 端口） |
| `npm run test:e2e:ui` | 以 Playwright UI 模式调试 |
| `npm run check` | 类型检查并运行项目内固定版本的 `depcheck` |
| `npm run audit` | 查询 npm 已知依赖漏洞 |

测试矩阵、目录约定和调试说明见 [开发与测试指南](docs/development.md)。

## 运行模式

1. **纯本地模式**：不配置 Liveblocks，数据保存在当前浏览器 IndexedDB。
2. **兼容同步模式**：使用 `VITE_LIVEBLOCKS_PUBLIC_KEY` 连接旧房间，仅建议用于历史部署迁移。
3. **认证统一工作区**：GitHub OAuth 登录后，由 Pages Function 使用 `LIVEBLOCKS_SECRET_KEY` 为当前用户和房间签发最小权限令牌；这是正式部署推荐方式。

环境变量、Cloudflare Pages、R2 和迁移步骤见 [部署指南](DEPLOY_GUIDE.md) 与 [数据架构迁移指南](docs/data-architecture-migration.md)。

## 项目结构

```text
src/
  auth/                 GitHub 会话门禁
  components/           时间轴、项目文档、每日安排与通用 UI
  domain/               跨视图业务规则与纯计算
  ebb/                  艾宾浩斯复习模块
  graph/                知识大盘模块
  lifeMap/              历史人生地图数据兼容
  notes/                Markdown 笔记工作区（Yjs / IndexedDB 同步）
  services/             命令、撤销、备份、同步和归档
  store/                时间轴 store 与持久化
  utils/                日期、布局、导入和富文本净化
functions/              Cloudflare Pages Functions
public/                 PWA、Service Worker 和安全响应头
tests/                   领域、鉴权、同步和 Playwright 测试
scripts/                 安全扫描与系统模拟
docs/                    产品、架构、开发、审查与迁移文档
```

## 数据注意事项

- 首次连接统一工作区会比较本地与云端的摘要和 SHA-256；双方非空且不一致时拒绝自动覆盖。
- 启用同步、迁移房间、导入备份或升级 schema 前，先在“云同步与完整备份”中导出完整 JSON。
- 整库时间点恢复在“云同步与备份”中管理：自动恢复点默认每 6 小时一次，可在应用内调整为 5 分钟–7 天，内容未变时不新增；每个恢复点可单独导出。登录且配置 R2 后，云端每天保存一份恢复点，可按天恢复；未配置 R2 不影响本地恢复点。
- 不要手工编辑 IndexedDB 或 Liveblocks Storage；恢复时优先使用应用内时间点恢复、冲突副本和完整备份。
- Markdown 笔记、笔记附件和版本通过独立房间同步，不包含在整站 JSON 备份、完整历史和时间点恢复中，请用笔记工作区的“导出笔记库”留存。
- 完整备份当前 schema 版本为 `11`，支持导入版本 1–11，旧版本在导入时自动升级。
- 完整备份仍兼容早期的思维导图、人生地图及其本地数据。

## 文档索引

- [产品与功能手册](docs/product-guide.md)
- [架构与数据说明](docs/architecture.md)
- [开发与测试指南](docs/development.md)
- [部署指南](DEPLOY_GUIDE.md)
- [数据架构迁移指南](docs/data-architecture-migration.md)
