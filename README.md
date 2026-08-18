# DeepSeek Desktop Workspace

基于 DeepSeek Harness 与 Electron 的本地桌面工作区，在项目模式之外集成了 DeepSeek Web 纯对话模式，并提供仅监听本机的 OpenAI 兼容网关。

> [!WARNING]
> 本项目为非官方项目，仅供个人学习、技术研究与交流使用，禁止用于任何商业用途，也不得用于任何违反法律法规、侵犯他人合法权益或从事违法犯罪活动的场景。使用者应自行遵守所在地法律法规、DeepSeek 服务条款及相关平台规则，并自行承担使用本项目产生的责任。
>
> 本项目与 DeepSeek 官方无隶属、授权或合作关系。项目中涉及的名称、商标及其他权利归其各自权利人所有。如有内容侵犯了您的合法权益，请通过 Issue 联系，核实后将及时删除相关内容或下架项目。

## 使用提醒

> [!CAUTION]
> DeepSeek 官方风控可能较严格。当前项目仅支持登录一个 DeepSeek Web 账号，不提供多账号管理或轮询功能；同一账号同时进行的请求请控制在 2 个以内。请勿通过短时间大量请求、频繁登录登出或高并发调用来规避服务限制，账号被限制、封禁或服务中断均由服务方决定，本项目不保证可以避免此类情况。
>
> 如果将本地网关配置到 Chatbox、RikkaHub 等第三方客户端，请不要点击“测试连接”。这类客户端的探测请求可能触发额外的 Web API 请求或风控检查；建议确认配置后直接发送一条最小测试消息，并遵守 DeepSeek 服务条款。

## 功能概览

### 项目模式

- 保留 Harness 的完整项目工作区与 Agent 能力。
- `harness/` 和 `desktop/` 相互独立，桌面启动器不会修改 Harness 源码。
- Harness、桌面端和扩展共享同一个 `DSH_HOME`，默认路径为 `~/.dsh`。

### 纯对话模式

侧边栏提供「新建纯对话」和 DeepSeek Web 最近对话列表。首次使用时会在应用内打开 DeepSeek 官方登录页，登录成功后即可直接对话。

- 支持快速模式、专家模式和识图模式。
- 支持深度思考、智能搜索、Markdown、代码块与流式输出。
- 支持图片和文件上传；专家模式不支持附件。
- 支持停止生成、重试、编辑、重命名、删除及历史对话同步。
- 对话、标题和删除状态以 DeepSeek 服务端为准，本地不另建聊天记录数据库。

登录信息保存在 Electron 独立的 `persist:deepseek-chat` 分区中，不会传给页面渲染进程；退出登录只会清理该应用的专用登录分区，不影响系统浏览器。

### DeepSeek Web OpenAI 本地网关

桌面端将当前 DeepSeek Web 登录会话封装为 OpenAI 兼容接口，默认启用并监听 `127.0.0.1:8000`。服务只接受带有安装实例专属 Bearer Key 的本机请求。

目前主要支持：

- `GET /v1/models`
- `POST /v1/chat/completions`
- `POST /v1/responses`
- 流式输出、结构化输出、附件，以及 Responses 的存储和后台任务能力
- Function Tool 调用兼容；该能力通过结构化提示模拟，并非 DeepSeek Web 原生 Tool Calling

从侧边栏「最近」标题旁的设置按钮或托盘菜单打开「本地 API 设置」，可以启停服务、修改端口、复制 Base URL 和 API Key，或重新生成 Key。端口被占用时服务不会自动更换端口，以免已保存的客户端配置失效。

OpenAI 兼容客户端可使用以下配置：

| 配置项 | 值 |
| --- | --- |
| Base URL | `http://127.0.0.1:8000/v1` |
| API Key | 从「本地 API 设置」中复制 |
| Model | `deepseek-chat`，其他可用模型以 `/v1/models` 返回为准 |

调用示例：

```sh
curl http://127.0.0.1:8000/v1/responses \
  -H "Authorization: Bearer <在本地 API 设置中复制的 Key>" \
  -H "Content-Type: application/json" \
  -d '{"model":"deepseek-chat","input":"你好，请介绍一下你自己。"}'
```

使用网关前需要先在桌面端登录 DeepSeek。每次 API 请求会创建独立的临时 DeepSeek 云端会话，并在请求结束后删除；异常退出后的待清理会话会在后续自动处理。网关依赖 DeepSeek Web 私有协议，因此不保证与官方 OpenAI API 完全一致，仍受账号并发限制、服务端风控和 DeepSeek 服务条款约束。

## 环境要求

- Node.js `^22.19.0` 或 `>=24.0.0`
- pnpm `11.7.0`（项目已在 `package.json` 中声明）
- 使用纯对话模式或本地网关时，需要可正常登录的 DeepSeek Web 账号

项目包含 `.nvmrc`。使用 nvm 时首次执行 `nvm install`，之后统一启动器会自动使用已安装的 Node.js 版本。

## 一条命令启动

```sh
cd deepseek
pnpm dev
```

首次运行会自动完成：

1. 安装 `harness` 依赖
2. 安装 `desktop` 依赖
3. 构建 Harness（仅在构建产物不存在时）
4. 启动 Electron 桌面端

需要隔离环境时，可以在命令前设置自定义 `DSH_HOME`：

```sh
DSH_HOME=/absolute/path/to/dsh-home pnpm dev
```

## 常用命令

```sh
pnpm setup                         # 只安装并准备，不启动
pnpm build                         # 生成当前系统/架构的安装包
pnpm build:app                     # 只编译 Electron，不生成安装包
pnpm build:mac                     # 在 Mac 上生成当前架构的 DMG 和 ZIP
pnpm build:win                     # 在 Windows 上生成当前架构的 NSIS 安装包
pnpm extension:add -- <package>    # 显式安装 Harness Web profile 扩展
```

例如安装扩展后启动：

```sh
pnpm extension:add -- github:deepseek-harness/turtle-ui
pnpm dev
```

## 构建说明

发行文件输出到 `desktop/dist/`。安装包自带 Harness 生产运行时和固定版本的 Node.js，不依赖目标机器预装 Node.js。打包不会执行扩展安装或更新，也不会把 `DSH_HOME` 打进安装包；应用升级后会继续使用原来的 `~/.dsh`，已安装扩展无需重装。

本地包默认不签名。Harness 包含原生依赖，为避免生成可以安装但无法运行的包，构建脚本会拒绝跨系统或跨架构打包：Windows 包必须在 Windows 上构建，macOS 包必须在对应架构的 Mac 上构建。

正式发布 macOS 版本时，准备好 Developer ID 证书或 `CSC_*` 环境变量后执行：

```sh
DEEPSEEK_SIGN=1 pnpm build:mac
```

构建流程会额外执行 macOS 签名完整性校验，公证仍需在发行流程中完成。

## 项目结构

```text
deepseek/
├── desktop/    Electron 桌面端、纯对话模式和本地 OpenAI 兼容网关
├── harness/    DeepSeek Harness 工作区
├── scripts/    统一启动、运行时装载、验证与打包脚本
└── README.md
```

桌面端的实现与开发细节见 [`desktop/README.md`](desktop/README.md)。
