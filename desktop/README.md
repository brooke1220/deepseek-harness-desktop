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

桌面壳层会在 Harness 页面就绪后注入 `src/main/harness-style.ts` 中的本地样式覆盖。该文件目前将侧边栏顶部的「新会话」按钮显示为带编辑图标的通栏矩形；覆盖只属于 Electron，不修改 Harness 源码或 Web 构建产物。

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

## 目录职责

```text
desktop/
├── src/main/       Electron 主进程，管理 Harness 子进程
├── src/preload/    最小化 IPC 桥接
├── src/renderer/   Electron + Vite 外壳页面
└── config/         多服务商配置模板
```
