import Capacitor
import WebKit
import XCTest
@testable import App

/// Runs inside the app, on a simulator, and checks what the app adds to the
/// site. It only reads justbooks.store: nothing is sent.
@MainActor
final class PhoneTests: XCTestCase {
    private var main: MainViewController {
        let scene = UIApplication.shared.connectedScenes.first as? UIWindowScene
        return scene!.windows.compactMap { $0.rootViewController as? MainViewController }.first!
    }

    private var web: WKWebView { (main.children.first as! SiteViewController).webView! }

    private func page(_ script: String) async throws -> Any? {
        try await web.callAsyncJavaScript(script, contentWorld: .page)
    }

    /// Waits for an expression in the page to be true.
    private func until(_ expression: String, _ seconds: Double = 60, line: UInt = #line) async throws {
        let end = Date().addingTimeInterval(seconds)
        while Date() < end {
            if try await (try? page("return !!(\(expression))")) as? Bool == true { return }
            try await Task.sleep(for: .milliseconds(500))
        }
        let at = web.url?.absoluteString ?? "no page"
        XCTFail("still not true at \(at): \(expression)", line: line)
    }

    private func shot(_ name: String) async throws {
        try await Task.sleep(for: .seconds(1))
        guard let folder = ProcessInfo.processInfo.environment["SHOTS"] else { return }
        let window = main.view.window!
        let image = UIGraphicsImageRenderer(bounds: window.bounds).image { _ in
            window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
        }
        try image.pngData()!.write(to: URL(fileURLWithPath: folder).appendingPathComponent(name + ".png"))
    }

    private func openLink(_ link: String) {
        SceneDelegateProxy.shared.handle(openURL: URL(string: link)!)
    }

    private let books = "location.host === 'justbooks.store' && document.querySelectorAll('#grid a').length > 3"
    private let splashOver = "!document.documentElement.classList.contains('splash')"

    func test1TheSiteOpensAsAnInstalledApp() async throws {
        try await until("document.documentElement.classList.contains('splash')", 30)
        try await shot("1-launch")
        try await until(books)
        try await until(splashOver)
        try await shot("2-home")
        let installed = try await page("""
            return matchMedia('(display-mode: standalone)').matches && navigator.standalone &&
              sessionStorage.getItem('splashed') === '1' &&
              matchMedia('(min-width: 1px)').matches && !matchMedia('(min-width: 9999px)').matches
            """) as? Bool
        XCTAssertEqual(installed, true)
        let offlineUse = try await page("return 'serviceWorker' in navigator") as? Bool
        XCTAssertEqual(offlineUse, true, "the site cannot keep itself for use without a connection")
        XCTAssertEqual(main.dark, main.traitCollection.userInterfaceStyle == .dark)
        XCTAssertEqual(web.convert(web.bounds, to: nil).minY, main.view.safeAreaInsets.top, "the page is not below the clock")
    }

    func test2ABarcodeIsRead() async throws {
        try await until(books)
        let code = try await page("""
            // 9786267792230 drawn as bars.
            const L = ['0001101','0011001','0010011','0111101','0100011','0110001','0101111','0111011','0110111','0001011'];
            const flip = (s) => s.replace(/./g, (c) => 1 - c), back = (s) => [...s].reverse().join('');
            const d = [...'9786267792230'].map(Number), side = 'LGGLGL'; // for a first digit of 9
            const bits = '101' + d.slice(1, 7).map((n, i) => side[i] === 'L' ? L[n] : back(flip(L[n]))).join('') + '01010' + d.slice(7).map((n) => flip(L[n])).join('') + '101';
            const c = document.createElement('canvas'); c.width = 700; c.height = 500;
            const x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, 700, 500); x.fillStyle = '#000';
            [...bits].forEach((b, i) => { if (b === '1') x.fillRect(100 + i * 5, 120, 5, 240); });
            return (await new BarcodeDetector({ formats: ['ean_13'] }).detect(c)).map((f) => f.rawValue).join();
            """) as? String
        XCTAssertEqual(code, "9786267792230")
    }

    /// The workflow has already allowed the app to add to the album.
    func test3FilesAreSaved() async throws {
        try await until(books)
        _ = try await page("""
            const a = document.createElement('a'); a.download = 'test-code.gif';
            a.href = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==';
            document.body.append(a); a.click(); a.remove();
            """)
        try await presented { ($0 as? UIAlertController)?.message == "已儲存到相簿" }
        try await presented { $0 == nil }
        _ = try await page("""
            const b = document.createElement('a'); b.download = 'test-shelf.json';
            b.href = URL.createObjectURL(new Blob(['{"owned":[]}'], { type: 'application/json' })); b.click();
            """)
        try await presented { $0 is UIDocumentPickerViewController }
        main.dismiss(animated: false)
    }

    private func presented(line: UInt = #line, _ expected: (UIViewController?) -> Bool) async throws {
        for _ in 0..<60 {
            if expected(main.presentedViewController) { return }
            try await Task.sleep(for: .milliseconds(250))
        }
        let shown = main.presentedViewController
        XCTFail("on screen: \(String(describing: shown)) \((shown as? UIAlertController)?.message ?? "")", line: line)
    }

    func test4LinksOpenInTheApp() async throws {
        openLink("https://justbooks.store/isbn/9786267792230")
        try await until("location.pathname.startsWith('/isbn/') && document.title")
        try await until(splashOver)
        try await shot("3-book")

        // A made-up code: the page asks for the email address before it uses it.
        openLink("store.justbooks.app://open/?mode=signIn&oobCode=not-a-real-code")
        try await until("location.hash === '#/signin-confirm'")
        try await shot("4-sign-in-link")

        openLink("https://example.com/")
        openLink("store.justbooks.app://user@example.com:1/")
        try await Task.sleep(for: .seconds(2))
        XCTAssertEqual(web.url?.host, "justbooks.store")
    }

    /// Two links at once: the one that gives way is not a lost connection.
    func test5ALinkThatReplacesAnotherIsNotAnError() async throws {
        openLink("https://justbooks.store/")
        openLink("https://justbooks.store/isbn/9786267792230")
        try await Task.sleep(for: .seconds(5))
        try await until("location.pathname.startsWith('/isbn/')")
    }

    func test6WithoutAConnection() async throws {
        let block = #"[{"trigger":{"url-filter":"justbooks\\.store","resource-type":["document"]},"action":{"type":"block"}}]"#
        let rules = try await WKContentRuleListStore.default().compileContentRuleList(forIdentifier: "offline", encodedContentRuleList: block)
        let content = web.configuration.userContentController
        content.add(rules!)
        openLink("store.justbooks.app://open/?mode=signIn&oobCode=not-a-real-code")
        try await until("location.pathname === '/offline.html' && document.body.innerText.includes('再試一次')", 30)
        try await shot("5-offline")
        content.removeAllContentRuleLists()
        _ = try await page("document.querySelector('button').click()")
        try await until("location.hash === '#/signin-confirm'")
    }
}
