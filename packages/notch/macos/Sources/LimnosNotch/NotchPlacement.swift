import AppKit

/// Where the notch is and how big the window over it is, in screen coordinates (origin bottom
/// left). Mirrors `notchWindowSize` in `src/notch-shell-protocol.ts`: keep the two in step.
struct NotchPlacement: Equatable {
  /// The notch's width and height in pt, and whether the Mac has one (else the page fakes it).
  let notchWidth: Int
  let notchHeight: Int
  let real: Bool
  /// The notch's rect on its screen.
  let notchRect: NSRect
  /// The window's frame: the expanded panel, centred on the notch, top aligned with the screen.
  let windowFrame: NSRect

  /// The expanded panel (NOTCH_PANEL in the protocol).
  static let panelWidth = 440
  static let panelHeight = 176
  /// Room on each side of the notch for the ears, and the panel's rows below a 37 pt notch.
  static let earRoom = 96
  static let panelBelow = panelHeight - 37
  /// A 14" MacBook Pro's notch width, used for the faked one.
  static let fakeNotchWidth = 185

  /// The rect that counts as hovering: the notch and its ears while collapsed, the whole panel
  /// while expanded.
  func hoverRect(expanded: Bool) -> NSRect {
    if expanded {
      return windowFrame
    }
    let ears = CGFloat(Self.earRoom)
    return NSRect(x: notchRect.minX - ears, y: notchRect.minY, width: notchRect.width + 2 * ears, height: notchRect.height)
  }

  /// The query the page reads: `w`, `h` and `real`.
  var queryItems: [URLQueryItem] {
    [URLQueryItem(name: "w", value: String(notchWidth)), URLQueryItem(name: "h", value: String(notchHeight)), URLQueryItem(name: "real", value: real ? "1" : "0")]
  }

  /// The screen with a notch, else the main screen with a faked notch at its top centre.
  static func current() -> NotchPlacement? {
    if let notched = NSScreen.screens.first(where: { $0.safeAreaInsets.top > 0 && $0.auxiliaryTopLeftArea != nil && $0.auxiliaryTopRightArea != nil }) {
      return real(on: notched)
    }
    guard let screen = NSScreen.main ?? NSScreen.screens.first else {
      return nil
    }
    return faked(on: screen)
  }

  private static func real(on screen: NSScreen) -> NotchPlacement {
    let frame = screen.frame
    let left = screen.auxiliaryTopLeftArea ?? .zero
    let right = screen.auxiliaryTopRightArea ?? .zero
    let height = screen.safeAreaInsets.top
    let rect = NSRect(x: left.maxX, y: frame.maxY - height, width: right.minX - left.maxX, height: height)
    return make(notchRect: rect, real: true, screen: frame)
  }

  private static func faked(on screen: NSScreen) -> NotchPlacement {
    let frame = screen.frame
    let menuBar = frame.maxY - screen.visibleFrame.maxY
    let height = menuBar >= 20 && menuBar <= 60 ? menuBar : 24
    let width = CGFloat(fakeNotchWidth)
    let rect = NSRect(x: frame.midX - width / 2, y: frame.maxY - height, width: width, height: height)
    return make(notchRect: rect, real: false, screen: frame)
  }

  private static func make(notchRect: NSRect, real: Bool, screen: NSRect) -> NotchPlacement {
    let notchWidth = Int(notchRect.width.rounded())
    let notchHeight = Int(notchRect.height.rounded())
    var width = max(panelWidth, notchWidth + 2 * earRoom)
    width += width % 2
    let height = max(panelHeight, notchHeight + panelBelow)
    let frame = NSRect(x: (notchRect.midX - CGFloat(width) / 2).rounded(), y: screen.maxY - CGFloat(height), width: CGFloat(width), height: CGFloat(height))
    return NotchPlacement(notchWidth: notchWidth, notchHeight: notchHeight, real: real, notchRect: notchRect, windowFrame: frame)
  }
}
