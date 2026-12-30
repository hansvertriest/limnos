import AppKit

// limnos-notch --url <page url>: an accessory app (no Dock icon, no menu bar) that shows the notch
// page over the MacBook notch until stdin closes. See NotchShell.
switch ShellArguments.parse(Array(CommandLine.arguments.dropFirst())) {
case .failure(let error):
  FileHandle.standardError.write(Data("limnos-notch: \(error.message)\n\(ShellArguments.usage)\n".utf8))
  exit(2)
case .success(let arguments):
  MainActor.assumeIsolated {
    guard let placement = NotchPlacement.current() else {
      FileHandle.standardError.write(Data("limnos-notch: no screen to show the notch on\n".utf8))
      exit(4)
    }
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    let shell = NotchShell(arguments: arguments, placement: placement)
    app.delegate = shell
    withExtendedLifetime(shell) {
      app.run()
    }
  }
}
