import AppKit
import WebKit

final class AppDelegate: NSObject, NSApplicationDelegate, WKUIDelegate, WKNavigationDelegate {
    private var window: NSWindow!
    private var webView: WKWebView!
    private var statusItem: NSStatusItem!
    private let dashboardURL = URL(string: "http://127.0.0.1:18770/")!

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.regular)
        installMenus()
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        statusItem.button?.image = NSImage(systemSymbolName: "clock.badge.checkmark", accessibilityDescription: "jobd")
        statusItem.button?.toolTip = "jobd — ジョブ管理"
        let statusMenu = NSMenu()
        statusMenu.addItem(item("jobdを開く", #selector(showWindow), ""))
        statusMenu.addItem(item("再読み込み", #selector(reload), ""))
        statusMenu.addItem(.separator())
        statusMenu.addItem(item("jobdアプリを終了", #selector(quit), ""))
        statusItem.menu = statusMenu

        webView = WKWebView(frame: .zero)
        webView.uiDelegate = self
        webView.navigationDelegate = self
        window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1200, height: 820),
                          styleMask: [.titled, .closable, .miniaturizable, .resizable],
                          backing: .buffered, defer: false)
        window.title = "jobd"
        window.minSize = NSSize(width: 800, height: 600)
        window.isReleasedWhenClosed = false
        window.contentView = webView
        window.setFrameAutosaveName("jobd-dashboard")
        window.center()
        webView.load(URLRequest(url: dashboardURL))
        showWindow()
    }

    private func item(_ title: String, _ action: Selector, _ key: String) -> NSMenuItem {
        let result = NSMenuItem(title: title, action: action, keyEquivalent: key)
        result.target = self
        return result
    }

    private func installMenus() {
        let menu = NSMenu()
        let application = NSMenuItem()
        menu.addItem(application)
        application.submenu = NSMenu(title: "jobd")
        application.submenu?.addItem(item("jobdについて", #selector(about), ""))
        application.submenu?.addItem(.separator())
        application.submenu?.addItem(item("jobdアプリを終了", #selector(quit), "q"))
        let file = NSMenuItem()
        menu.addItem(file)
        file.submenu = NSMenu(title: "ファイル")
        file.submenu?.addItem(item("閉じる", #selector(closeWindow), "w"))
        let edit = NSMenuItem()
        menu.addItem(edit)
        edit.submenu = NSMenu(title: "編集")
        for (title, action, key) in [("取り消す", "undo:", "z"), ("切り取り", "cut:", "x"), ("コピー", "copy:", "c"), ("貼り付け", "paste:", "v"), ("すべて選択", "selectAll:", "a")] {
            edit.submenu?.addItem(NSMenuItem(title: title, action: Selector(action), keyEquivalent: key))
        }
        let view = NSMenuItem()
        menu.addItem(view)
        view.submenu = NSMenu(title: "表示")
        view.submenu?.addItem(item("ダッシュボードを開く", #selector(showWindow), "0"))
        view.submenu?.addItem(item("再読み込み", #selector(reload), "r"))
        NSApp.mainMenu = menu
    }

    @objc private func showWindow() {
        window?.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }
    @objc private func closeWindow() {
        window.performClose(nil)
    }
    @objc private func reload() { webView.load(URLRequest(url: dashboardURL)) }
    @objc private func quit() { NSApp.terminate(nil) }
    @objc private func about() {
        NSApp.orderFrontStandardAboutPanel(options: [.applicationName: "jobd", .applicationVersion: "0.1.0", .credits: NSAttributedString(string: "定期ジョブと常駐サービスを管理します。\nアプリを終了してもjobd daemonは動作を続けます。")])
    }
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        showWindow()
        return true
    }
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = navigationAction.request.url else { decisionHandler(.cancel); return }
        if url.scheme == "about" || (url.scheme == dashboardURL.scheme && url.host == dashboardURL.host && url.port == dashboardURL.port) {
            decisionHandler(.allow)
        } else {
            if ["http", "https"].contains(url.scheme ?? "") { NSWorkspace.shared.open(url) }
            decisionHandler(.cancel)
        }
    }
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = navigationAction.request.url, ["http", "https"].contains(url.scheme ?? "") { NSWorkspace.shared.open(url) }
        return nil
    }
    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
        let alert = NSAlert()
        alert.messageText = message
        alert.addButton(withTitle: "OK")
        alert.beginSheetModal(for: window) { _ in completionHandler() }
    }
    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        let alert = NSAlert()
        alert.messageText = message
        alert.addButton(withTitle: "続ける")
        alert.addButton(withTitle: "キャンセル")
        alert.beginSheetModal(for: window) { response in completionHandler(response == .alertFirstButtonReturn) }
    }
    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        let html = "<html lang='ja'><meta charset='utf-8'><body style='font:16px -apple-system;padding:48px'><h1>jobdに接続できません</h1><p>jobd daemonの起動状態を確認して、表示メニューから再読み込みしてください。</p></body></html>"
        webView.loadHTMLString(html, baseURL: dashboardURL)
    }
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.run()
