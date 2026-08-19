# DeepSeek Desktop

**一个桌面入口，连接 Harness 项目工作区、DeepSeek Web 对话和本地 OpenAI API。**

把需要浏览器登录的 DeepSeek 对话带到桌面，也可以让支持 OpenAI 协议的客户端通过 `localhost` 调用 DeepSeek Web。

## 你可以做什么

| 模式 | 适合场景 | 核心能力 |
| --- | --- | --- |
| **项目模式** | 编程、文件处理、Agent 工作流 | 使用 Harness 项目工作区与扩展生态 |
| **纯对话模式** | 日常问答、深度思考、联网搜索 | 快速 / 专家 / 识图，流式输出、Markdown、历史同步 |
| **本地 OpenAI 网关** | 在其他客户端或自己的脚本中调用 | `chat/completions`、`responses`、流式输出、附件与工具调用兼容 |

### 纯对话模式

侧边栏提供「新建纯对话」和 DeepSeek Web 最近对话。登录一次后，可以直接使用：

- 快速模式、专家模式、识图模式
- 深度思考、智能搜索、Markdown 与代码块
- 图片和文件上传（专家模式不支持附件）
- 停止生成、重试、编辑、重命名、删除和历史对话同步

对话数据、标题和删除状态以 DeepSeek 服务端为准，本地不另建聊天记录数据库。登录信息保存在独立的 Electron `persist:deepseek-chat` 分区中，不会传给页面渲染进程。

## 30 秒启动

环境要求：Node.js `^22.19.0` 或 `>=24.0.0`，pnpm `11.7.0`。项目包含 `.nvmrc`，使用 nvm 时首次执行 `nvm install` 即可。

```sh
cd deepseek
pnpm dev
```

首次运行会自动安装依赖、构建 Harness 并启动 Electron。启动后：

1. 在应用内登录 DeepSeek。
2. 侧边栏选择项目会话，或点击「新建纯对话」。
3. 需要给其他客户端使用时，打开「本地 API 设置」，复制 Base URL 和 API Key。

需要隔离配置时，可以使用独立的 Harness home：

```sh
DSH_HOME=/absolute/path/to/dsh-home pnpm dev
```

## DeepSeek Web OpenAI 本地网关

桌面端默认在 `127.0.0.1:8000` 启动仅限本机访问的 OpenAI 兼容服务。网关复用应用内 DeepSeek Web 登录状态，并使用安装实例专属 Bearer Key 鉴权。

### 客户端配置

| 配置项 | 值 |
| --- | --- |
| Base URL | `http://127.0.0.1:8000/v1` |
| API Key | 从「本地 API 设置」复制 |
| Model | `deepseek-chat`，其他模型以 `/v1/models` 返回为准 |
| 推荐协议 | `openai-responses`；同时支持 `openai-completions` |

可用接口包括：

- `GET /v1/models`
- `POST /v1/chat/completions`
- `POST /v1/responses`
- Responses 流式输出、存储、后台任务、输入压缩和输入条目查询

示例：

```sh
curl http://127.0.0.1:8000/v1/responses \
  -H "Authorization: Bearer <从本地 API 设置复制的 Key>" \
  -H "Content-Type: application/json" \
  -d '{"model":"deepseek-chat","input":"你好，请介绍一下你自己。"}'
```

在「本地 API 设置」中可以启停服务、修改端口、复制地址和密钥，或重新生成密钥。端口被占用时不会自动换端口，以免已保存的客户端配置失效。

网关会为每次请求创建临时 DeepSeek 云端会话，并在结束后清理；异常退出后的待清理会话会在后续处理。Function Tool 调用通过结构化提示模拟，可靠性与原生 Tool Calling 不同；DeepSeek Web 私有协议也可能变化。

## 使用前必读

> [!CAUTION]
> DeepSeek 官方风控可能较严格。当前项目**仅支持一个 DeepSeek Web 账号**，没有多账号管理或轮询功能；同一账号同时进行的请求请控制在 **2 个以内**。请避免短时间大量请求、频繁登录登出和高并发调用，账号限制、封禁或服务中断由服务方决定，本项目不保证可以避免。
>
> 如果把本地网关配置到 Chatbox、RikkaHub 等第三方客户端，请不要点击“测试连接”。探测请求可能触发额外的 Web API 请求或风控检查；建议确认配置后直接发送一条最小测试消息。

本项目依赖 DeepSeek Web 私有接口，不是 DeepSeek 官方客户端，也不保证与官方 OpenAI API 完全兼容。使用前请确认符合 DeepSeek 当前服务条款；账号、请求内容和调用频率由使用者自行负责。

## 非官方项目声明

> [!WARNING]
> 本项目仅供个人学习、技术研究与交流使用，禁止用于商业用途，不得用于违法犯罪或侵犯他人合法权益的活动。使用者应遵守所在地法律法规、DeepSeek 服务条款及相关平台规则，并自行承担使用本项目产生的责任。
>
> 本项目与 DeepSeek 官方无隶属、授权或合作关系。项目中涉及的名称、商标及其他权利归各自权利人所有。如有内容侵犯您的合法权益，请通过 Issue 联系；核实后将及时删除相关内容或下架项目。

## 常用命令

```sh
pnpm setup                         # 安装并准备，不启动
pnpm build                         # 生成当前系统/架构的安装包
pnpm build:app                     # 只编译 Electron
pnpm build:mac                     # macOS DMG + ZIP
pnpm build:win                     # Windows NSIS 安装包
pnpm extension:add -- <package>    # 安装 Harness Web profile 扩展
```

例如：

```sh
pnpm extension:add -- github:deepseek-harness/turtle-ui
pnpm dev
```

## 构建与项目结构

发行文件输出到 `desktop/dist/`。安装包自带 Harness 生产运行时和固定版本的 Node.js，不依赖目标机器预装 Node.js；构建不会把 `DSH_HOME` 或用户扩展打进安装包。Windows 和 macOS 产物需要在对应系统与架构上构建。

macOS 正式签名构建：

```sh
DEEPSEEK_SIGN=1 pnpm build:mac
```

公证仍需在发行流程中单独完成。

```text
deepseek/
├── desktop/    Electron 桌面端、纯对话模式、本地 OpenAI 网关
├── harness/    DeepSeek Harness 工作区
├── scripts/    启动、运行时装载、验证与打包脚本
└── README.md
```

桌面端开发细节见 [`desktop/README.md`](desktop/README.md)。
