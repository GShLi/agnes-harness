# 在 macOS 上使用新版 Computer Use

这份说明适用于仓库的本机开发构建。你可以在终端配对一个正在运行的应用，检查窗口和支持的控件，并在 Mac 上逐次确认写入。当前入口由本地用户操作。普通对话中的模型和后台 daemon 尚未接入这条配对路径。

## 构建与安装

在已解锁的 Mac 上安装 Xcode、仓库指定的 Node 和 pnpm。用登录用户从仓库根目录运行，不要使用 sudo。使用 mise 的环境可以在构建命令前加上 `mise exec --`。

```sh
node tools/toolchain/run.mjs install --frozen-lockfile
node tools/toolchain/run.mjs --filter @agnes/cli build:mac-cua
./packages/cli/bin/agh computer-use install
./packages/cli/bin/agh computer-use status
```

- 只需构建一次。此构建把本机架构的调试应用、签名和验证材料打入工作树的 CLI。应用使用临时签名，未做 Developer ID 签名和公证，请勿分发。
- 安装目标是登录用户的 `~/Applications/AGH Computer Use.app`。发布文件时需要 Xcode 或命令行工具自带的 Python 3。安装和每次启动均核对签名和文件内容。同一版本可重复安装，已有的其他副本不会被覆盖。
- 请使用这份工作树的 `./packages/cli/bin/agh`。本机专用构建的 `computer-use` 和 `doctor computer-use` 直接使用新版。也可以显式写 `computer-use native status`。它不沿用旧版授权，失败后不会调用旧驱动。全局命令、其他构建及既有 profile 不受影响。
- `install`、`status`、`demo` 和 `doctor computer-use` 支持 `--json`。安装成功后仍需查看 `ready`。状态检查在未就绪时返回非零退出码。

## 首次授权

```sh
./packages/cli/bin/agh computer-use permissions
```

也可以双击已安装的应用。面板会显示各项权限状态。先在引导中选择所需权限，点击请求或打开“系统设置 → 隐私与安全性”。核对当前安装路径，再开启对应开关。若应用未列出，可将面板中的应用图标拖入支持添加的列表，或通过“在 Finder 中显示”定位后用加号添加。

| 权限 | 用途 |
| --- | --- |
| 辅助功能 | 配对必需。读取窗口和控件，执行确认过的操作。 |
| 输入监控 | 配对必需。用户操作时中断过期动作，并支持 Esc 停止。 |
| 屏幕录制 | 仅截图场景需要。本机配对和 demo 不需要这项权限。 |

拖入图标只完成添加。请以重新检测的结果为准。若系统要求退出重开，关闭引导并重新运行 `status`。从终端启动和从 Finder 启动时，系统可能将权限归属到不同进程，请以实际使用入口的检查结果为准。若设备受管理，请联系管理员。

## 自检与配对

先关闭引导，运行自检。它会创建两个临时窗口，在第一个窗口填入文字并切换复选框，检查第二个窗口有草稿，然后退出。自检期间请暂缓键鼠输入。

```sh
./packages/cli/bin/agh computer-use demo
./packages/cli/bin/agh computer-use start
```

在本机交互终端运行 start。请提前准备一个不含敏感信息、支持辅助功能的测试应用和空白文档。核对弹窗中的启动进程和终端配对码，选择该应用并允许本次连接。窗口标题和控件标签来自应用，终端可能保留滚动记录，请勿输入密码或敏感文字。

| 终端指令 | 操作 |
| --- | --- |
| `windows`、`use 1` | 列出窗口，选择编号 1。 |
| `inspect` | 重新读取所选窗口。以本次列出的控件编号为准。 |
| `fill 1 你好` | 填入编号 1 的空白多行文本框。已有文字时拒绝覆盖。 |
| `end 1`、`type 1 世界` | 移至文末，再在已核实的光标处插入。每次操作后请核对新编号。 |
| `select 1` | 选中该文本框内的文字。有选区时禁止直接替换。 |
| `press 2` | 切换编号 2 的复选框。 |
| `help`、`stop` | 显示帮助或结束本次配对。 |

每次写入都要在 Mac 弹窗单独确认，确认窗口约 7 秒后关闭。文本单行最多 512 个 UTF-8 字节。只支持可验证的 AXTextArea 和 AXCheckBox，应用也可能拒绝后台操作。支持 Esc、菜单栏“停止控制”和终端 Ctrl+C。若操作超时、窗口变化或结果不确定，请先手动核对目标，再重新观察或配对。程序不会自动重试写入。

## 更新与移除

关闭引导和所有配对。在覆盖本地 CLI 构建之前，先用与应用匹配的那份 CLI 运行以下命令，并按终端提示输入 uninstall。

```sh
./packages/cli/bin/agh computer-use uninstall
```

卸载只移除已核对且未占用的应用。系统权限记录需在系统设置中自行撤销。用户目录中的安装锁不保存配对或授权内容。更新时重新构建、安装并检查权限。若已换过 CLI 而出现签名或内容不匹配，请先核对并保留已有应用，将其移出目标位置后再安装。不要删除来源不明的同名文件。
