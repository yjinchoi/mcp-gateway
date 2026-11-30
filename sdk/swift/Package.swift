// swift-tools-version:5.9
import PackageDescription

let package = Package(
    name: "MCPGatewayKit",
    platforms: [.iOS(.v15), .macOS(.v12), .tvOS(.v15), .watchOS(.v8), .visionOS(.v1)],
    products: [
        .library(name: "MCPGatewayKit", targets: ["MCPGatewayKit"]),
        .executable(name: "mcp-gateway-demo", targets: ["MCPGatewayDemo"]),
    ],
    targets: [
        .target(name: "MCPGatewayKit"),
        .executableTarget(name: "MCPGatewayDemo", dependencies: ["MCPGatewayKit"]),
        .testTarget(name: "MCPGatewayKitTests", dependencies: ["MCPGatewayKit"]),
    ]
)
