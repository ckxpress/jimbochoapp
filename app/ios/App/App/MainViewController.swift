import Capacitor
import UIKit
import WebKit

/// The one screen: justbooks.store below the clock, as in the app the site
/// installs from Safari, with the launch screen over it until it has drawn.
class MainViewController: UIViewController {
    private let site = SiteViewController()
    private var launch: UIView?

    /// As the page is now. The launch screen is dark in either theme.
    var dark = true {
        didSet {
            paint()
            setNeedsStatusBarAppearanceUpdate()
        }
    }

    override var preferredStatusBarStyle: UIStatusBarStyle { dark ? .lightContent : .darkContent }

    override func viewDidLoad() {
        super.viewDidLoad()
        site.main = self
        addChild(site)
        fill(with: site.view, from: view.safeAreaLayoutGuide.topAnchor)
        site.didMove(toParent: self)

        // The very screen iOS shows before the app has started. The page draws it
        // too (#splash in site/index.html), and its sizes are that stylesheet's:
        // change one and the words jump at the handover.
        if let screen = UIStoryboard(name: "LaunchScreen", bundle: nil).instantiateInitialViewController()?.view {
            fill(with: screen, from: view.topAnchor)
            launch = screen
        }
        paint()
        // A page that never gets as far as saying so must not leave it up.
        DispatchQueue.main.asyncAfter(deadline: .now() + 10) { [weak self] in self?.endLaunch() }
    }

    /// The page has drawn its own copy of the launch screen.
    func endLaunch() {
        launch?.removeFromSuperview()
        launch = nil
    }

    private func fill(with child: UIView, from top: NSLayoutYAxisAnchor) {
        child.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(child)
        NSLayoutConstraint.activate([
            child.topAnchor.constraint(equalTo: top),
            child.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            child.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            child.trailingAnchor.constraint(equalTo: view.trailingAnchor)
        ])
    }

    private func paint() {
        let color = UIColor(named: dark ? "Ink" : "Paper")
        view.backgroundColor = color
        site.webView?.backgroundColor = color
        site.webView?.scrollView.backgroundColor = color
        site.webView?.underPageBackgroundColor = color
    }
}

/// Capacitor's own screen, with what the app adds to it.
class SiteViewController: CAPBridgeViewController {
    weak var main: MainViewController?
    private var navigation: Navigation?

    override func capacitorDidLoad() {
        guard let web = webView else { return }
        web.allowsBackForwardNavigationGestures = true // an iPhone has no back button
        navigation = Navigation(passingTo: web.navigationDelegate)
        web.navigationDelegate = navigation
        bridge?.registerPluginInstance(Phone())
    }
}

/// Capacitor shows the offline page whenever a page does not arrive, also when
/// that is only because a link has asked for another one meanwhile.
private class Navigation: NSObject, WKNavigationDelegate {
    private let capacitor: WKNavigationDelegate?

    init(passingTo capacitor: WKNavigationDelegate?) {
        self.capacitor = capacitor
    }

    override func responds(to selector: Selector!) -> Bool {
        super.responds(to: selector) || capacitor?.responds(to: selector) == true
    }

    override func forwardingTarget(for selector: Selector!) -> Any? { capacitor }

    func webView(_ web: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        if !replaced(error) { capacitor?.webView?(web, didFail: navigation, withError: error) }
    }

    func webView(_ web: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        if !replaced(error) { capacitor?.webView?(web, didFailProvisionalNavigation: navigation, withError: error) }
    }

    private func replaced(_ error: Error) -> Bool {
        let error = error as NSError
        return error.domain == NSURLErrorDomain && error.code == NSURLErrorCancelled
    }
}
