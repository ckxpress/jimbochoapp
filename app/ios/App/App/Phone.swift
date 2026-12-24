import Capacitor
import Photos
import UIKit
import Vision
import WebKit

/// What the site cannot do for itself inside a web view. Called from www/app.js.
@objc(Phone)
class Phone: CAPPlugin, CAPBridgedPlugin {
    let identifier = "Phone"
    let jsName = "Phone"
    let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "ready", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "bars", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "barcodes", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "save", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "retry", returnType: CAPPluginReturnPromise)
    ]

    private static let site = "https://justbooks.store"

    private var main: MainViewController? { (bridge?.viewController as? SiteViewController)?.main }

    /// The page last asked for, which the offline page tries again.
    private var wanted = URL(string: site)!

    /// Before the first page is loaded, so that the page never runs without it.
    override func load() {
        guard let file = Bundle.main.url(forResource: "app", withExtension: "js", subdirectory: "public"),
              let script = try? String(contentsOf: file, encoding: .utf8) else {
            fatalError("public/app.js is missing: run npm run sync")
        }
        webView?.configuration.userContentController.addUserScript(WKUserScript(
            source: "if (location.origin === '\(Phone.site)') {\n\(script)\n}",
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true
        ))
        for name in [Notification.Name.capacitorOpenURL, .capacitorOpenUniversalLink] {
            NotificationCenter.default.addObserver(self, selector: #selector(open(_:)), name: name, object: nil)
        }
    }

    /// A link to the site, or one of the app's own (appLink in site/market.js),
    /// which any other app or page could make: only its path and query count.
    @objc private func open(_ note: Notification) {
        guard let url = (note.object as? [String: Any])?["url"] as? URL,
              var link = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return }
        if link.scheme == Bundle.main.bundleIdentifier {
            link.scheme = "https"
            link.host = "justbooks.store"
        }
        guard let page = link.url, Phone.isSite(page) else { return }
        webView?.load(URLRequest(url: page))
    }

    private static func isSite(_ url: URL) -> Bool {
        url.scheme == "https" && url.host == "justbooks.store" && url.port == nil && url.user == nil
    }

    override func shouldOverrideLoad(_ action: WKNavigationAction) -> NSNumber? {
        if action.targetFrame?.isMainFrame == true, let url = action.request.url {
            if Phone.isSite(url) { wanted = url } else if url == bridge?.config.errorPathURL { offline() }
        }
        return nil // Capacitor decides
    }

    /// app.js runs only on the site itself, so what it does is done here.
    private func offline() {
        main?.dark = main?.traitCollection.userInterfaceStyle == .dark
        main?.endLaunch()
    }

    @objc func retry(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            self.webView?.load(URLRequest(url: self.wanted))
            call.resolve()
        }
    }

    @objc func ready(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            self.main?.endLaunch()
            call.resolve()
        }
    }

    /// Colors the strip behind the clock like the page.
    @objc func bars(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            self.main?.dark = call.getBool("dark", false)
            call.resolve()
        }
    }

    /// EAN-13 barcodes in a photo, read on the phone: the photo is not sent anywhere.
    @objc func barcodes(_ call: CAPPluginCall) {
        guard let photo = Data(base64Encoded: call.getString("image", "")) else {
            call.reject("not an image")
            return
        }
        let request = VNDetectBarcodesRequest()
        request.symbologies = [.ean13]
        #if targetEnvironment(simulator)
        request.revision = VNDetectBarcodesRequestRevision1 // later ones need a real phone's chip
        #endif
        do {
            try VNImageRequestHandler(data: photo).perform([request])
            // One barcode can be found several times over.
            call.resolve(["codes": Array(Set((request.results ?? []).compactMap(\.payloadStringValue)))])
        } catch {
            call.reject(error.localizedDescription, nil, error)
        }
    }

    /// Pictures go to the photo album; for anything else the reader picks a folder.
    @objc func save(_ call: CAPPluginCall) {
        guard let data = Data(base64Encoded: call.getString("data", "")) else {
            call.reject("not a file")
            return
        }
        if call.getString("type", "").hasPrefix("image/") { savePicture(data, call) } else { saveFile(data, call) }
    }

    private func savePicture(_ data: Data, _ call: CAPPluginCall) {
        // The FPS code is drawn as a GIF, which some bank apps pass over.
        guard let png = UIImage(data: data)?.pngData() else {
            call.reject("not an image")
            return
        }
        PHPhotoLibrary.requestAuthorization(for: .addOnly) { status in
            guard status == .authorized || status == .limited else {
                call.reject("請在「設定」>「義守書店」容許加入相片。")
                return
            }
            PHPhotoLibrary.shared().performChanges {
                PHAssetCreationRequest.forAsset().addResource(with: .photo, data: png, options: nil)
            } completionHandler: { saved, error in
                guard saved else {
                    call.reject(error?.localizedDescription ?? "the album refused the picture")
                    return
                }
                DispatchQueue.main.async { self.say("已儲存到相簿") }
                call.resolve()
            }
        }
    }

    private func saveFile(_ data: Data, _ call: CAPPluginCall) {
        let name = (call.getString("name", "justbooks") as NSString).lastPathComponent
        let file = FileManager.default.temporaryDirectory.appendingPathComponent(name)
        do {
            try data.write(to: file)
        } catch {
            call.reject(error.localizedDescription, nil, error)
            return
        }
        DispatchQueue.main.async {
            self.main?.present(UIDocumentPickerViewController(forExporting: [file], asCopy: true), animated: true)
            call.resolve()
        }
    }

    private func say(_ words: String) {
        let note = UIAlertController(title: nil, message: words, preferredStyle: .alert)
        main?.present(note, animated: true)
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { note.dismiss(animated: true) }
    }
}
