# DeepSeek Desktop Workspace

统一入口位于当前目录，`harness/` 和 `desktop/` 仍然保持独立，启动器不会修改 Harness 源码。

需要 Node `^22.19.0` 或 `>=24.0.0`。项目包含 `.nvmrc`，使用 nvm 时只需首次执行一次 `nvm install`；之后统一启动器会自动使用已安装的版本。

## 一条命令启动

```sh
cd /Users/pengboting/Downloads/deepseek
pnpm dev
```

首次运行会自动完成：

1. 安装 `harness` 依赖
2. 安装 `desktop` 依赖
3. 构建 Harness（仅在构建产物不存在时）
4. 启动 Electron 桌面端

Harness、桌面端和扩展安装共享同一个 `DSH_HOME`，默认是 `~/.dsh`。需要隔离环境时可在命令前设置自定义 `DSH_HOME`。

其他命令：

```sh
pnpm setup                         # 只安装并准备，不启动
pnpm build                         # 生成当前系统/架构的安装包
pnpm build:app                     # 只编译 Electron，不生成安装包
pnpm build:mac                     # 在 Mac 上生成当前架构的 DMG 和 ZIP
pnpm build:win                     # 在 Windows 上生成当前架构的 NSIS 安装包
pnpm extension:add -- <package>    # 显式安装 Harness Web profile 扩展
```

发行文件输出到 `desktop/dist/`。安装包自带 Harness 生产运行时和固定版本的 Node，不依赖目标机器预装 Node。打包会清理同平台/架构的旧产物、将依赖中指回源码的软链接重写为安装包内相对链接，并用安装包内的 Node 启动 Harness CLI 与 Web profile 做验证；验证不读写你的 `~/.dsh`。`build`、`build:mac` 和 `build:win` 不会执行扩展安装或更新，也不会把 `DSH_HOME` 打进安装包；应用升级后继续使用原来的 `~/.dsh`，已安装扩展无需重装。

本地包默认不签名。Harness 含原生依赖，为避免生成能安装却不能运行的包，脚本会拒绝跨系统或跨架构打包：Windows 包必须在 Windows 上构建，macOS 包必须在对应架构的 Mac 上构建。正式发布时，准备好 Developer ID 证书或 `CSC_*` 环境变量后使用 `DEEPSEEK_SIGN=1 pnpm build:mac`；构建会额外执行 macOS 签名完整性校验，公证仍需在发行流程中完成。

例如：

```sh
pnpm extension:add -- github:deepseek-harness/turtle-ui
pnpm dev
```
