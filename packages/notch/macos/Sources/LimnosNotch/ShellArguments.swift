import Foundation

/// The shell's command line: `limnos-notch --url <page url>`. The page URL is the notch page on a
/// running UI server; the shell adds the notch's geometry to its query (notch-shell-protocol).
struct ShellArguments {
  let pageUrl: URL

  static let usage = "usage: limnos-notch --url http://127.0.0.1:<port>/notch.html"

  /// Parses argv (without the program name), or returns why it can't.
  static func parse(_ arguments: [String]) -> Result<ShellArguments, ShellArgumentsError> {
    guard let at = arguments.firstIndex(of: "--url"), at + 1 < arguments.count else {
      return .failure(ShellArgumentsError(message: "missing --url"))
    }
    let text = arguments[at + 1]
    guard let url = URL(string: text), let scheme = url.scheme, scheme == "http" || scheme == "https", url.host != nil else {
      return .failure(ShellArgumentsError(message: "--url must be an http(s) URL, got \(text)"))
    }
    return .success(ShellArguments(pageUrl: url))
  }
}

struct ShellArgumentsError: Error {
  let message: String
}
