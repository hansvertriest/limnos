import AppKit

/// Watches the cursor without ever taking a click: a global and a local mouse-moved monitor, plus
/// a slow poll for the moves no monitor reports (Space switches, the cursor resting after a
/// screen change). Reports only changes of "inside the hover rect".
@MainActor
final class HoverMonitor {
  private var monitors: [Any] = []
  private var timer: Timer?
  private var inside = false
  private let hoverRect: (Bool) -> NSRect
  private let onChange: (Bool) -> Void

  /// `hoverRect(expanded)` gives the rect that counts for the current state.
  init(hoverRect: @escaping (Bool) -> NSRect, onChange: @escaping (Bool) -> Void) {
    self.hoverRect = hoverRect
    self.onChange = onChange
  }

  func start() {
    let mask: NSEvent.EventTypeMask = [.mouseMoved, .leftMouseDragged, .rightMouseDragged]
    if let global = NSEvent.addGlobalMonitorForEvents(matching: mask, handler: { [weak self] _ in
      MainActor.assumeIsolated {
        self?.check()
      }
    }) {
      monitors.append(global)
    }
    if let local = NSEvent.addLocalMonitorForEvents(matching: mask, handler: { [weak self] event in
      self?.check()
      return event
    }) {
      monitors.append(local)
    }
    timer = Timer.scheduledTimer(withTimeInterval: 0.25, repeats: true) { [weak self] _ in
      MainActor.assumeIsolated {
        self?.check()
      }
    }
  }

  /// Re-evaluates the cursor now, e.g. after the window moved.
  func check() {
    let now = NSMouseInRect(NSEvent.mouseLocation, hoverRect(inside), false)
    if now != inside {
      inside = now
      onChange(now)
    }
  }
}
