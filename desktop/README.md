# DeepSeek Desktop

这是一个独立的 Electron + Vite 桌面壳层。它不会修改上级 `harness/` 目录，而是启动现有 Harness Web profile，并在 Electron 窗口中加载本地 Web UI。

## 开发

从上级工作区用一条命令启动：

```sh
cd /Users/pengboting/Downloads/deepseek
pnpm dev
```

统一启动器会按需安装 `harness/` 与 `desktop/` 的依赖、构建 Harness，再启动 Electron；没有变化时会跳过重复安装和构建。也可以运行 `pnpm setup` 只做准备，或运行 `pnpm build:app` 只编译桌面端。

只有在脱离上级工作区单独调试桌面壳层时，才需要进入本目录执行 `pnpm dev`，并自行确保 Harness 已安装和构建。

如果 Harness 不在默认位置，可以显式指定：

```sh
DSH_HARNESS_DIR=/absolute/path/to/harness pnpm dev
```

默认端口会自动选择空闲的本机端口；也可以用 `DSH_PORT=3080` 固定端口。`DSH_WORKSPACE_DIR` 可指定默认工作区目录。

Harness 运行后会直接铺满桌面窗口。最小化或关闭窗口时应用会隐藏到系统托盘，Harness 服务保持运行；可从托盘菜单重新显示主窗口或彻底退出。启动失败时窗口内会显示诊断信息。

侧边栏的「最近」和「新建纯对话」由 `harness-plugins/recent-menu` 提供，数据来自用户的 DeepSeek 网页账号，不再混入 Harness 项目会话。点击纯对话后，插件临时接管主对话区域；打开任意项目会话会立即恢复 Harness 原界面，正在进行的纯对话生成不会因此被取消。若 Harness Renderer 在生成期间重载，插件会从主进程的内存快照恢复当前请求，并按事件序号续接后续增量。新建入口先打开本地空白页，第一次发送时才创建云端会话。

首次使用会打开应用内的 DeepSeek 官方登录页。登录窗口使用独立的 `persist:deepseek-chat` Electron 分区，不启用 Node、preload、弹窗或网页权限；Cookie 和捕获到的必要客户端请求头不会传给 Renderer。菜单中的「退出 DeepSeek」只清除此应用的专用登录分区和内存凭据，不影响系统浏览器。消息历史、标题和删除均以 DeepSeek 服务端为准，本地只保存最后使用的界面模式和会话 ID，不另建聊天数据库。

纯对话首版支持文本、DeepThink、联网搜索、Markdown/代码、流式停止与重试、重命名和云端删除，不支持附件或多模态。它使用 DeepSeek 网页的未公开 `/api/v0` 协议，协议可能随时变化；发送消息前会从 DeepSeek 官方静态域名加载并在进程内缓存官方 WASM，执行服务端下发的 `DeepSeekHashV1` PoW challenge。适配器会严格校验响应，发现不兼容时显示「需要更新应用」，不会猜测字段、回退嵌入网页或绕过验证码、设备校验、WAF、其他风控和限流。发布或使用前应确认符合 DeepSeek 当前服务条款。

启动时 Desktop 只把插件链接到 `$DSH_HOME/profiles/node_modules`，再通过独立 patch 加载；不会安装或写入 `harness/`，因此 Harness checkout 可以直接替换或同步上游。

Harness 当前没有在工作区树内部开放追加插槽。插件先注册到官方的 `sidebar.footer.action`，再用一个隔离的 DOM 定位器和 React Portal 把内容放回原来的工作区树末尾；除这个布局兼容层外，不再由 Electron 执行字符串脚本或使用 `document.createElement` 组装菜单。若单独启动 `desktop/`，`pnpm dev` 和 `pnpm build` 会先自动编译该插件；也可用 `DSH_RECENT_MENU_PLUGIN_DIR` 指向一个已经构建的插件目录。

协议 fixtures 和状态机测试使用合成脱敏内容，不包含 Token、Cookie 或真实提示词与回复：

```sh
cd /Users/pengboting/Downloads/deepseek/desktop
pnpm test
```

## 打包

请从上级工作区运行发行命令：

```sh
pnpm build             # 当前系统和架构
pnpm build:mac         # 在 Mac 上生成当前架构的 DMG + ZIP
pnpm build:win         # 在 Windows 上生成当前架构的 NSIS
```

安装包位于 `desktop/dist/`，并通过 `desktop/staging/` 临时装入 Harness 的生产依赖闭包和目标平台 Node 运行时。staging 使用冻结的 Harness lockfile，自动复制全部 vendor 包，并将所有指向源码或 pnpm store 的软链接重写为 staging 内链接，再加载一次 Web profile；构建完成后还会从解包后的 Electron 安装目录再次验证内置 Node、CLI、Web profile 和链接闭包。Electron 文件使用严格白名单，`DSH_HOME`、`.runtime-*` 和用户扩展不会进入安装包。构建及首次启动都不会执行扩展 add/update；安装版仍使用 `~/.dsh`，因此升级软件不需要重装已有扩展。

本地构建不包含发行签名。Harness 含原生模块，打包脚本会拒绝跨系统和跨架构输出；Windows 与 macOS 产物需要在对应系统和架构上分别执行并验证。准备好 macOS 证书后，可用 `DEEPSEEK_SIGN=1 pnpm build:mac` 显式启用签名与签名完整性校验；公证需由发行环境后续完成。

## 多服务商

上游 Harness 已经提供 provider-neutral 的 `llm-pi-ai` 适配器，桌面端不需要 fork 或修改它。启动后在 Harness 的“设置 -> Models”中添加 OpenAI、Anthropic、OpenRouter 或 OpenAI 兼容网关；API key 会通过 Harness 的 credentials seam 保存，不会写入普通 settings 配置。

手工配置示例见 [`config/providers.example.yml`](config/providers.example.yml)。它支持两类扩展：

- 直接使用 pi-ai 已知的 provider，例如 `openai`、`anthropic`、`openrouter`。
- 使用 `api: openai-completions` 声明自定义 provider，并填写 `baseURL` 和 `models`，接入自建服务或兼容网关。

模型与凭据属于 Harness home。桌面端默认使用 Harness 原生的 `~/.dsh`，也支持通过 `DSH_HOME` 覆盖；启动页的“运行信息”会显示实际路径。配置与 `harness/` checkout 完全分离，后续同步上游时不会覆盖用户配置。

## 本地 OpenAI API

桌面端默认在 `127.0.0.1:8000` 启动一个仅限本机访问的 OpenAI 兼容服务。可从侧边栏「最近」标题旁的设置按钮或托盘菜单打开「本地 API 设置」，启停服务、修改固定端口并复制 Base URL 与安装实例专属的 Bearer Key。端口被占用时不会自动切换，避免已经保存的客户端配置失效。

在 Harness 的“设置 -> Models”中手工添加自定义提供方：API 地址填写 `http://127.0.0.1:8000/v1`，API 协议优先选择 `openai-responses`（也支持 `openai-completions`），粘贴设置页中的 API Key，并选择动态模型目录里的 `deepseek-chat`。桌面端不会读取或写入 Harness 的设置、凭据或默认模型。

网关复用应用内 `persist:deepseek-chat` 登录，不保存 DeepSeek 密码，也不会把 Cookie 或网页 Token 暴露给 Harness。每次请求使用独立的临时 DeepSeek 云端会话并在结束后删除；Responses 的 `store: true` 记录和异常退出后的待清理会话保存在本地 SQLite 中。工具调用通过结构化提示模拟，可靠性低于原生 Tool Calling；DeepSeek 网页私有协议、账号并发限制和服务条款仍然适用。

排队和上游执行共用 10 分钟总时限，超时返回 504；`stop` 或输出 token 上限会立即停止上游生成，并且不会接受边界之后的工具调用。远程附件只允许公共 HTTPS 地址，下载连接固定到校验过的解析地址以阻止 DNS 重绑定。JSON Schema 仅接受网关能够实际校验的关键字，包含 `$ref`、`format` 等未支持关键字的请求会返回 400，而不会静默忽略约束。

## 目录职责

```text
desktop/
├── harness-plugins/ Harness 外置 Client Plugin，不写入上游目录
├── src/main/       Electron 主进程，管理 Harness 与 DeepSeek 私有协议
├── src/preload/    固定方法的最小化 IPC 桥接
├── src/renderer/   Electron + Vite 外壳页面
├── src/shared/     主进程、preload 和插件共享的纯对话协议类型
├── tests/          脱敏协议 fixtures、IPC 与状态机测试
└── config/         多服务商配置模板
```
