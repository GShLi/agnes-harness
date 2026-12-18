# 在 macOS 上使用新版 Computer Use

这份说明适用于仓库的本机开发构建。你可以在终端配对一个正在运行的应用，检查窗口和支持的控件，并在 Mac 上逐次确认写入。也可以在 AGH 的交互式对话中使用新版工具。模型只能看到本机选定应用的结构化信息。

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

拖入图标只完成添加。请以重新检测的结果为准。若系统要求退出重开，关闭引导并重新运行 `status`。引导由 macOS 独立启动。状态页列出配套应用自己的权限，配对前还会检查执行进程能否使用辅助功能和输入监控。若应用已获授权但仍提示执行进程不可用，请重启 AGH 并从同一入口重新检查。若设备受管理，请联系管理员。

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

## 使用 Desktop 开发版

完成上面的本机构建后，从仓库根目录运行以下命令。

```sh
node tools/toolchain/run.mjs --filter @agnes/desktop start
```

1. 在 macOS 顶部菜单栏选择 **Computer Use → 启用并设置权限…**。核对随包插件及其摘要，选择“信任并启用”。取消不会安装或启用插件。
2. 按原生窗口引导设置辅助功能和输入监控，关闭引导，再从同一菜单选择“检查状态”。屏幕录制可选。
3. 在 Desktop 中配置支持工具调用的模型，**新建对话**，按下文的文本编辑示例试用。使用期间保持桌面解锁。

更新随包插件时，请再次选择“启用并设置权限…”，核对新摘要后确认信任，然后新建对话。插件 1.2.1 起，模型通过一个 `request` 对象选择动作。例如，列出应用时只需 `{"request":{"action":"list_apps"}}`。不要补齐其他动作的参数或传入空值。旧对话中字段正确的扁平调用仍能执行。

检查状态时，若桌面不可用，请解锁 Mac、退出安全输入并关闭其他配对或权限窗口，再重新检查。结束使用时，可按 Esc 停止控制，然后从 **Computer Use → 停用本机插件…** 停用当前 Desktop 环境里的插件。配套应用和系统权限单独管理。

Desktop 的开发环境使用本工作树下的 `.agnes-scratch/desktop-user-data/harness`，与命令行示例中的配置、模型账号和插件启用状态分开。两者共用当前用户安装的原生应用。此菜单仅用于本机开发构建，调试构建不能用于 Desktop 正式打包。

## 在 AGH 命令行对话中使用

使用同一份本机构建和单独的 `local-dev` 环境。下面的示例使用新目录，便于保留已有环境。若已在此目录安装并信任了插件，只需设置相同的 `AGH_HOME` 并启动 AGH。添加时请核对来源和申请的能力，再决定是否信任。若安装后仍显示未信任，核对无误后再运行 `./packages/cli/bin/agh plugins trust @agnes/computer-use`。

```sh
export AGH_HOME="$HOME/.agh-mac-cua"
./packages/cli/bin/agh plugins add file:./bundled-plugins/computer-use
./packages/cli/bin/agh plugins provenance @agnes/computer-use
./packages/cli/bin/agh --new
```

1. 首次启动按引导配置支持工具调用的模型。演示模型只能按确定的命令运行。不要使用无人值守的 `-p`、跳过插件的临时环境或旧版 daemon。已有显式 Computer Use 配置的环境会阻止新版入口，工作区的禁用设置同样有效。
2. 发送“请使用 computer_use 打开文本编辑，新建一个临时文档并输入「你好」”。模型应先调用 `list_apps`。只在自己刚发起请求时，核对 Mac 上的客户端进程，选择“用‘文本编辑’新建临时空白文档”并允许本次连接。程序会启动新的文本编辑进程，核对新文件路径。需要保留时请另存。
3. 也可以选择已运行的测试应用。所选进程的窗口标题、控件标签和状态会送到当前模型，可能由外部服务处理。请先关闭所有含敏感信息的窗口。模型无法指定进程号或自行选择应用。
4. 写入要先在 AGH 允许一次，再在 Mac 弹窗核对应用、窗口、控件和文字。取消或超时后不要盲目重试。只允许向唯一可用的空白多行文本框填入本轮用户指定的单行文字，建议以“输入「正文」”结束消息。可选中已有文本或切换复选框。当前对话入口不支持截图、任意点击、粘贴、发消息或支付。
5. 按 Esc 或点菜单栏“停止控制”断开。空闲两分钟后也会断开。要切换应用，先停止连接，再发起新请求。使用后可运行 `./packages/cli/bin/agh daemon stop` 关闭这个独立环境的服务。

若没有出现配对窗口，先执行 `./packages/cli/bin/agh doctor computer-use` 检查安装和权限，再运行 `./packages/cli/bin/agh tools --json` 确认包含 `computer_use`。请先关闭终端配对和权限引导。若异常退出后无法重新配对，先核对上一操作的实际结果，再停止该独立环境的 daemon 并重开 AGH。换过构建后，检查 daemon、插件和应用是否都来自同一份构建。

## 更新与移除

关闭引导和所有配对。在覆盖本地 CLI 构建之前，先用与应用匹配的那份 CLI 运行以下命令，并按终端提示输入 uninstall。

```sh
./packages/cli/bin/agh computer-use uninstall
```

卸载只移除已核对且未占用的应用。系统权限记录需在系统设置中自行撤销。用户目录中的安装锁不保存配对或授权内容。更新时重新构建、安装并检查权限。若已换过 CLI 而出现签名或内容不匹配，请先核对并保留已有应用，将其移出目标位置后再安装。不要删除来源不明的同名文件。
