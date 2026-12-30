// swift-tools-version:5.9
// The notch shell: a click-through overlay that shows @limnos/notch's page over the MacBook notch.
// Builds with the Command Line Tools alone: `swift build -c release` (or `npm run build:notch`).
import PackageDescription

let package = Package(
  name: "LimnosNotch",
  platforms: [.macOS(.v12)],
  products: [
    .executable(name: "limnos-notch", targets: ["LimnosNotch"]),
  ],
  targets: [
    .executableTarget(
      name: "LimnosNotch",
      path: "Sources/LimnosNotch",
      linkerSettings: [.linkedFramework("AppKit"), .linkedFramework("WebKit")]
    ),
  ]
)
