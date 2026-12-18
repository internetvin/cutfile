// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "Cutfile",
    platforms: [.macOS(.v14)],
    products: [
        .library(name: "Cutfile", targets: ["Cutfile"]),
        .executable(name: "cutfile-cli", targets: ["CutfileCLI"]),
        .executable(name: "cutfile-html-render", targets: ["CutfileHTMLRender"]),
    ],
    targets: [
        .target(
            name: "Cutfile",
            path: "Sources/Cutfile",
            linkerSettings: [
                .linkedLibrary("sqlite3"),
                .linkedFramework("CoreMedia"),
            ]
        ),
        .executableTarget(
            name: "CutfileCLI",
            dependencies: ["Cutfile"],
            path: "Sources/CutfileCLI"
        ),
        .executableTarget(
            name: "CutfileHTMLRender",
            dependencies: ["Cutfile"],
            path: "Sources/CutfileHTMLRender",
            linkerSettings: [
                .linkedFramework("AppKit"),
                .linkedFramework("WebKit"),
            ]
        ),
        .testTarget(
            name: "CutfileTests",
            dependencies: ["Cutfile"],
            path: "Tests/CutfileTests"
        ),
    ]
)
