# 在 macOS 上使用新版 Computer Use

这份说明适用于仓库的本机开发构建。你可以在终端配对一个正在运行的应用，检查窗口和支持的控件，并在 Mac 上逐次确认写入。也可以在 AGH 的交互式对话中使用新版工具。终端配对只提供本机选定应用的结构化信息。Desktop 可在另行授权后向视觉模型分享单窗图像。

## 构建与安装

在已解锁的 Mac 上安装 Xcode、仓库指定的 Node 和 pnpm。用登录用户从仓库根目录运行，不要使用 sudo。使用 mise 的环境可以在构建命令前加上 `mise exec --`。

```sh
node tools/toolchain/run.mjs install --frozen-lockfile
node tools/toolchain/run.mjs --filter @agnes/cli build:mac-cua
./packages/cli/bin/agh computer-use install
./packages/cli/bin/agh computer-use status
```

- 只需构建一次。此构建把本机架构的调试应用、签名和验证材料打入工作树的 CLI。默认调试构建使用临时签名。需要跨版本保留授权时，按[签名说明](scripts/RELEASE.md)固定开发证书，每次更新递增构建序号。调试应用未做 Developer ID 签名和公证，请勿分发。
- 安装目标是登录用户的 `~/Applications/AGH Computer Use.app`。发布文件时需要 Xcode 或命令行工具自带的 Python 3。安装和每次启动均核对签名和文件内容。同一版本可重复安装，只有通过来源、登记和版本校验的同签名升级才可替换已有副本。
- 请使用这份工作树的 `./packages/cli/bin/agh`。本机专用构建的 `computer-use` 和 `doctor computer-use` 直接使用新版。也可以显式写 `computer-use native status`。它不沿用旧版授权，失败后不会调用旧驱动。全局命令、其他构建及既有 profile 不受影响。
- `install`、`status`、`demo` 和 `doctor computer-use` 支持 `--json`。安装成功后仍需查看 `ready`。状态检查在未就绪时返回非零退出码。

## 首次授权

```sh
./packages/cli/bin/agh computer-use permissions
```

默认打开第一项尚未授予的权限设置。也可以双击已安装的应用，或运行 `./packages/cli/bin/agh computer-use permissions screenRecording` 单独配置屏幕录制。若系统列表已有当前应用，直接打开开关。否则将浮卡中的应用行拖入列表。点问号可查看手动添加、Finder 定位和系统提示等备用方式。关闭系统设置窗口可取消，不会撤销已有权限。

| 权限 | 用途 |
| --- | --- |
| 辅助功能 | 必需。读取窗口和控件，执行确认过的操作。 |
| 屏幕录制 | 必需。允许获取窗口画面，不启用音频采集。 |

后台 AX 路径无需“输入监控”权限。前台定向按键、粘贴和指针事件还要求系统允许投递和监听事件，任一预检失败即关闭相应能力。Helper 比较系统活动计数，并在派发前检查真实指针命中和按压状态。Desktop 按步骤审批期间，Helper 只监听鼠标左键按下，用经认证的 Desktop 进程和事件时间核对一次点击。不读取按键内容，不保存鼠标轨迹。拖入应用只完成添加，请以检测结果为准。若系统要求退出重开，关闭引导并重新运行 `status`。引导由 macOS 独立启动。状态页列出配套应用自己的权限，配对前还会检查执行进程能否使用辅助功能和屏幕录制。若两项已允许但执行组件不可用，请确认 Mac 已解锁、Desktop、CLI 和组件来自同一构建，再点“重新检查”。不要给 Electron 或终端额外授权。若设备受管理，请联系管理员。

权限复核、能力查询和执行会话均通过 Launch Services 单独启动同一签名应用。Host 的直接子进程只负责启动和交接原有通道。双方验证系统提供的对端身份、可执行路径和签名，启动方还核对系统返回的进程。启动、验证或通道交接失败时拒绝执行。本机 Unix Socket 在当前用户私有目录中创建，使用系统对端 UID 和审计令牌。每次连接使用新的标识，通过 `hello` 和 `ready` 校验协议 1、命令和可执行文件 SHA-256。摘要只用于核对版本。该连接无需配对码、配对密钥或应用间证书。权限查询不读取窗口或授予操作权限。工作请求在同一实例重新核验权限后才接收原有的 AGH 私有工作和控制通道。此变更不改变工具参数、工作会话协议或授权范围。新启动入口需要配套版本，旧组件无法接入时应成套升级或回退，重新配对。

插件页显示最近一次短连接的检查结果。已连接时，前台详情页每 15 秒复核一次。结果 30 秒后过期，超时或过期时不沿用旧的权限标记和执行状态。切回 Desktop、重新检查或重新连接会建立新连接，操作不会自动重放。CLI 的 `status --json` 分别返回 `connection`、`permissions` 和 `ready`。只有 `verified` 表示本次握手成功，`timeout`、`version` 和 `unavailable` 分别表示超时、版本不一致和无法建立或验证连接。握手失败时两项权限均为 `null`（未确认），`ready` 为 `false`。此时先重新连接，无需重复授权。

应用启动后，若读取窗口列表时辅助功能接口返回暂时无法完成，`get_app` 在同一进程上最多补读两次。每次复核进程身份、会话和权限。缺失数据不会当成空窗口列表，也不会重新发送启动指令。

### 系统设置中已开启，但仍显示“申请权限”

先按 macOS 提示退出并重新打开应用，在电脑控制详情页展开“系统设置中已开启？”并点击“重新检测权限”。如果引导仍在运行，页面会自动检测。

调试构建更新后，旧授权可能仍绑定之前的临时签名。若重新检测仍未生效，在“系统设置 → 隐私与安全性”中打开未生效的权限列表，选中旧的 AGH Computer Use 并点减号移除。点加号，按 ⇧⌘G 输入 `~/Applications/AGH Computer Use.app`，添加当前版本并开启开关。只处理未生效的项目。Desktop 和 CLI 共用该授权，可运行 `./packages/cli/bin/agh computer-use status` 复核。

## 本机应用管理（仅开发版）

从本机终端执行，每条命令都需要核对配对码并在 Mac 上确认一次，包括披露应用列表或查询结果。先按上文完成安装和权限检查。仅选择获准操作的测试应用。名称可含空格，使用引号包裹。

```sh
./packages/cli/bin/agh computer-use app list --json
./packages/cli/bin/agh computer-use app find "Example Editor"
./packages/cli/bin/agh computer-use app open org.example.Editor
./packages/cli/bin/agh computer-use app activate org.example.Editor
./packages/cli/bin/agh computer-use app hide org.example.Editor
./packages/cli/bin/agh computer-use app restore org.example.Editor
./packages/cli/bin/agh computer-use app quit org.example.Editor
```

- 将示例名称或 Bundle ID 替换为目标。按本地化名称、原名称或 Bundle ID 忽略大小写精确匹配。列表只含当前用户的普通应用。未运行的应用沿用已签名目录范围（系统、公共和用户应用目录及其 Utilities 子目录）。查不到或不在可信目录内返回 `APP_NOT_FOUND`。多项匹配返回 `AMBIGUOUS`。弱身份仅供查询。
- `open` 返回运行实例或在后台启动。比较 `started` 和 `app.instance` 核对复用。需要另开时使用 `app new <Bundle ID>`，必须单独确认。单例应用未创建独立进程返回 `UNSUPPORTED`。操作后若有多个同名实例，先在本机手动消除歧义。
- `activate` 核对实际前台进程，`restore` 只取消隐藏，不恢复最小化窗口。`quit` 只请求正常退出。若仍在等待保存或无法确认退出，返回 `UNKNOWN_OUTCOME`。请手动检查，不要自动重试。可用菜单栏“停止控制”、Ctrl+C 或 `agh computer-use stop-all` 停止，已送达的操作可能生效。
- 成功时 stdout 输出 JSON，`--json` 使用单行且允许重定向 stdout。配对码和错误走 stderr。stdin 和 stderr 须为交互终端，无终端时立即返回 `TTY_REQUIRED`。退出码为成功 0、拒绝或未确认 1、用法错误 2、取消 130。该入口不授予模型新权限。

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

每次写入都要在 Mac 弹窗单独确认，确认窗口约 7 秒后关闭。文本单行最多 512 个 UTF-8 字节。只支持可验证的 AXTextArea 和 AXCheckBox，应用也可能拒绝后台操作。支持菜单栏“停止控制”和终端 Ctrl+C。若操作超时、窗口变化或结果不确定，请先手动核对目标，再重新观察或配对。程序不会自动重试写入。

## 停止全部电脑操作

菜单栏的“停止控制”、终端配对中的 `stop` 和 Ctrl+C 只结束当前连接。要停止**当前登录桌面**上所有采用此版本协议的 Host、CLI 和 Desktop 操作，在另一个本机终端运行以下命令。无需打开页面、等待普通操作结束或向模型发送消息。

```sh
./packages/cli/bin/agh computer-use stop-all --json
```

使用已登记、与配套应用匹配的本机构建。若 Host 或 CLI 不可用，也可以直接运行已核实的配套应用中的 `"AGH Computer Use.app/Contents/MacOS/AGH Computer Use" --stop-all`。此原生入口仅输出 JSON，请检查回执字段。不要从不可信路径运行同名程序。

- `stopped: true` 表示桌面控制代次已提高。旧配对、旧租约和队列不能继续派发。已经交给系统的操作可能仍生效，`inFlight` 与 `outcome` 保守返回 `unknown`，请核对现场，不要重放。
- 只有取到执行锁且没有未确认按下记录时才返回 `cleanup: "clear"`。锁仍被占用或无法确认释放时返回 `cleanup: "unknown"` 和 `isolated: true`，CLI 退出码为 1。检查按键和原进程。持锁期间无法重新配对，按下标记残留时同一登录桌面继续拒绝写入。不要删除锁文件或通过重启 Host 强行恢复。
- 未收到有效回执或遇到 `STOP_UNCONFIRMED` 时，不要假定已经停止或抬键。普通断开也不证明释放。
- 急停不会授予权限。为防其他 Host 的旧许可自动恢复，本次登录余下时间内每次 Desktop 配对均需明确授权。重新配对后先观察目标。
- 请配套更新 Host、CLI 与 Helper。新版本在登录用户临时目录按登录会话维护一个控制文件，每次急停追加一个字节。配对前固定文件身份和长度，在派发前再次比较。旧版 Helper 不识别此信号，升级或回退前请先停止所有旧连接并核对释放。不同登录会话之间不互相停止。

## 编辑占用与接管

同一登录桌面的 Helper 共用一把文件锁，切换 Host、构建或 `AGH_HOME` 不会绕过。授权前短暂取锁读取接管标记，用户选择期间不持锁。授权选择返回后，在可能启动目标前再次取锁并校验标记。配对连接只接受一个会话和 lane 的一个活动租约。待审期间仍保留连接，其他会话不能获取窗口、草稿或截图。同一连接上的冲突返回 `RESOURCE_BUSY`，另一进程争锁失败会在配对就绪前退出。等待当前操作结束后再重新连接和观察。

Desktop 发起 `handoff` 后，Host 先保存等待记录，关闭原执行租约，等待 Helper 退出。此时其他连接可以取得登录锁。在当前本机会话的运行中工具卡上选择暂停、继续检查、重新检查、延长或取消。等待时卡片不持有执行权限。默认等待 30 分钟，每次延长 30 分钟。原调用结束、会话失效或取消时，旧提示失效。请勿将密码、验证码或二维码发到对话中。

重查沿用原 Desktop 已认证连接。在确认返回、建立新租约和每次读取返回时，Host 核对原会话是否仍可见、插件是否启用、权限是否有效，以及急停实例和代次是否保持不变。切换会话后再切回也不能恢复旧交还。迟到的回复只触发清理。原协议 3 的普通调用保持兼容，无法响应交还核验的旧 Desktop 不能继续重查。

继续检查需要回到原 Desktop 会话确认，再明确选择运行中的应用。Host 使用新连接和新租约，仅列出应用、取得运行实例并列窗，不启动应用、不读控件值、不截图、不提交操作。旧连接已发布的应用、实例、窗口和快照引用不能复用。原会话或新授权失效时停止重查。

- `paused / reselect` 表示目标未确定。两次列窗都须有 Helper 对当前快照的完整枚举证据。窗口被过滤、旧 Helper 缺证、多窗、目标变化或旧引用重现时需重新选择。聚焦和标题不能消除歧义。
- `paused / manual` 表示在本次新授权内，两份不同的完整快照均指向当前空间同一可见单窗，且关闭代次与租约一致、清理完成、无在途动作。`target: rebound` 只记录此次窗口核对结果。租约已释放，页面、登录、账号、会话和联系人类型仍为 `unknown`，`canSend` 为 `false`。请自行核对实际效果并人工完成。
- 其他无法核实的情况返回 `unverified` 或停止。清理不确定时不会报告重绑成功。旧消息不能再次发起电脑操作，重启后仍然如此。若实际结果不明，请勿重复发送。

完整性证据 `privateWindowSnapshot` 仅随已认证的列窗响应交给 Host，不进入模型数据。更新时请配套替换 Host 与 Helper，旧 Host 会拒绝未知私有字段。

打包的本机 Desktop 通过 `macNativeAction` 第四参数 `session` 使用原配对连接。只有当前会话正在运行的工具节点挂载交还卡。隔离预加载脚本持有按钮，页面只接收显示信息。每个版本只能答复一次，切换会话、进入历史、撤权、超时和调用结束均使旧控件失效。卡片不能代答后续应用确认。普通网页和历史查看器没有这个控制入口。未指定查看器的独立本机调用仍使用原生提示窗。

模型操作从观察到准备、所有操作从准备到派发均检查活动变化。无法证明指针与目标隔离时按整窗保护。悬停时暂停，移开后至少静置半秒再复核。切换前台还要求全局空闲一秒。用户编辑或出现无法解释的输入后，本连接持续停写。重新观察、重列窗口、等待、换租约都不能解除接管。已进入派发的操作可能需要检查结果，请勿自动补发。

要继续，请从菜单栏停止原连接，重新发起应用访问并明确允许。新连接需要重新列窗和读取目标。为防止异常退出或自动重连绕过接管，模型首次列窗或观察时会在当前登录锁内写入随机标记。在未接管、无在途写入且活动计数不变的正常关闭时清除标记。文件不保存应用、草稿、输入或许可。无法确认退出状态也会要求重新授权，其他应用的操作可能触发保守停写。

Desktop 收到带 `resume: true` 的原生挑战时，必须重新显示应用授权卡。已记住的许可仍保留，不能自动答复本次请求。签名内容在原选择或启动内容前加 `agh-resume-v1|`，旧版 Desktop 的普通签名无法解除接管。请配套升级 Helper 与 Desktop。撤销后旧代次无法重新取得租约，在途关闭且清理未知时停用原连接。

现阶段整条连接独占，其他应用也可能等待。没有跨 Host 公平队列、并行读或独立的逐窗续租。进程退出后由系统释放文件锁，未知历史结果不永久占窗。

Desktop 仅在已聚焦、无遮挡的唯一前台标准窗口内支持受限拖动。起点和终点必须属于同一份观察，并通过窗口和控件命中核验。具体条件见[在已聚焦的窗口内点击和操作指针](#在已聚焦的窗口内点击和操作指针)。按键和鼠标按下后必须在同一动作内释放，不能跨动作保持。无法确认释放时，登录会话会保留隔离标记。

## 无模型回归测试

从仓库根目录运行。先按[签名说明](scripts/RELEASE.md)配置调试签名，确认辅助功能与屏幕录制有效。首次运行或修改 Swift 后构建并打包。复用已打包的调试应用时跳过前两条命令。

```sh
mise exec -- node tools/toolchain/run.mjs --filter @agnes/cua-macos build:native --configuration debug
mise exec -- node tools/toolchain/run.mjs --filter @agnes/cua-macos stage --configuration debug
mise exec -- node tools/toolchain/run.mjs --filter @agnes/cua-macos test:document
mise exec -- node tools/toolchain/run.mjs --filter @agnes/cua-macos test:actions
```

两个测试入口先验证包，使用临时目录和独立的 AppKit 样例，不替换已安装的应用，不启动模型，也不写入真实备忘录。测试期间保持桌面解锁、停留在当前空间，暂缓键鼠输入。不要并发运行两套窗口测试。

- `test:document` 通过本机运行时和签名 Helper 只按一次新建按钮。核对新增窗口、重新观察、确认唯一的新空白编辑器，再写入随机标记。Helper 逐字读回后才返回成功。测试还会检查另一窗口仍有原草稿。
- `test:actions` 包含上述专项。通用矩阵通过内存中的模拟 Helper 覆盖全部 24 个动作的文本和视觉请求、审核、传输、撤权和重复许可拒绝。macOS 模型接口公开 24 个动作，执行条件由配对、审批和当前能力决定。下表区分真机样例和其他验证路径。

| 动作 | 验证范围 |
| --- | --- |
| `capabilities`、`list_apps`、`find_apps`、`get_app`、`list_windows` | 签名 Helper 的能力查询、查找、绑定已运行的样例和枚举窗口 |
| `capture`、`wait`、`list_actions`、`get_action_schema` | AX、截图、控件标注、树变化、超时、取消、动作与参数查询 |
| `invoke`、`perform_action`、`click`、`set_value`、`select_text`、`type`、`key`、`scroll` | 在真实 AppKit 控件上执行，核对原生回执。样例的新建快捷键通过菜单解析，滚动通过 AX 滚动条验证 |
| `show_window`、`focus_app` | 样例通道应拒绝。Swift 单测另测恢复、激活、提升和歧义分支。实际切换窗口需 Desktop 授权通道 |
| `handoff` | Host 接管并进入等待用户状态，不向 Helper 发送写指令 |
| `paste` | 仅 Desktop 在本次连接显式授权后支持，调试样例拒绝。隔离剪贴板与编辑区验证见下文 |
| `mouse_move`、`drag` | Desktop 仅对满足前台、单窗和命中条件的目标开放。内置样例不提供此路线 |
| `launch_app` | 仅限签名可核实的唯一安装和独立单次审批，样例拒绝执行 |

Desktop 窗口验收从 `list_windows` 返回的 `target` 开始。计划的 `effects` 限定获准动作，实际变化以 Helper 核验后的 `receipt.window` 为准。该字段的 `target` 标识原窗口，无窗重开时标识原实例。恢复后的接收窗由 `receiverFocused` 单列。

- 窗口已在当前空间显示或目标已聚焦时，对应动作重验后返回 `already_satisfied`、`not_sent` 和 `not_attempted`。原引用保留，`actualEffects` 为空。
- `show_window` 仅在目标应用处于后台时尝试 L3 恢复。恢复后重查原 AX 窗口、前台应用和当前空间，前台应用变化时停止。不能保证后台恢复时交还用户。
- `focus_app` 使用 L2。前台应用可提升明确选定的窗口，后台应用仅在唯一窗口与焦点证据匹配时可激活。应用激活不代表输入框已聚焦。
- `focusChanged` 比较操作前后的前台应用，同一目标应用内提升窗口时比较 AX 焦点窗口。不会读取其他应用的 AX 内容。`onCurrentSpace` 表示已核实目标位于当前空间。证据不足时相应字段为 `unknown`。
- 恢复或激活一经尝试，重新调用 `list_windows` 并获取新观察。未确认时只读核验，不重发。测试人工最小化时先用当前窗口请求 `handoff(user_action)`，继续核查后以新请求重新列窗。

部分 AppKit 窗口在最小化期间会显示为 `AXDialog`。仅当同一连接已验证该标准窗口，进程、窗口对象、标题、边界均未变，且明确为非模态、无附属表单时，才允许按最小化窗口处理。首次发现即为对话框时，请手动恢复后再列出窗口。恢复动画期间仅重读状态，不重复发送恢复指令。

无需模型即可单独验证原生窗口恢复。请在空闲的 macOS 图形会话运行，测试进程需要辅助功能和屏幕录制权限。测试编译并启动一个临时 AppKit 子进程，核对已满足时零派发、自动最小化、一次恢复和旧引用失效，再验证同名双窗和附属表单的拒绝路径。此项不经过 Desktop 的授权卡或签名 IPC，默认跳过。

```sh
AGH_CUA_WINDOW_LAB=1 mise exec -- node tools/toolchain/run.mjs exec swift test --package-path packages/computer-use/cua-macos/native --filter WindowDiscoveryTests.testAppKitWindowRestoresOnceAfterMinimization
```

双窗编辑专项在临时 AppKit 进程中创建两个窗口，每个窗口有同名的标题和正文控件。测试覆盖错窗、焦点变更、填入空框、重新观察后定位光标并插入、用户改字和另一窗草稿保护。它直接调用原生观察、准备和执行路径，不经过模型、Desktop 授权卡或签名 IPC。请仅在测试进程已有辅助功能与屏幕录制权限的空闲图形会话中运行。权限不足时跳过。

```sh
AGH_CUA_EDIT_LAB=1 mise exec -- node tools/toolchain/run.mjs exec swift test --package-path packages/computer-use/cua-macos/native --filter EditLabTests
```

仅检查通用协议时无需 GUI 或调试包。

```sh
mise exec -- node tools/toolchain/run.mjs exec vitest run packages/computer-use/cua/test/action-matrix.test.ts --maxWorkers=1
```

### 手动确认的真实备忘录专项

**此命令会新建一条真实笔记，可能同步至 iCloud。** 仅在本人同意后单次执行。先在备忘录保留一个主窗口，选中一条有文字且无敏感内容的笔记。关闭其他含敏感信息的窗口。不要把环境变量持久化。

```sh
AGH_CUA_NOTES_WRITE=create-one mise exec -- node tools/toolchain/run.mjs exec vitest run packages/distribution/test/mac-install.e2e.test.ts -t 'creates one attended Notes document' --maxWorkers=1
```

核对本机选择器中的启动进程，选择 `com.apple.Notes`。依次核对并确认新建和写入两次“允许一次”，每次约 7 秒内完成。此调试会话独立于 Desktop 对话授权。笔记内容为“AGH 电脑控制验收 ”加随机后缀，测试结束后保留。若出现 `CHECK_EFFECT` 或无法确定结果，先人工检查笔记，不要直接重跑。CI 禁用此项。

## 使用 Desktop 开发版

完成上面的本机构建后，从仓库根目录运行以下命令。

```sh
node tools/toolchain/run.mjs --filter @agnes/desktop start
```

1. 打开 **插件 → 已安装 → 电脑控制**。首次启动会预装随包插件，默认关闭。打开开关或选择“更新并启用”，核对插件名称和摘要后选择“信任并启用”。取消会保留原状态。
2. 在“系统权限”中为 AGH Computer Use.app 分别申请辅助功能和屏幕录制。两项均为必需。点击对应的“申请权限”后，系统设置和单项浮卡会一起打开。检测到本项授权后浮卡自动关闭，插件页同步更新。已允许的项目只能通过齿轮管理。两项均生效后才能开始控制。
3. 配置支持工具调用的模型，新建本机对话，保持桌面解锁。先打开目标应用并关闭含敏感信息的窗口。例如，发送“请用 computer_use 查找正在运行的文本编辑并列出窗口”。窗口标题和控件内容会交给当前模型。
4. 在对话卡片中核对目标应用。选择“允许”仅在本次对话中有效。“始终允许”只对可核验签名身份的应用开放，可在“已保存的应用权限”中选择“再次询问”。选择“取消”会拒绝请求。Desktop 会在后台验证本机连接。无需核对 Desktop 标识或为原生组件的配对记录授权访问钥匙串。

`find_apps` 只查找应用，不会打开应用或读取窗口内容。查询须包含非空白字符，最多 128 个 UTF-16 代码单元。禁止路径分隔符、冒号、控制字符、格式字符（含零宽连接符 U+200D）和行段分隔符。应用名含这类字符时，可用不含它们的部分名称查找。

对于唯一匹配、签名可核验的未运行应用，先用 `{"request":{"action":"get_app","app":"<返回的引用>","ensureRunning":false,"interaction":"background"}}` 选择。收到 `NOT_RUNNING` 且需要打开时，使用同一引用将 `ensureRunning` 改为 `true`。即使已选择“始终允许”，也需单独点击“仅打开一次”。Helper 会再次核验安装与签名。已运行时只返回实例和 `started: false`。仅在启动已确认且实例读回成功后才返回 `started: true`。超时或断连后只重新查找并核对状态，不重发启动。

明确需要新实例时使用 `{"request":{"action":"launch_app","app":"<返回的引用>","interaction":"background","newInstance":true}}`。这会消耗独立的一次打开授权。系统返回旧进程时报告不支持。即使确认新进程已启动，也必须另行列窗确认落点和接收窗。若完整窗口列表为空，可尝试 `show_window(instance)` 向同一 PID 发送一次重开请求。隐藏单窗用 `show_window(target)`。隐藏多窗、无法唯一绑定的窗口、未经系统授权的重开均不执行。详见 [原生窗口恢复](native/WindowRecovery.md)。

Desktop、Host 与 Helper 的私有应用授权协议为 v3，须成套升级或回退。已保存的应用权限格式不变。

调试版仅接受由同一工作树启动的 Desktop。正式版通过系统提供的对端身份核对签名、应用标识和开发团队。应用授权仍由 Desktop 保护并保存在本地。旧版 Helper 存入钥匙串的配对记录不会再读取或自动删除。终端的独立 `start` 诊断流程不受影响。

默认按应用授权，涵盖获准应用中的全部受支持操作。按步骤授权时，普通编辑沿用应用许可，外发、删除、覆盖等操作需逐次确认。切换模式会断开连接并清除已保存的应用权限。升级插件后需要重新确认信任并新建对话。

插件 1.2.1 起，模型通过一个 `request` 对象选择动作。例如，列出应用时只需 `{"request":{"action":"list_apps"}}`。不要补齐其他动作的参数或传入空值。旧对话中字段正确的扁平调用仍能执行。

检查状态时，若桌面不可用，请解锁 Mac、退出安全输入并关闭其他配对或权限窗口，再重新检查。结束使用时，可点击菜单栏的“停止控制”，然后在“电脑控制”详情页关闭开关。配套应用和系统权限单独管理。

如果升级后提示插件运行时启动失败，请重启 Desktop 及其专用后台服务，再新建对话，发送“请用 computer_use 列出应用，等我选择”。在本机选择应用前，工具还没有访问目标应用，无需因此重置系统权限。如果本机连接中断，先核实目标应用是否已打开、操作是否已经发生，再决定是否继续。Desktop 和组件协议不一致时请成套更新。

测试前请关闭含敏感信息的窗口。在新对话发送“请用电脑控制在备忘录中新建一条笔记，写入「月光轻轻翻过窗台」”。Desktop 通过应用授权后，已核实的新建命令不会再弹出原生操作确认框。新建的内容可能由目标应用自动保存和同步。新建需要可验证的控件或菜单命令，并需确认新文档身份及空白编辑器。写入只能使用本次指令的明确文本或同轮可见的多行草稿。

- 切换桌面空间、锁屏或睡眠会中断控制。在同一空间重新发起应用查找。只读连接的 Helper 已确认退出时可以重新连接。如果此前已尝试写入且断开结果不明，先人工核对效果。
- 找不到窗口时，手动打开目标窗口，再让助手重新列出窗口。不要重复启动应用。
- 界面信息不完整时，可缩小观察范围或重新读取。截图无法证明编辑器可写。若无法确认新文档，请先在应用中检查有无新增内容。
- 操作已投递但未能验证时，先核对结果，不要重复下达新建或写入指令。若窗口或权限发生变化，请重新选择目标并确认授权。

Desktop 的开发环境使用本工作树下的 `.agnes-scratch/desktop-user-data/harness`，与命令行示例中的配置、模型账号和插件启用状态分开。两者共用当前用户安装的原生应用。此设置页仅用于本机开发构建，调试构建不能用于 Desktop 正式打包。

### 用辅助功能定位与操作控件

请配套更新工具、Host 和 Helper。请求仍使用同一普通工具调用，旧的整段选择和正文引用格式继续有效。新增字段参与契约摘要。回退时三个组件一起回退，无需迁移应用授权。

- 用 `capture(mode=ax)` 查看已授权实例和窗口。默认深度 8，最多 12，最多 200 个节点。按 `parent`、`depth` 和 `focused` 核实焦点路径。整组读取失败时，分段查找焦点并复核子节点数量和命中区间，仍须验证所属窗口。每层最多额外探测 64 次，每段最多 64 个节点，受总调用和时间预算限制。检查 `limits` 和 `hasUnreadableElements`。可用预算不足以容纳焦点路径时只保留可核实的前段。
- 仅需查看菜单时可加 `includeMenu: true`。限应用当前焦点窗口，返回 `application.menu` 中最多 40 个顶层标题，占用同一次采集剩余的节点预算。检查菜单自身的 `truncated`。不展开子菜单，不读取最近文件，不为菜单标题签发动作引用。
- 先查目标窗口的 `capabilities`，按观察、元素和执行机制匹配。完整观察中，用 `list_actions` 发现已核对的命令，按 `actionRef` 获取 `get_action_schema`，再以同一引用和 `schemaRevision` 执行无参数的 `perform_action`。支持可验证的复选框、未选单选按钮、披露三角形、可展开的组和行。`invoke` 仅用于有核验依据的默认动作。普通按钮、链接、菜单项不能借此触发外发。原有新建文档路径仍单独复核。
- 在 Desktop 按步骤授权时，目录动作和复选框的布尔写入均需单次审批。用 `invoke`、`click`、`perform_action` 或 `set_value` 切换同一复选框，审批要求一致。按应用授权时沿用已授予的应用许可。Helper 在复核目标和目录后不再重复弹窗。
- 非文本控件查看 `list_actions` 的 `setter`。只对声明 `scalarOnly` 的控件用 `set_value`。能力行按 `booleanOnly`、`numberOnly` 或 `optionOnly` 分组。旧版混合标量行按可能包含复选框提示审批。复选框用布尔 `value`，滑块和步进器用范围内数值，弹出按钮限系统返回的有序字符串选项，传 `optionRef`。不接受属性名、自由字符串或重复设置当前值。观察中的 `checked`、`expanded` 和设置后的实际读回可供核对。
- 后台 `scroll` 用相对点命中同窗内已观察的滚动区，单轴、每次 1–10 行。派发前核对滚动条和进度，写后核对实际位置。只支持可写的归一化 AX 滚动条，无行增量时按 0.01 进度一步，不投递滚轮事件。
- 用 `wait` 的 `after` 引用同窗仍有效的树，等待 1–5000 毫秒。普通控件写入后只保留只读比较基线。命中时重取观察。`delta.updated` 指向旧观察中发生变化的元素，不能继续操作。任一侧截断或不可读时，`delta.partial` 为真，只比较共同可见节点，增删计数为零不代表没有变化。等待不能证明提交结果。

### 在已聚焦的窗口内点击和操作指针

普通 `computer_use` 请求沿用原有封装。先查带目标的能力。后台左单击使用 AXPress，后台单轴滚动使用 AXValue。前台操作显式指定 `interaction: "focus"`，核对 `way: "focus"`、执行机制、当前观察和具体变体。Helper 不激活窗口，不调用系统全局输入，不在失败后换路径。

同一应用恰有两个互不重叠的标准文稿窗时，目标窗须已聚焦且无遮挡。仅当 `click` 的 `focus` 能力明确列出 `AXPress` 和当前复选框时，才可用该元素执行一次左单击，省略 `holdMs` 和修饰键。Helper 核对两窗身份、焦点、命中和祖先路径，并读回复选框状态。此路径不投递鼠标事件，不返回 CG 指针回执。双窗下不支持前台坐标点击、拖动、悬停或滚轮。

以下指针事件均要求 `mechanism: "CGEventToPid"`。

- 限已授权 Desktop、唯一前台标准窗、单块未旋转非镜像显示器。视窗必须完整可见。常规目标为可复查的复选框、单选按钮、滑块及普通编辑控件。父链、系统命中、焦点、位置和进程身份必须一致。多窗、遮挡、不可识别的按钮、菜单、敏感或不完整目标会被拒绝。
- `mouse_move` 与 `click` 接受元素或点。相对点附 `observation` 和 `space: "relative"`，从左上角以 0–999 千分位向下取整。像素点附最近一次发布的 `frame` 和 `space: "pixel"`，必须位于未遮盖且能核对控件的区域。混合像素与元素只用同一份 SOM 的帧和观察。
- `click` 支持左单击、左双击、右或中单击。仅单击接受 `holdMs` 1–1500。`drag` 按 `element_element`、`element_point`、`point_element`、`point_point` 查询，`durationMs` 1–2000，同窗两端解析后仍须不同。两者可附唯一的 shift、ctrl、alt、meta 事件标志，不按住系统修饰键。按步骤授权时点击和拖动需要审批。
- 目录项仅在完整 AX 观察中接受元素或相对点点击。聚焦的列表、表格或大纲必须直接包含该项目，窗口文档和项目 URL 须标识本地父子目录，名称须一致且不含点号、路径分隔符等。Helper 不访问文件系统，也不返回路径。支持无修饰左单击、左双击、右单击，以及仅带 meta 或 shift 的左单击。初始多选、Shift 无唯一锚点、长按、像素定位和拖动目录项均拒绝。二次按下前必须读回唯一选中目标，双击后仅同窗文档变为预期目录才确认。应用未提供这些 AX 证据时不可依靠坐标绕过。
- 前台 `scroll` 只投递一个滚轮事件，每轴 −10 到 10 行，正值向左或向上。两轴均非零时要求两条滚动条都能单独读回。任一方向无证据时不能认定成功，禁止拆开重发。
- 同一动作内释放。守护进程只对本次已观察到的按下进行释放，并核对最后送达的位置。停止、接管、断连时停止后续运动。位置、标签或释放不符会保留隔离标记。极短拖动可能来不及送达终点，此时不得补投。
- 回执 `pointer.systemPointerMoved` 和 `pointer.focusChanged` 记录动作前后的变化，缺失证据时为 `unknown`。仅事件送达无法证明悬停提示、右键菜单或业务效果。收到 `next: "verify"` 后先重新列窗、采集并检查实际结果，不要重试。成功的输入也需重新观察后才能继续。

进程内窗口验证不注入系统事件。第一条命令使用临时 AppKit 窗口和非持久化离线 WebKit 页面，检查局部悬停提示、勾选、中键 auxclick 次数和拖选文本。运行时保持设备空闲。页面测试直接向命中视图传递本地事件，不能证明外部浏览器接收了定向输入。仅在已授权的隔离测试桌面运行第二条命令，它会激活临时 EditLab 窗口，核对同名双窗复选框的响应次数、焦点变化和遮挡拒绝，再关闭邻窗验证单窗定向点击。运行时保持鼠标在窗口外。

```sh
AGH_CUA_POINTER_LAB=1 mise exec -- node tools/toolchain/run.mjs exec swift test --package-path packages/computer-use/cua-macos/native --filter PointerTests
AGH_CUA_POINTER_LIVE=1 mise exec -- node tools/toolchain/run.mjs exec swift test --package-path packages/computer-use/cua-macos/native --filter EditLabTests.testAuthorizedWindowPointer
```

### 选择编辑目标

先用 `capture(mode=ax)` 核实窗口和字段。Helper 的 `edit` 表示当前控件支持的写法。旧观察缺少此证据时不签发正文引用，请配套更新 Host 与 Helper。普通多字段窗口要求完整观察、明确且不重名的字段标签。新建文档仍限已核验的新空白编辑器。

- 有一个可用选项时读取 `data.input`，多个时从 `data.inputs` 中匹配用户指定的 `element`，无法确定就停下。仅对原窗口成功查询能力可以保留引用，不会延长有效期。改查其他窗口、无目标查询或目标失效后，需要重新采集。写入须使用同一 `target`、`observation`、`element` 和正文 `textRef`，动作与 `purpose` 一致。`sourceSeq` 对应本轮明确指令或已提交可见草稿的版本。引用最长有效 15 秒，选用一个即作废其余选项。
- 文本 `set_value` 只填空框，多行正文限多行框。已有内容的多行框可用 `type` 在核验过的单一光标处插入单行文字，不覆盖选区。正文上限为 4096 个 UTF-8 字节。
- 控件行的 `textRef` 供 `select_text` 选择整段或定位两端。焦点文本框的 `locations` 提供最多 64 个片段的位置、长度和定位引用，不返回片段内容。已知 UTF-16 范围时，AX 采集可以指定 `locate: [起点, 长度, 前文长度, 后文长度]`，例如 `[6,2,1,0]` 返回前一单元及紧随其后的两单元各自的引用。只在明确知道内容和范围时使用。按返回位置选取 `textRef`，需要消歧时传紧邻的 `prefixRef` 或 `suffixRef`。Helper 按字面重新查找，仅接受唯一结果，拒绝拆开组合字符、跨字段和旧观察的引用。每次操作后重新观察。Helper 按 UTF-16 逐单元核对完整内容或选区。焦点、光标、文档或内容发生变化时停止，结果不明时不重放。

## 在 AGH 命令行对话中使用

使用同一份本机构建和单独的 `local-dev` 环境。下面的示例使用新目录，便于保留已有环境。若已在此目录安装并信任了插件，只需设置相同的 `AGH_HOME` 并启动 AGH。添加时请核对来源和申请的能力，再决定是否信任。若安装后仍显示未信任，核对无误后再运行 `./packages/cli/bin/agh plugins trust @agnes/computer-use`。

```sh
export AGH_HOME="$HOME/.agh-mac-cua"
./packages/cli/bin/agh plugins add file:./bundled-plugins/computer-use
./packages/cli/bin/agh plugins provenance @agnes/computer-use
./packages/cli/bin/agh --new
```

1. 首次启动按引导配置支持工具调用的模型。演示模型只能按确定的命令运行。不要使用无人值守的 `-p`、跳过插件的临时环境或旧版 daemon。已有显式 Computer Use 配置的环境会阻止新版入口，工作区的禁用设置同样有效。
2. 手动打开不含敏感信息的测试应用，准备空白文档。发送“请使用 computer_use 列出应用，等我选择”。模型应先调用 `list_apps`。只在自己刚发起请求时，核对 Mac 上的客户端进程并选择正在运行的测试应用。
3. 所选进程的窗口标题、控件标签和状态会送到当前模型，可能由外部服务处理。请先关闭所有含敏感信息的窗口。模型无法指定进程号或自行选择应用。
4. 写入要先在 AGH 允许一次，再在 Mac 弹窗核对应用、窗口、控件和文字。取消或超时后不要盲目重试。请明确窗口和字段，建议以“输入「正文」”结束消息。可选中已有文本或切换复选框。终端配对入口不支持截图、任意点击、粘贴、发消息或支付。
5. 点菜单栏“停止控制”断开。空闲两分钟后也会断开。要切换应用，先停止连接，再发起新请求。使用后可运行 `./packages/cli/bin/agh daemon stop` 关闭这个独立环境的服务。

若没有出现配对窗口，先执行 `./packages/cli/bin/agh doctor computer-use` 检查安装和权限，再运行 `./packages/cli/bin/agh tools --json` 确认包含 `computer_use`。请先关闭终端配对和权限引导。若异常退出后无法重新配对，先核对上一操作的实际结果，再停止该独立环境的 daemon 并重开 AGH。换过构建后，检查 daemon、插件和应用是否都来自同一份构建。

## 更新与移除

关闭引导和所有配对。在覆盖本地 CLI 构建之前，先用与应用匹配的那份 CLI 运行以下命令，并按终端提示输入 uninstall。

```sh
./packages/cli/bin/agh computer-use uninstall
```

卸载只移除已核对且未占用的应用。系统权限记录需在系统设置中自行撤销。用户目录中的安装锁不保存配对或授权内容。更新时重新构建、安装并检查权限。若已换过 CLI 而出现签名或内容不匹配，请先核对并保留已有应用，将其移出目标位置后再安装。不要删除来源不明的同名文件。

## 查询本轮能力

Desktop 和 CLI 的配对聊天共用同一套工具。Host 按模型的图像输入能力同时选择参数和说明。纯文本模型只能用 `ax` 观察，可按控件或相对坐标定位。视觉模型仍需单独授权才能读取和分享像素。这个变化只影响模型看到的说明，旧版 Host 会沿用注册时的说明。执行协议、审批和禁止重放规则保持不变。

构建调试版后，可在仓库根目录单独运行下列只读测试。测试在临时用户目录安装配套应用，连续查询 20 次权限，中途验证未配对目标被拒，关闭后验证读写请求均被拒。它使用测试调用身份，不会操作应用窗口或调用外部模型。

```sh
AGH_CUA_MACOS_LIVE=1 node tools/toolchain/run.mjs exec vitest run packages/distribution/test/mac-summary.e2e.test.ts --maxWorkers=1
```

在有人参与的对话中调用 `{"request":{"action":"capabilities"}}`，可读取已验证执行程序的系统权限和桌面状态。此查询不选择或启动目标应用，不显示权限引导，不取得执行租约。状态取自独立的只读探测进程，配对时仍要核对应用自身的权限。锁屏、非当前控制台或安全输入都会关闭操作。全局条目只说明可申请的范围。

取得窗口引用后调用 `{"request":{"action":"capabilities","target":"w"}}`，将示例中的 `w` 换成当前目标。先采集 AX 树，再按 `observation` 和 `elements` 核对控件。查询本身不会生成输入内容或申请像素权限。只有 `status=supported` 且 `canExecute=true` 才表示当前满足执行条件。具体参数、控制权和许可在派发前仍会复查。

- `canRequest` 表示是否可请求。系统权限不足不会使被模型、控制权或控件条件禁止的动作变为可请求。查看 `reason` 和 `limits`，例如 `APPROVAL_REQUIRED` 需要单次审批，`NO_DRAFT` 需要与当前字段匹配的有效内容，`PIXEL_CONSENT_REQUIRED` 需要单次图像许可。
- `USER_BUSY` 时停下，等待用户明确重新授权。重新采集不会恢复控制。遇到 `VERIFY_REQUIRED` 应先查证上次结果，不要重发写入。
- 摘要的 `revision` 标识当前投影视图。目标项的 `revision` 由 Helper 维护，换代会作废旧计划。协议摘要覆盖新增字段，升级或回退时须成套替换 Host、插件和 Helper，重新选择目标并审批。启动仍使用 Desktop v3 的分步确认。

共享样例位于 `test/mac-contract.json`。每行提供调用路径、请求及可选上限。`host` 仅由 Host 处理，`deny` 在模型和直接入口均关闭。Mac 支持请求全部 24 种通用动作。配对的 Desktop 分步确认会话还可通过 `list_windows(layout: true)` 获取布局引用，申请移动、缩放、最小化、恢复或关闭。每次操作均需单独确认，之后重新列窗。遇到保存提示时交还用户。参数、权限与回退见 [窗口布局](native/WindowRecovery.md)。单项能力受当前环境限制。

## Desktop 纯文本粘贴

1. 通过 `list_apps` 打开 Desktop 选择卡，选择已运行且签名身份可验证的应用。仅在确定粘贴是本地文稿编辑时勾选本次连接的剪贴板选项。默认关闭，保存应用授权不会保存这个选择。撤销连接或停止控制即失效。旧版本或 CLI 单独配对不具备此权限。
2. 仅在已有事件权限、布局能唯一解析 Command-V、前台窗口无遮挡且接收区光标已折叠时使用。macOS 15.4 起要求 Helper 的剪贴板访问已为“始终允许”，不会触发申请。仅接受已验证的新文稿编辑器，或完整 AX 观察中具有本地文件 URL 的单一文稿编辑区。网页、提交场景、秘密字段及未知后果均不开放。
3. 用户单独发送“粘贴「合成正文」”或 `paste "sample"`。否定句和带上下文的示例不产生粘贴授权。用 `capture` 的 AX 模式拿到 `purpose=paste` 的正文引用，检查同窗 `capabilities` 的元素和 `canExecute`。正文最多 4096 个 UTF-8 字节，允许换行。只能在本轮、原观察、原元素上用一次，不得改用快捷键、HTML、视觉坐标或其他写入方式。

```json
{"request":{"action":"paste","target":"w","observation":"o","element":"e","textRef":"d","format":"text","interaction":"focus"}}
```

临时正文对本机其他应用可见。独立进程持有登录会话剪贴板锁，只在内存保留能完整复制的原内容（最多 16 项，每项 32 种格式，合计 1 MiB）。拒绝敏感标记、文件承诺、不可读或超限备份。原内容不发往 Host、模型或日志。按当前布局向同一进程投递一对按放，最多等 500 毫秒读回原编辑区的完整预期文本与光标。无法证明消费时只读查证，禁止重发。

仅在变更序号、随机标记和临时数据仍匹配时恢复。撤权或执行器退出后，保管进程仍按此条件清理。公开接口的最后一次检查与清空之间仍有并发写入窗口，保管进程也被强杀时不能保证恢复。遇到 `CLEANUP_FAILED` 停止操作并人工检查。不要向模型发送剪贴板内容。

用 `mise exec -- node tools/toolchain/run.mjs exec swift test --package-path packages/computer-use/cua-macos/native --filter Clipboard` 运行独立命名剪贴板回归。此试验不投递系统按键。升级或回退时一起替换 Desktop、Host、插件和 Helper，断开旧连接。无需迁移授权或保存备份文件。

## 键盘与插入

同一个 `computer_use` 调用只接受完整动作。按当前观察的 `elements`、`mechanism`、`way` 和 `limits` 选用对应条目。旧版本缺少定向键的上限时不能执行长按。

| 请求 | 允许的目标与效果 | 核验 |
| --- | --- | --- |
| `key n` + `["meta"]`，background | 已核实的新建菜单，AXPress | 布局可唯一解析，焦点、菜单和新文档身份均匹配 |
| `key a` + `["meta"]`，background | 已聚焦且光标折叠的非空多行框，AXSelectedTextRange | 全选同一字段，原文和文档未变 |
| `key ArrowUp` 或 `ArrowDown`，focus | Desktop 已授权、已在前台的本地文稿，AXSelectedTextRange | 从单一光标移到文首或文末，加 Shift 从光标扩选到对应边界。原窗、文稿、正文和 UTF-16 选区须精确读回 |
| `key ArrowLeft` 或 `ArrowRight`，focus | Desktop 已获准、已在最前且无遮挡的多行编辑区，CGEventToPid | 方向可用，按放回执匹配，单个字素的移动或选区变化符合预期 |
| `Space`、`Backspace`、`Delete`，focus，`[]` | 已验证的单一本地文稿光标 | 插入一个空格或删除前后一个字素，原字段全文和光标均匹配 |
| `Home`、`End`、`PageUp`、`PageDown`，focus，`[]` | 可核对可见字符范围的文稿 | 同文稿内容不变，读回边界或同方向可见范围变化 |
| `Tab`，focus，`[]` 或 `["shift"]` | 两个已核实普通文本框 | 焦点进入同窗唯一另一字段 |
| `b`、`f`，focus，`["ctrl"]` | 已验证的单一本地文稿光标 | 正文不变，光标向左或向右移动一个字素 |
| `type`，background | 通过本轮正文引用向同一光标插入，AXSelectedText | 原窗口、字段和文档不变，逐 UTF-16 单元核对正文与插入点 |

新增的 11 种组合仅用于 Desktop 分步确认会话。用一次完整 AX 观察中的 `target`、`observation` 和唯一 `element` 查询目标能力，需有同观察的 `CGEventToPid` 行，且完整组合名在 `limits` 中为 1。例如 `shift+Tab` 对应 `key: "Tab"` 和 `modifiers: ["shift"]`，不可拼接独立上限。新组合禁止 `holdMs`，逐次核实审批动作与后果。真实模型路径仅接受送达已认证 Desktop 的一次审批点击，焦点变化、额外输入和撤权都会中止。未确认时不得重发。裸复制、剪切、粘贴、Enter、Esc、系统切换及未列出的组合保持拒绝。

通用工具动作和原有方向键约束不变。契约摘要包含新增组合，升级或回退须结束旧租约并成套更换 CLI、Desktop 运行时、插件和 Helper，重新配对。开发专用的应用管理命令不向模型暴露退出或隐藏权限。

文稿首尾快捷键仅接受 `["meta"]` 或 `["meta","shift"]`（顺序不限），不接受 `holdMs`。只使用当前观察的 focus 选区能力，核对字段和方向，按指定范围写入一次。不会投递原始 Command 事件，也不会回退到系统输入。只接受 AX 文稿属性为无主机名的本地文件 URL、完整控件树、单一可编辑多行区、无提交或歧义控件、已聚焦且无遮挡的窗口。不打开该文件。已有选区、已在目标边界、字素内部光标、布局变化或输入法模式均拒绝。只核实选区范围，不保证扩选的活动端。写后无法核实会暂停后续输入，不重试。

左右方向键的 `modifiers` 仅接受 `[]` 或 `["shift"]`，Shift 仅作为本对事件的标志。可选 `holdMs` 为 1–1000 毫秒，无自动重复。仅在已有定向投递与回执观察权限时尝试，不申请输入监控。先按来源进程和动作随机标记过滤，随后只核对本次按放的方向、原始键码、完整修饰标志和重复位，不读取其他事件的按键内容。输入源必须是稳定的键盘布局，输入法模式、布局变化、受保护字段、提交键、剪贴板快捷键和系统输入均拒绝。不会隐式激活窗口或切换输入源。

探测时先试启同一签名代码的独立监护进程，无法安装目标 PID 的只读监听时不声明可用。执行时重新建立单次匿名通道并在登录会话锁上记录未释放状态。Helper 只负责按下，监护进程只负责一次释放。正常到期、急停、活动变化、撤权、断连、心跳中断或 Helper 被强杀时，监护进程仅在已观察到本次按下、目标进程实例仍在且用户未按住该键时投递抬键。

按下或回执阻塞不占用急停锁。回执缺失、错配、重复、乱序或超时均不能解除隔离。Helper 被强杀时即使监护进程尝试了释放，仍保留隔离标记。双进程同时退出、目标消失或系统未送达时无法保证抬键。遗留标记会阻止同一登录会话重新配对，普通审批无法清除。请停止操作、人工核对，必要时重新登录。按放已确认但读回不符时按 `UNKNOWN_OUTCOME` 查证，禁止补发。

无设备投递的试验可运行 `mise exec -- node tools/toolchain/run.mjs exec swift test --package-path packages/computer-use/cua-macos/native --filter 'KeyboardTests|KeyWatchTests'`。已有授权的隔离测试桌面可运行以下双窗试验。仅在此试验内激活临时 AppKit 窗口，保持鼠标位于窗外并让键盘空闲。

```sh
AGH_CUA_NAV_LAB=1 mise exec -- node tools/toolchain/run.mjs exec swift test --package-path packages/computer-use/cua-macos/native --filter EditLabTests.testLocalDocumentNavigation
AGH_CUA_EDIT_LAB=1 AGH_CUA_KEY_LAB=1 mise exec -- node tools/toolchain/run.mjs exec swift test --package-path packages/computer-use/cua-macos/native --filter EditLabTests
```

## 受控提交回归（仅调试样例）

调试构建的 Sample B 含独立按钮 `Submit Hello`，接收端只写入子进程内存，与旁边的受保护编辑框无关。测试用的直接用户指令为 `账号「sender」向个人「recipient-42」发送「Hello」版本1`。账号、人员或群聊、收件人、正文及版本必须全部相符。只接受无附件的纯文本。真实应用和发行构建没有此接收端，不能用界面文字、普通按钮或截图推断提交已获准。

当前没有跨应用的独立登录、收件范围、完整草稿和回执证明。应用签名与交还后重新选择应用均不能证明登录。非样例路径识别到上述结构化发送指令时，仅保留应用和窗口发现、能力查询及交还，拒绝采集和写入。指令解析只用于限制操作，不能产生授权。普通路径收到样例私有证据时也会拒绝。用户需接手完成发送。

样例要求在同一租约、同一条直接指令下重新观察。新一轮即使文本相同也不能复用旧观察。引用、提及、输入法组合态等未纳入确认的扩展字段一律拒绝。原始消息标识在当前连接首次尝试派发前即被消费，改用新的工具调用或操作编号也不能重发。

| 路线 | 受控行为 |
| --- | --- |
| 本地复选框 | 样例中经原生校验的普通切换无需逐步确认 |
| `invoke`、单次左击 `click`、`perform_action` | 同一个提交控件使用同一外发策略。有效 app 许可覆盖，step 需当次人工决定。独立调试样例默认 step |
| 提交快捷键、粘贴 | 拒绝提交快捷键及可能产生外发的粘贴。普通文稿的剪贴板许可不覆盖提交 |
| 查证 | 原租约、原窗口、原控件只读一次。只关联同一动作、效果、操作、消息标识与基线后的唯一记录 |

应用选择卡只展示 Helper 在签名校验成功后读取的叶证书通用名。名称、图标、Bundle ID 和网页内容不能证明发布者。没有有效证书名称时显示未知，弱身份仍只能按会话授权。发布者是 v3 应用候选清单的可选展示字段，随完整候选列表一起签名。

Sample B 的 Host 路径固定使用 step。调试 Desktop 必须启用电脑控制并显示当前本机会话。审批记录只保存摘要和引用。原始用户消息仍按会话规则保存。Host 经已配对连接向本机 Desktop 提供短期副本，绑定当前主体、会话、决定、修订及计划摘要。隔离预加载脚本在原卡内显示完整的账号、接收范围、纯文本、版本、附件数、提交方式和影响。请核对后左击一次“仅提交一次”。普通浏览器和 TUI 只可拒绝。副本缺失、过期、切换会话或撤权后不可批准。隔离预加载脚本记录该次决定，Host 仅在 Core 提供相同决定 ID 时消费一次。Helper 经独立连接验证 Desktop 进程，只接受从计划生成以来唯一一次送达该进程的左击，派发和原窗口核验使用同一计数。无来源、错误决定、键盘确认、额外输入或撤权均不能凭该点击继续。直接 Helper 的 app 测试不覆盖这个流程。

AX 投递不代表接收成功。`receipt.business` 为 `confirmed` 表示隔离接收端已接受，不能推断已读。`local_echo` 仅表示本地显示，`unverified` 表示未核实。只有明确终拒且不会延迟生效才能报告 `not_applied`。回执丢失时，业务证据不会解除清理隔离。断线、接管、锁屏或撤权后停止查证，不切换方式补发。

私有观测扩展使用已有协议的 `capture` 和 `list_actions`，仅供 Host 校验，不改变模型参数。契约摘要变化后须成套重建 Helper 和 Host。可在仓库根目录运行以下隔离回归，无需登录。

```sh
mise exec -- node tools/toolchain/run.mjs exec vitest run packages/distribution/test/mac-submission-row.test.ts packages/distribution/test/mac-sample-review.test.ts packages/distribution/src/desktop/mac-submission.test.ts packages/computer-use/cua-contract/test/wire.test.ts --maxWorkers=1
swift test --package-path packages/computer-use/cua-macos/native --scratch-path "$(mktemp -d)" --filter 'SubmissionTests|SubmissionActivityTests'
```

Host 用例使用模拟设备。Swift 的 SubmissionActivityTests 在进程内操作 AppKit 按钮。非 Debug 构建使用仅存在于测试目标中的离线接收端验证活动计数与读回，未经过真实 AX 采集或生产登录链路。已获辅助功能和屏幕录制权限的隔离 Mac 可另行运行 `desktop.e2e.test.ts` 的双窗验收（需已暂存的 debug 构建和 `AGH_CUA_MACOS_LIVE=1`）。


## Desktop 单窗观察与会话图证

在具备辅助功能和录屏权限的 Mac 上，先选择目标应用和窗口。普通的视觉模型工具调用可请求 `capture` 的 `vision` 或 `som` 模式。Desktop 分别询问本次读取像素、向模型发送并保存为对话附件的许可。拒绝任一项就停止。要求不留存图像时应拒绝分享，可另行请求已获准的 `ax` 观察。撤销图证无法收回已分享的附件。

- Helper 只从 ScreenCaptureKit 的单个窗口采集，按 AX 检查结果仅显示可核实的标准控件内部。密码、登录、未知控件、区域冲突、遮挡、最小化、跨屏或身份不唯一时拒绝采集。无全屏回退。
- `som` 还需 AX 授权，按 `marks` 将图上编号对应到本次观察的元素。窗口、几何、帧和焦点在本机核验。仅当可确认当前编辑焦点时提供 `focusRef`。编号和焦点引用本身不授予输入权限。
- PNG 最长边 1456 像素，最多 4 MiB。每个会话每小时最多 120 次采集尝试，重连不重置。取消、超时、黑帧或窗口变化时不补拍。
- 会话图证默认关闭。配对时可独立授权本机像素读取和 1 或 24 小时留存。原有应用许可不会自动开启。普通编辑可在前后按需留证，视觉观察复用同一帧的无编号副本。缩略图与详情共用最长边 320 像素的脱敏图，每会话上限 64 MiB。在插件设置中撤回图证或应用授权后，旧图和未使用的读取凭据失效。图证许可绑定当前配置、操作人、会话和已选择的应用。升级前缺少这些绑定的旧回执失效，需要重新配对授权。若曾选择“始终允许”，请先撤销该应用许可再配对。
- 契约变更后须成套重建 Host、插件和 Helper。以下命令从仓库根目录运行，使用隔离的 `AGH_HOME`。拒绝测试适用于缺少权限的调试构建。授权测试只在已有权限的隔离桌面运行，使用临时双窗样例，缺少权限时跳过。

```sh
export AGH_HOME="$(mktemp -d)"
node tools/toolchain/run.mjs --filter @agnes/cua-macos build:native --configuration debug
node tools/toolchain/run.mjs --filter @agnes/cua-macos stage --configuration debug
node tools/toolchain/run.mjs --filter @agnes/cua-macos verify --configuration debug
AGH_CUA_DENIED_LAB=1 node tools/toolchain/run.mjs exec vitest run packages/computer-use/cua-macos/test/desktop.e2e.test.ts
AGH_CUA_VISION_LAB=1 swift test --package-path packages/computer-use/cua-macos/native --scratch-path "$AGH_HOME/swift" --filter EditLabTests.testAuthorizedWindowVision
```
