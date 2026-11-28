// DUO.app – an own window for DUO. Starts the server (start.command), shows it and stops it on quit.
// Build: ./macos/build.sh

import Cocoa
import UserNotifications
import WebKit

let env = ProcessInfo.processInfo.environment
let port = Int(env["DUO_PORT"] ?? "") ?? 4545
let base = URL(string: "http://127.0.0.1:\(port)/")!
let slovak = Locale.preferredLanguages.first?.hasPrefix("sk") ?? false
func t(_ sk: String, _ en: String) -> String { slovak ? sk : en }

final class AppDelegate: NSObject, NSApplicationDelegate, WKUIDelegate, WKNavigationDelegate, WKScriptMessageHandler, UNUserNotificationCenterDelegate {
    var window: NSWindow!
    var web: WKWebView!
    var server: Process? // only the server started by this app
    var output = ""
    var signals: [DispatchSourceSignal] = []

    func applicationDidFinishLaunching(_ notification: Notification) {
        buildMenu()
        buildWindow()
        UNUserNotificationCenter.current().delegate = self
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound]) { _, _ in }
        // Quitting by a signal (e.g. on logout) must stop the server too.
        for number in [SIGTERM, SIGINT] {
            signal(number, SIG_IGN)
            let source = DispatchSource.makeSignalSource(signal: number, queue: .main)
            source.setEventHandler { NSApp.terminate(nil) }
            source.resume()
            signals.append(source)
        }
        // If DUO is already running (e.g. from Terminal), just connect to it.
        checkServer { running in
            if running { self.load() } else { self.startServer() }
        }
    }

    // Closing the window does not quit the app, so a working agent is not stopped. Cmd+Q quits it.
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows: Bool) -> Bool {
        window.makeKeyAndOrderFront(nil)
        return true
    }

    func applicationWillTerminate(_ notification: Notification) {
        guard let process = server, process.isRunning else { return }
        process.terminate() // on SIGTERM the server stops the agents and saves the chat
        process.waitUntilExit()
    }

    // MARK: - Server

    func checkServer(_ done: @escaping (Bool) -> Void) {
        var request = URLRequest(url: base.appendingPathComponent("api/state"))
        request.timeoutInterval = 1
        request.cachePolicy = .reloadIgnoringLocalCacheData
        URLSession.shared.dataTask(with: request) { data, _, _ in
            let json = data.flatMap { try? JSONSerialization.jsonObject(with: $0) } as? [String: Any]
            DispatchQueue.main.async { done(json?["messages"] != nil) }
        }.resume()
    }

    func startServer() {
        let dir = Bundle.main.object(forInfoDictionaryKey: "DUOPath") as? String ?? ""
        let script = dir + "/start.command"
        guard FileManager.default.isExecutableFile(atPath: script) else {
            return fail(t("Priečinok DUO sa nenašiel:\n\(dir)\n\nAk si ho presunul, spusti znova macos/build.sh.",
                          "The DUO folder was not found:\n\(dir)\n\nIf you moved it, run macos/build.sh again."))
        }
        let process = Process()
        // A login shell gives the server the same PATH as in Terminal (node, claude, codex).
        process.executableURL = URL(fileURLWithPath: "/bin/zsh")
        process.arguments = ["-ilc", "exec \"$0\"", script]
        var environment = env
        environment["DUO_NO_OPEN"] = "1"
        process.environment = environment
        let pipe = Pipe()
        process.standardInput = FileHandle.nullDevice
        process.standardOutput = pipe
        process.standardError = pipe
        pipe.fileHandleForReading.readabilityHandler = { handle in
            let data = handle.availableData
            if data.isEmpty { handle.readabilityHandler = nil; return }
            let text = String(decoding: data, as: UTF8.self)
            DispatchQueue.main.async { self.output = String((self.output + text).suffix(2000)) }
        }
        do { try process.run() } catch { return fail(error.localizedDescription) }
        server = process
        waitForServer(attempt: 0)
    }

    func waitForServer(attempt: Int) {
        checkServer { running in
            if running { return self.load() }
            if self.server?.isRunning != true || attempt > 100 {
                // A short wait so the error output can be read.
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) {
                    self.fail(t("Server DUO sa nespustil.", "The DUO server did not start.") + "\n\n" + self.output)
                }
                return
            }
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) { self.waitForServer(attempt: attempt + 1) }
        }
    }

    func load() { web.load(URLRequest(url: base)) }
    @objc func reload() { load() }

    func fail(_ message: String) {
        let alert = NSAlert()
        alert.messageText = "DUO"
        alert.informativeText = message
        alert.runModal()
        NSApp.terminate(nil)
    }

    // MARK: - Window

    func buildWindow() {
        let config = WKWebViewConfiguration()
        // The window title bar follows the light or dark mode of the page.
        config.userContentController.add(self, name: "theme")
        config.userContentController.add(self, name: "notify")
        config.userContentController.addUserScript(WKUserScript(
            source: """
            const send = () => webkit.messageHandlers.theme.postMessage(document.documentElement.dataset.theme || 'light');
            new MutationObserver(send).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
            send();
            """,
            injectionTime: .atDocumentEnd, forMainFrameOnly: true))
        web = WKWebView(frame: .zero, configuration: config)
        web.uiDelegate = self
        web.navigationDelegate = self

        window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1200, height: 820),
                          styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
        window.title = "DUO"
        window.contentMinSize = NSSize(width: 390, height: 500)
        window.isReleasedWhenClosed = false
        window.contentView = web
        window.center()
        window.setFrameAutosaveName("main")
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        if message.name == "notify" { return notify(message.body) }
        window.appearance = NSAppearance(named: message.body as? String == "dark" ? .darkAqua : .aqua)
    }

    // Notification when an agent finishes or waits – only if the user is looking elsewhere.
    func notify(_ body: Any) {
        guard !NSApp.isActive, let data = body as? [String: String] else { return }
        let content = UNMutableNotificationContent()
        content.title = data["title"] ?? "DUO"
        content.body = data["body"] ?? ""
        content.sound = .default
        UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: "duo", content: content, trigger: nil))
    }

    // Clicking a notification opens the DUO window.
    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
                                withCompletionHandler done: @escaping () -> Void) {
        DispatchQueue.main.async {
            NSApp.activate(ignoringOtherApps: true)
            self.window.makeKeyAndOrderFront(nil)
        }
        done()
    }

    // Confirmations from the page (deleting a chat, leaving while an agent works).
    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        let alert = NSAlert()
        alert.messageText = message
        alert.addButton(withTitle: "OK")
        alert.addButton(withTitle: t("Zrušiť", "Cancel"))
        alert.beginSheetModal(for: window) { completionHandler($0 == .alertFirstButtonReturn) }
    }

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
        let alert = NSAlert()
        alert.messageText = message
        alert.beginSheetModal(for: window) { _ in completionHandler() }
    }

    // Links to a new window and foreign pages open in the browser.
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = action.request.url, ["http", "https"].contains(url.scheme) { NSWorkspace.shared.open(url) }
        return nil
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        if action.navigationType == .linkActivated, action.targetFrame != nil, let url = action.request.url, url.host != base.host {
            NSWorkspace.shared.open(url)
            return decisionHandler(.cancel)
        }
        decisionHandler(.allow)
    }

    // MARK: - Menu (without it Cmd+C, Cmd+V and Cmd+Q would not work)

    func buildMenu() {
        let bar = NSMenu()
        func menu(_ title: String, _ items: [NSMenuItem]) {
            let holder = NSMenuItem()
            let sub = NSMenu(title: title)
            items.forEach { sub.addItem($0) }
            holder.submenu = sub
            bar.addItem(holder)
        }
        func item(_ title: String, _ action: Selector, _ key: String, _ mods: NSEvent.ModifierFlags = .command) -> NSMenuItem {
            let entry = NSMenuItem(title: title, action: action, keyEquivalent: key)
            entry.keyEquivalentModifierMask = mods
            return entry
        }
        menu("DUO", [
            item(t("Skryť DUO", "Hide DUO"), #selector(NSApplication.hide(_:)), "h"),
            .separator(),
            item(t("Ukončiť DUO", "Quit DUO"), #selector(NSApplication.terminate(_:)), "q"),
        ])
        menu(t("Úpravy", "Edit"), [
            item(t("Späť", "Undo"), Selector(("undo:")), "z"),
            item(t("Znova", "Redo"), Selector(("redo:")), "z", [.command, .shift]),
            .separator(),
            item(t("Vystrihnúť", "Cut"), #selector(NSText.cut(_:)), "x"),
            item(t("Kopírovať", "Copy"), #selector(NSText.copy(_:)), "c"),
            item(t("Vložiť", "Paste"), #selector(NSText.paste(_:)), "v"),
            item(t("Vybrať všetko", "Select All"), #selector(NSText.selectAll(_:)), "a"),
        ])
        menu(t("Zobraziť", "View"), [item(t("Obnoviť", "Reload"), #selector(reload), "r")])
        menu(t("Okno", "Window"), [
            item(t("Minimalizovať", "Minimize"), #selector(NSWindow.performMiniaturize(_:)), "m"),
            item(t("Zavrieť okno", "Close Window"), #selector(NSWindow.performClose(_:)), "w"),
        ])
        NSApp.mainMenu = bar
    }
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
