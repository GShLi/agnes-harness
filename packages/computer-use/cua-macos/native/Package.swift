// swift-tools-version: 5.10
import PackageDescription
let package = Package(
    name: "AGHComputerUse", platforms: [.macOS(.v14)],
    targets: [
        .target(name: "Transfer", path: "Transport"),
        .target(name: "DesktopRuntime", dependencies: ["Transfer"], path: "Sources", exclude: ["AGHComputerUse"]),
        .executableTarget(name: "AGHComputerUse", dependencies: ["DesktopRuntime"]),
        .testTarget(name: "DesktopRuntimeTests", dependencies: ["DesktopRuntime"], path: "Tests")
    ]
)
