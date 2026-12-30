import AppKit
import WebKit

/// The transparent web view that shows the notch page, and the one channel to it: the
/// `window.limnosNotch.setExpanded(bool)` hook. It quits the shell when the page can't load.
@MainActor
final class NotchWebView: NSObject, WKNavigationDelegate {
  let view: WKWebView
  private var expanded = false
  private let onFatal: (String) -> Void

  init(frame: NSRect, onFatal: @escaping (String) -> Void) {
    let configuration = WKWebViewConfiguration()
    configuration.suppressesIncrementalRendering = true
    view = WKWebView(frame: frame, configuration: configuration)
    self.onFatal = onFatal
    super.init()
    // Not public API, but the common way to make a WKWebView transparent. Guarded, so a WebKit
    // without the private setter falls back to an opaque view instead of crashing at launch.
    if view.responds(to: NSSelectorFromString("_setDrawsBackground:")) {
      view.setValue(false, forKey: "drawsBackground")
    } else {
      FileHandle.standardError.write(Data("limnos-notch: WebKit can't draw transparently; the notch shows an opaque panel\n".utf8))
    }
    view.autoresizingMask = [.width, .height]
    view.navigationDelegate = self
  }

  /// Loads the page with the notch's geometry added to its query.
  func load(_ pageUrl: URL, placement: NotchPlacement) {
    var components = URLComponents(url: pageUrl, resolvingAgainstBaseURL: false) ?? URLComponents()
    let names = Set(placement.queryItems.map(\.name))
    components.queryItems = (components.queryItems ?? []).filter { !names.contains($0.name) } + placement.queryItems
    guard let url = components.url else {
      onFatal("can't build the page URL from \(pageUrl)")
      return
    }
    view.load(URLRequest(url: url))
  }

  /// Tells the page to open or close the panel; sent again after every load.
  func setExpanded(_ value: Bool) {
    expanded = value
    view.evaluateJavaScript("window.limnosNotch && window.limnosNotch.setExpanded(\(value ? "true" : "false"))", completionHandler: nil)
  }

  /// Once loaded, the page must install the hook: a server without @limnos/notch's folder answers
  /// `notch.html` with the app's `index.html`, which must never sit over the notch. WebKit may
  /// report the load before the page's module has run, so the hook gets a few seconds to appear.
  func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
    awaitHook(in: webView, triesLeft: Self.hookTries)
  }

  private static let hookTries = 50
  private static let hookInterval: TimeInterval = 0.1

  private func awaitHook(in webView: WKWebView, triesLeft: Int) {
    webView.evaluateJavaScript("typeof (window.limnosNotch && window.limnosNotch.setExpanded) === 'function'") { [weak self] result, _ in
      MainActor.assumeIsolated {
        guard let self else {
          return
        }
        if result as? Bool == true {
          self.setExpanded(self.expanded)
        } else if triesLeft > 1 {
          DispatchQueue.main.asyncAfter(deadline: .now() + Self.hookInterval) { [weak self] in
            MainActor.assumeIsolated {
              self?.awaitHook(in: webView, triesLeft: triesLeft - 1)
            }
          }
        } else {
          self.onFatal("\(webView.url?.absoluteString ?? "the page") isn't the notch page (no window.limnosNotch); was the server started with @limnos/notch's static folder?")
        }
      }
    }
  }

  func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
    if !Self.isInterruption(error) {
      onFatal("the notch page didn't load: \(error.localizedDescription)")
    }
  }

  func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
    if !Self.isInterruption(error) {
      onFatal("the notch page failed: \(error.localizedDescription)")
    }
  }

  /// A newer load replaced this one (a reload after a screen change): not a failure of the page.
  private static func isInterruption(_ error: Error) -> Bool {
    let error = error as NSError
    return (error.domain == NSURLErrorDomain && error.code == NSURLErrorCancelled)
      || (error.domain == "WebKitErrorDomain" && error.code == 102)
  }

  func webView(_ webView: WKWebView, decidePolicyFor navigationResponse: WKNavigationResponse, decisionHandler: @escaping @MainActor (WKNavigationResponsePolicy) -> Void) {
    if navigationResponse.isForMainFrame, let response = navigationResponse.response as? HTTPURLResponse, response.statusCode >= 400 {
      decisionHandler(.cancel)
      onFatal("the notch page answered HTTP \(response.statusCode) (\(response.url?.absoluteString ?? "?")); is the server serving @limnos/notch's static folder?")
      return
    }
    decisionHandler(.allow)
  }

  func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
    webView.reload()
  }
}
