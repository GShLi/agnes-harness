# macOS 原生窗口恢复和观察

普通工具入口通过同一活动租约执行。请求新实例须使用 `launch_app`，由 Desktop 对当前选择、操作和新实例用途单独签名。每个选择只有一次打开许可。恢复或启动结果不明时只读核验，禁止重发。

| 影响 | 原生接口 | 何时可以确认 |
| --- | --- | --- |
| L4 后台 | `DesktopInstallation.open` | 只有新 PID、内核启动时间、签名安装身份及前后台读回均匹配时才能绑定。显式新实例须独立授权。系统返回旧进程时报告 `ExistingInstance`，失联后只读复核 |
| L3 恢复 | `WindowOperation.restore` | 精确绑定的后台最小化窗口恢复，重查原 AX 对象、同进程兄弟窗口和当前屏幕绑定 |
| L3 恢复 | `WindowRecovery` | 隐藏应用仅限一个已选、未最小化的普通窗口。无窗实例仅向已核实的 PID 发一次公开重开事件，要求系统已有许可。前台改变、窗口不唯一或新窗落点不明时不能确认 |
| L2 聚焦 | `focus_app` | 已在前台时只提升指定窗口。激活应用要求唯一窗口和已核实的接收窗。确认时同时检查前台应用和 AX 焦点 |

隐藏应用的多窗恢复会暴露其他窗口，故禁用。屏幕上缺少匹配项可能由其他 Space、Stage Manager 或动画造成。此时当前空间为 `unknown`。同进程相同边界、缺少兄弟窗几何或 CG 候选冲突时也不得按坐标认领屏幕窗口。禁止切换桌面、操作缩略架或把恢复升级成激活。派发后重新列窗、定位并观察。

## 等待的调用条件

- 在同一授权租约和实例内保存最近一次完整枚举的 `WindowSnapshot`。窗口集合忽略重排。`windows` 通过 `instance` 和列表的 `snapshot` 等待新增或关闭。`state` 和 `focus` 通过 `target` 及同窗观察或列表快照，分别比较几何及可见性、前台及接收窗。窗口丢失时重选。
- `PixelBaseline` 仅由已授权观察生成。重采使用相同的单窗、大小、标注方式和遮罩范围，`pixels` 与 `stable` 的像素来源均单独请求两次读取许可，预扣两帧预算，最多取两帧。等待不会发布图像或签发可写引用。
- `WindowWait` 的稳定条件至少需要两次有效采样。安静时长从首次有效样本开始算。内容变动后重新计时。输入变化报告 `USER_BUSY`，停止控制。超时和稳定未变化分别用 `timedOut` 与 `matched` 表示。

## 隔离验证

从仓库根目录设置独立的 `AGH_HOME` 后运行以下命令。LaunchLab 用临时应用分别验证允许多开和声明单例时的进程身份，由测试窗自行报告当前 Space、键盘焦点和前台状态，再核对退出。用同一 PID、窗口编号与边界核对 WindowServer 落点。窗口尚未登记时只重读列表，仍无匹配时必须返回 unknown。该验证不证明 AX 接收窗或其他 Space 的行为。临时包必须被生产安装目录检查拒绝。

```sh
AGH_CUA_LAUNCH_LAB=1 mise exec -- node tools/toolchain/run.mjs exec swift test --package-path packages/computer-use/cua-macos/native --filter 'DesktopApprovalTests|WindowDiscoveryTests|WindowWaitTests'
```

仅在空闲且已有辅助功能和屏幕录制授权的隔离桌面加上 `AGH_CUA_WINDOW_LAB=1`。签名安装、Desktop 审批、跨 Space 和 Stage Manager 仍需独立实测。
