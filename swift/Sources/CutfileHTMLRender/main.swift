#if os(macOS)
import AppKit
import Foundation
import WebKit

/// Deterministic, zero-network offscreen WebKit renderer for Cutfile `code` (HTML/Canvas) nodes.
/// Steps exact rational frame timestamps into `window.renderFrame(t, duration, params)`
/// and emits transparent RGBA PNG frames (`frame_000000.png ...`).
@MainActor
final class HTMLFrameRenderer: NSObject, WKNavigationDelegate {
    private let webView: WKWebView
    private let width: Int
    private let height: Int
    private let fpsNum: Double
    private let fpsDen: Double
    private let totalFrames: Int
    private let durationSec: Double
    private let paramsJSON: String
    private let outDir: URL
    private var currentFrame = 0

    init(
        html: String,
        paramsJSON: String,
        outDir: URL,
        width: Int,
        height: Int,
        fpsNum: Double,
        fpsDen: Double,
        totalFrames: Int,
        durationSec: Double
    ) {
        self.width = width
        self.height = height
        self.fpsNum = fpsNum
        self.fpsDen = fpsDen
        self.totalFrames = totalFrames
        self.durationSec = durationSec
        self.paramsJSON = paramsJSON
        self.outDir = outDir

        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        // Deterministic sandbox: block network fetches and freeze clock until frame step
        let sandboxScript = WKUserScript(
            source: """
            window.__cutfileNowMs = 0;
            Date.now = () => window.__cutfileNowMs;
            performance.now = () => window.__cutfileNowMs;
            window.fetch = () => Promise.reject(new Error('Cutfile sandbox: network disabled'));
            """,
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true
        )
        config.userContentController.addUserScript(sandboxScript)

        let rect = NSRect(x: 0, y: 0, width: width, height: height)
        self.webView = WKWebView(frame: rect, configuration: config)
        self.webView.setValue(false, forKey: "drawsBackground")

        super.init()
        self.webView.navigationDelegate = self
        self.webView.loadHTMLString(html, baseURL: nil)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        stepNextFrame()
    }

    private func stepNextFrame() {
        if currentFrame >= totalFrames {
            NSApp.terminate(nil)
            return
        }

        let t = Double(currentFrame) * fpsDen / fpsNum
        let nowMs = t * 1000.0
        let js = """
        window.__cutfileNowMs = \(nowMs);
        if (typeof window.renderFrame === 'function') {
            window.renderFrame(\(t), \(durationSec), \(paramsJSON));
        }
        true;
        """

        webView.evaluateJavaScript(js) { [weak self] _, error in
            guard let self else { return }
            if let error {
                fputs("JS error at frame \(self.currentFrame): \(error.localizedDescription)\n", stderr)
                exit(1)
            }

            let snapConfig = WKSnapshotConfiguration()
            snapConfig.rect = CGRect(x: 0, y: 0, width: self.width, height: self.height)
            snapConfig.snapshotWidth = NSNumber(value: self.width)

            self.webView.takeSnapshot(with: snapConfig) { image, snapErr in
                if let snapErr {
                    fputs("Snapshot error at frame \(self.currentFrame): \(snapErr.localizedDescription)\n", stderr)
                    exit(1)
                }
                guard let image,
                      let cgImage = image.cgImage(forProposedRect: nil, context: nil, hints: nil) else {
                    fputs("Failed to capture CGImage at frame \(self.currentFrame)\n", stderr)
                    exit(1)
                }

                // Force exact target pixel dimensions (avoid Retina 2x scaling surprises)
                let rep = NSBitmapImageRep(
                    bitmapDataPlanes: nil,
                    pixelsWide: self.width,
                    pixelsHigh: self.height,
                    bitsPerSample: 8,
                    samplesPerPixel: 4,
                    hasAlpha: true,
                    isPlanar: false,
                    colorSpaceName: .deviceRGB,
                    bytesPerRow: 0,
                    bitsPerPixel: 0
                )!
                NSGraphicsContext.saveGraphicsState()
                NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
                NSGraphicsContext.current?.imageInterpolation = .high
                let ctx = NSGraphicsContext.current!.cgContext
                ctx.clear(CGRect(x: 0, y: 0, width: self.width, height: self.height))
                ctx.draw(cgImage, in: CGRect(x: 0, y: 0, width: self.width, height: self.height))
                NSGraphicsContext.restoreGraphicsState()

                guard let png = rep.representation(using: .png, properties: [:]) else {
                    fputs("PNG encoding failed at frame \(self.currentFrame)\n", stderr)
                    exit(1)
                }

                let fileURL = self.outDir.appendingPathComponent(String(format: "frame_%06d.png", self.currentFrame))
                do {
                    try png.write(to: fileURL)
                } catch {
                    fputs("Write error: \(error.localizedDescription)\n", stderr)
                    exit(1)
                }

                self.currentFrame += 1
                self.stepNextFrame()
            }
        }
    }
}

@main
struct CutfileHTMLRenderMain {
    @MainActor
    static func main() {
        var htmlPath = ""
        var paramsPath = ""
        var outDirPath = ""
        var width = 1280
        var height = 720
        var fpsNum = 24000.0
        var fpsDen = 1001.0
        var frames = 24
        var durationNum = 1.0
        var durationDen = 1.0

        let args = Array(CommandLine.arguments.dropFirst())
        var i = 0
        while i + 1 < args.count {
            switch args[i] {
            case "--html": htmlPath = args[i + 1]
            case "--params": paramsPath = args[i + 1]
            case "--out-dir": outDirPath = args[i + 1]
            case "--width": width = Int(args[i + 1]) ?? width
            case "--height": height = Int(args[i + 1]) ?? height
            case "--fps-num": fpsNum = Double(args[i + 1]) ?? fpsNum
            case "--fps-den": fpsDen = Double(args[i + 1]) ?? fpsDen
            case "--frames": frames = Int(args[i + 1]) ?? frames
            case "--duration-num": durationNum = Double(args[i + 1]) ?? durationNum
            case "--duration-den": durationDen = Double(args[i + 1]) ?? durationDen
            default: break
            }
            i += 2
        }

        guard !htmlPath.isEmpty, !outDirPath.isEmpty else {
            fputs("Usage: cutfile-html-render --html <path> --out-dir <dir> [--params <json>] ...\n", stderr)
            exit(1)
        }

        let html = (try? String(contentsOfFile: htmlPath, encoding: .utf8)) ?? ""
        let paramsJSON = paramsPath.isEmpty ? "{}" : ((try? String(contentsOfFile: paramsPath, encoding: .utf8)) ?? "{}")
        let outDir = URL(fileURLWithPath: outDirPath, isDirectory: true)
        try? FileManager.default.createDirectory(at: outDir, withIntermediateDirectories: true)

        let app = NSApplication.shared
        app.setActivationPolicy(.prohibited)
        let renderer = HTMLFrameRenderer(
            html: html,
            paramsJSON: paramsJSON,
            outDir: outDir,
            width: width,
            height: height,
            fpsNum: fpsNum,
            fpsDen: fpsDen,
            totalFrames: frames,
            durationSec: durationNum / durationDen
        )
        withExtendedLifetime(renderer) {
            app.run()
        }
    }
}
#else
import Foundation

@main
struct CutfileHTMLRenderMain {
    static func main() {
        fputs("cutfile-html-render is only supported on macOS.\n", stderr)
        exit(1)
    }
}
#endif
