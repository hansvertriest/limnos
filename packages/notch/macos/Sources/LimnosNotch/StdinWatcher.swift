import Foundation

/// Ties the shell's life to its parent: reads stdin until it closes (the launcher closed the
/// pipe, or the parent died), then calls back on the main queue.
final class StdinWatcher {
  private let onClose: @Sendable () -> Void

  init(onClose: @escaping @Sendable () -> Void) {
    self.onClose = onClose
  }

  func start() {
    let onClose = self.onClose
    Thread.detachNewThread {
      var buffer = [UInt8](repeating: 0, count: 256)
      while read(STDIN_FILENO, &buffer, buffer.count) > 0 {
        // The launcher never writes; anything that arrives is ignored.
      }
      DispatchQueue.main.async(execute: onClose)
    }
  }
}
