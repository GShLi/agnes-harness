#if DEBUG
  import AppKit
  import SwiftUI

  struct PermissionGuideView: View {
    @ObservedObject var state: PermissionState

    var body: some View {
      VStack(spacing: 0) {
        ScrollView {
          VStack(alignment: .leading, spacing: 12) {
            if state.damaged {
              Text("安装副本已更改").font(.title2)
              Text("请关闭引导，通过 AGH CLI 重新安装开发版，再打开系统权限。")
            } else {
              content
            }
          }
          .frame(maxWidth: .infinity, alignment: .leading).padding()
        }
        Divider()
        HStack {
          Button("关闭", action: state.dismiss).keyboardShortcut(.cancelAction)
          Spacer()
          if !state.damaged {
            Button("重新检测", action: state.refresh)
            let kind = state.selected
            Button("打开系统设置") { state.openSettings(kind) }.buttonStyle(.borderedProminent)
          }
        }.padding()
      }
      .task(id: state.completed) {
        guard state.completed else { return }
        do { try await Task.sleep(for: .seconds(3)) } catch { return }
        state.refresh()
        if state.completed && !state.damaged { state.dismiss() }
      }
    }

    @ViewBuilder private var content: some View {
      let kind = state.selected
      let ready = state.ready
      Text(ready ? "本机配对所需权限已生效" : "设置本机配对权限").font(.title2.bold())
      Text(
        state.completed
          ? "配置完成，即将关闭。请回到 AGH 重新发起配对。"
          : (ready ? "关闭引导后，回到 AGH 重新发起配对。" : "本机配对需要辅助功能和输入监控。屏幕录制为可选项。")
      )
      .foregroundStyle(.secondary)
      VStack(spacing: 4) {
        ForEach(PermissionKind.allCases, id: \.self) { item in
          let granted = item.granted(state.probe)
          Button {
            state.select(item)
          } label: {
            HStack {
              Image(systemName: granted ? "checkmark.circle.fill" : "circle")
                .foregroundStyle(granted ? Color.green : .secondary)
              Text(item.name)
              Spacer()
              Text(granted ? "已允许" : (item == .screen ? "按需设置" : "尚未检测到权限"))
                .foregroundStyle(.secondary)
              Image(systemName: "chevron.right").font(.caption)
            }
            .padding(8).background(
              item == kind ? Color.accentColor.opacity(0.14) : .clear,
              in: RoundedRectangle(cornerRadius: 7)
            )
            .contentShape(Rectangle())
          }.buttonStyle(.plain)
            .accessibilityAddTraits(item == kind ? .isSelected : [])
        }
      }
      Divider()
      Text(kind.name).font(.headline)
      Text(kind.purpose)
      if !kind.granted(state.probe) {
        if state.requested.contains(kind) {
          Text("请先处理系统提示。若没有提示，请在系统设置中手动开启，然后重新检测。")
        } else {
          Button("请求\(kind.name)权限") {
            state.request(kind) { $0.requestFromButton() }
          }
        }
      }
      Text("系统设置 → 隐私与安全性 → \(kind == .screen ? "屏幕录制或录屏与系统录音" : kind.name)")
        .font(.callout.bold())
      Text("核对同名应用，打开当前副本的开关。若未列出且页面支持添加，可拖入下方应用或点“＋”选择。")
      HStack {
        Image(nsImage: NSWorkspace.shared.icon(forFile: Bundle.main.bundlePath))
          .resizable().frame(width: 40, height: 40)
        VStack(alignment: .leading) {
          Text("AGH Computer Use").bold()
          Text("按住并拖入系统设置列表").foregroundStyle(.secondary)
        }
        Spacer()
        Image(systemName: "arrow.up.forward.square")
      }
      .padding(8).background(.quaternary, in: RoundedRectangle(cornerRadius: 8))
      .overlay { DragSource(state: state) }
      Text("~/Applications/AGH Computer Use.app").font(.caption.monospaced())
      Button("在 Finder 中显示") {
        guard let url = state.current() else { return }
        NSWorkspace.shared.activateFileViewerSelecting([url])
      }
      Text("若没有添加入口，请按系统提示操作。若系统要求重启，请关闭并重新打开 AGH Computer Use。若设置受管理，请联系管理员。")
        .font(.callout).foregroundStyle(.secondary)
    }
  }

  private struct DragSource: NSViewRepresentable {
    let state: PermissionState
    func makeNSView(context: Context) -> AppIcon {
      let view = AppIcon()
      view.state = state
      view.setAccessibilityLabel("将 AGH Computer Use 拖入系统设置")
      return view
    }
    func updateNSView(_ view: AppIcon, context: Context) {}
  }

  private final class AppIcon: NSView, NSDraggingSource {
    weak var state: PermissionState?
    override func mouseDown(with event: NSEvent) {}
    override func mouseDragged(with event: NSEvent) {
      guard let url = state?.current() else { return }
      let item = NSDraggingItem(pasteboardWriter: url as NSURL)
      let point = convert(event.locationInWindow, from: nil)
      item.setDraggingFrame(
        NSRect(x: point.x - 24, y: point.y - 24, width: 48, height: 48),
        contents: NSWorkspace.shared.icon(forFile: url.path))
      beginDraggingSession(with: [item], event: event, source: self)
    }
    func draggingSession(
      _ session: NSDraggingSession, sourceOperationMaskFor context: NSDraggingContext
    ) -> NSDragOperation { .copy }
    func draggingSession(
      _ session: NSDraggingSession, endedAt screenPoint: NSPoint, operation: NSDragOperation
    ) { state?.refresh() }
  }
#endif
