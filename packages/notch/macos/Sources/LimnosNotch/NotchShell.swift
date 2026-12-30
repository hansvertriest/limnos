import AppKit

/**
 * @mechanic notch-shell
 * @responsibility Show the notch page over the MacBook notch as a click-through overlay and tell it when the cursor hovers.
 * @hides A SwiftPM accessory app (AppKit + WebKit, Command Line Tools only), built by its own darwin-only script outside the default build: the borderless non-activating NSPanel above the menu bar on all Spaces, sized once from `safeAreaInsets` and the auxiliary top areas (a faked notch at the top centre of the main screen on Macs without one) and re-placed on screen changes; the transparent WKWebView that never takes a mouse event; the global and local mouse monitors plus a slow poll that call `setExpanded`; no Dock icon; quitting when stdin closes or the page can't load.
 * @interface `limnos-notch --url <notch page url>`; exit 2 on bad arguments, 3 when the page can't load, 4 when there is no screen.
 * @dependsOn notch-shell-protocol
 * @rejected Electron or Tauri: a second runtime for one window. A native SwiftUI scene: the art written twice.
 */
@MainActor
final class NotchShell: NSObject, NSApplicationDelegate {
  private let arguments: ShellArguments
  private var placement: NotchPlacement
  private let panel: NotchPanel
  private let web: NotchWebView
  private var hover: HoverMonitor?
  private var expanded = false
  private var pendingReplace: DispatchWorkItem?

  init(arguments: ShellArguments, placement: NotchPlacement) {
    self.arguments = arguments
    self.placement = placement
    panel = NotchPanel(frame: placement.windowFrame)
    web = NotchWebView(frame: NSRect(origin: .zero, size: placement.windowFrame.size), onFatal: NotchShell.fail)
    super.init()
  }

  func applicationDidFinishLaunching(_ notification: Notification) {
    panel.contentView = web.view
    web.load(arguments.pageUrl, placement: placement)
    panel.orderFrontRegardless()
    let hover = HoverMonitor(hoverRect: { [unowned self] expanded in placement.hoverRect(expanded: expanded) }) { [unowned self] inside in
      expanded = inside
      web.setExpanded(inside)
    }
    hover.start()
    self.hover = hover
    NotificationCenter.default.addObserver(forName: NSApplication.didChangeScreenParametersNotification, object: nil, queue: .main) { [weak self] _ in
      MainActor.assumeIsolated {
        self?.scheduleReplace()
      }
    }
    StdinWatcher { DispatchQueue.main.async { NSApp.terminate(nil) } }.start()
  }

  /// Screen changes come in bursts (lid opened, display plugged in): act once they settle.
  private func scheduleReplace() {
    pendingReplace?.cancel()
    let work = DispatchWorkItem { [weak self] in
      MainActor.assumeIsolated {
        self?.replace()
      }
    }
    pendingReplace = work
    DispatchQueue.main.asyncAfter(deadline: .now() + Self.replaceDelay, execute: work)
  }

  private static let replaceDelay: TimeInterval = 0.3

  /// A screen came or went or changed size: move the panel; reload the page if the notch changed.
  private func replace() {
    guard let next = NotchPlacement.current(), next != placement else {
      return
    }
    let reload = next.notchWidth != placement.notchWidth || next.notchHeight != placement.notchHeight || next.real != placement.real
    placement = next
    panel.setFrame(next.windowFrame, display: true)
    if reload {
      web.load(arguments.pageUrl, placement: next)
    }
    hover?.check()
  }

  private static func fail(_ message: String) {
    FileHandle.standardError.write(Data("limnos-notch: \(message)\n".utf8))
    exit(3)
  }
}
