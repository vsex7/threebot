import AppKit
import Foundation
import UserNotifications
import WebKit

/// An IPv6 host without URL brackets, so `[::1]` and `::1` compare equal.
func unbracketed(_ host: String) -> String {
    host.hasPrefix("[") && host.hasSuffix("]") ? String(host.dropFirst().dropLast()) : host
}

/// The gateway address from THREEBOT_HOME/.env (default ~/.threebot), the file `threebot up` writes.
func gatewayURL() -> URL {
    let environment = ProcessInfo.processInfo.environment
    let home = environment["THREEBOT_HOME"].flatMap { $0.isEmpty ? nil : URL(fileURLWithPath: $0) }
        ?? FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".threebot")
    var settings: [String: String] = [:]
    let text = (try? String(contentsOf: home.appendingPathComponent(".env"), encoding: .utf8)) ?? ""
    for line in text.split(whereSeparator: \.isNewline) {
        let parts = line.split(separator: "=", maxSplits: 1)
        guard parts.count == 2 else { continue }
        let key = parts[0].trimmingCharacters(in: .whitespaces)
        var value = parts[1].trimmingCharacters(in: .whitespaces)
        if value.count >= 2, let first = value.first, first == "\"" || first == "'", value.last == first {
            value = String(value.dropFirst().dropLast())
        }
        settings[key] = value
    }
    let port = settings["PORT"].flatMap { Int($0) }.flatMap { (1...65535).contains($0) ? $0 : nil } ?? 3780
    // A wildcard or loopback listener is reached on 127.0.0.1; a specific address is used as is.
    var host = unbracketed(settings["HOST"] ?? "")
    if ["", "0.0.0.0", "::", "localhost", "127.0.0.1"].contains(host) { host = "127.0.0.1" }
    var components = URLComponents()
    components.scheme = "http"
    components.host = host.contains(":") ? "[\(host)]" : host
    components.port = port
    components.path = "/"
    return components.url ?? URL(string: "http://127.0.0.1:3780/")!
}

/// WebKit in an app view refuses notification permission and has no Push API, so the page's
/// notifications go to macOS through this script. Only Notification and the service worker's
/// showNotification are replaced; nothing else reaches native code.
private let notificationScript = """
(() => {
  const bridge = window.webkit.messageHandlers.threebotNotifications;
  let permission = "__PERMISSION__";
  const shown = new Map();
  const page = Date.now().toString(36);
  let next = 0;
  class NativeNotification extends EventTarget {
    constructor(title, options = {}) {
      super();
      this.title = String(title);
      this.body = String(options.body ?? "");
      this.tag = String(options.tag ?? "");
      this.data = options.data ?? null;
      this.onclick = this.onclose = this.onerror = this.onshow = null;
      this.id = page + "-" + (++next);
      if (permission !== "granted") { setTimeout(() => this.dispatchEvent(new Event("error"))); return; }
      shown.set(this.id, this);
      const url = typeof this.data?.url === "string" ? this.data.url : "";
      bridge.postMessage({ action: "show", id: this.id, title: this.title, body: this.body, tag: this.tag, url });
    }
    static get permission() { return permission; }
    static async requestPermission(callback) {
      permission = await bridge.postMessage({ action: "permission" });
      callback?.(permission);
      return permission;
    }
    close() {
      shown.delete(this.id);
      bridge.postMessage({ action: "close", id: this.id });
    }
    dispatchEvent(event) {
      const handler = this["on" + event.type];
      if (typeof handler === "function") handler.call(this, event);
      return super.dispatchEvent(event);
    }
  }
  Object.defineProperty(window, "Notification", { value: NativeNotification, configurable: true, writable: true });
  if (window.ServiceWorkerRegistration) {
    ServiceWorkerRegistration.prototype.showNotification = async function (title, options) {
      new NativeNotification(title, options).fromWorker = true;
    };
    // The page closes an answered request's notice by tag; these are the ones macOS shows.
    ServiceWorkerRegistration.prototype.getNotifications = async function (filter = {}) {
      return [...shown.values()].filter((notification) => !filter.tag || notification.tag === filter.tag);
    };
  }
  window.__threebotNotifications = {
    // false: the app opens the notification's URL itself, as the service worker would.
    clicked(id) {
      const notification = shown.get(id);
      if (!notification || notification.fromWorker) return false;
      shown.delete(id);
      notification.dispatchEvent(new Event("click"));
      return true;
    },
    setPermission(value) { permission = value; },
  };
})();
"""

private struct ProfileEntry: Decodable {
    let id: String
    let name: String
    let url: String
    let archived: Bool?
}

private struct ProfileDirectory: Decodable {
    let current: String
    let entries: [ProfileEntry]
}

private func deterministicUUID(for key: String) -> UUID {
    var bytes = [UInt8](repeating: 0, count: 16)
    var hash1: UInt64 = 0xcbf29ce484222325
    var hash2: UInt64 = 0x84222325cbf29ce4
    for byte in key.utf8 {
        hash1 = (hash1 ^ UInt64(byte)) &* 0x100000001b3
        hash2 = (hash2 &* 0x100000001b3) ^ UInt64(byte)
    }
    withUnsafeBytes(of: hash1.bigEndian) { ptr in
        for i in 0..<8 { bytes[i] = ptr[i] }
    }
    withUnsafeBytes(of: hash2.bigEndian) { ptr in
        for i in 0..<8 { bytes[8 + i] = ptr[i] }
    }
    bytes[6] = (bytes[6] & 0x0f) | 0x40
    bytes[8] = (bytes[8] & 0x3f) | 0x80
    return UUID(uuid: (
        bytes[0], bytes[1], bytes[2], bytes[3],
        bytes[4], bytes[5], bytes[6], bytes[7],
        bytes[8], bytes[9], bytes[10], bytes[11],
        bytes[12], bytes[13], bytes[14], bytes[15]
    ))
}

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate,
    WKScriptMessageHandlerWithReply, UNUserNotificationCenterDelegate, NSWindowDelegate, NSMenuDelegate {
    private struct ProfileWindow {
        let id: String
        let originURL: URL
        let window: NSWindow
        let webView: WKWebView
    }

    private let gateway = gatewayURL()
    private var notificationPermission = "default"
    // Page notification id -> macOS request identifier. A reused tag replaces the earlier entry.
    private var notificationRequests: [String: String] = [:]
    private var window: NSWindow!
    private var webView: WKWebView!
    private var profilesMenu: NSMenu!
    private var cachedProfiles: [ProfileEntry] = []
    private var isProfilesMenuOpen = false
    private var profilesFetchGeneration = 0
    private var profileWindows: [String: ProfileWindow] = [:]
    private var popupViews: [ObjectIdentifier: WKWebView] = [:]
    private var popupOpeners: [ObjectIdentifier: WKWebView] = [:]
    private var documentWindows: [NSWindow] = []
    private var downloads: [ObjectIdentifier: WKDownload] = [:]
    private var downloadDestinations: [ObjectIdentifier: (temporary: URL, chosen: URL)] = [:]
    private var userNavigation = false
    private var showingLoadError = false

    func applicationDidFinishLaunching(_ notification: Notification) {
        createMenus()
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .default()
        // The Connect Apps popup must start from a user gesture.
        configuration.preferences.javaScriptCanOpenWindowsAutomatically = false
        webView = WKWebView(frame: .zero, configuration: configuration)
        webView.navigationDelegate = self
        webView.uiDelegate = self

        window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 1200, height: 800),
            styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
            backing: .buffered,
            defer: false
        )
        window.title = "Threebot"
        window.titleVisibility = .hidden
        window.titlebarAppearsTransparent = true
        window.titlebarSeparatorStyle = .none
        window.contentMinSize = NSSize(width: 360, height: 480)
        window.collectionBehavior = [.fullScreenPrimary]
        window.isReleasedWhenClosed = false
        window.contentView = webView
        if !window.setFrameUsingName("ThreebotMainWindow") {
            window.center()
        }
        window.setFrameAutosaveName("ThreebotMainWindow")
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        // UserNotifications needs an app bundle; a bare `swift run` binary loads without it.
        guard Bundle.main.bundleIdentifier != nil else {
            webView.load(URLRequest(url: gateway))
            Task { await fetchAndPopulateProfilesMenu() }
            return
        }
        UNUserNotificationCenter.current().delegate = self
        webView.configuration.userContentController.addScriptMessageHandler(self, contentWorld: .page, name: "threebotNotifications")
        Task {
            await refreshNotificationPermission()
            webView.load(URLRequest(url: gateway))
            await fetchAndPopulateProfilesMenu()
        }
    }

    func applicationDidBecomeActive(_ notification: Notification) {
        guard webView.url != nil else { return }
        // The page checks for a new version when it becomes visible, but an app window that stays
        // open behind other apps never does, so it would keep running an old build indefinitely.
        webView.evaluateJavaScript("navigator.serviceWorker?.getRegistration().then((r) => r?.update()).catch(() => {}); 0")
        // The user may have changed Threebot's notifications in System Settings.
        guard Bundle.main.bundleIdentifier != nil else { return }
        Task { await refreshNotificationPermission() }
    }

    private func refreshNotificationPermission() async {
        let settings = await UNUserNotificationCenter.current().notificationSettings()
        switch settings.authorizationStatus {
        case .authorized, .provisional: applyNotificationPermission("granted")
        case .denied: applyNotificationPermission("denied")
        default: applyNotificationPermission("default")
        }
    }

    private func applyNotificationPermission(_ permission: String) {
        let controller = webView.configuration.userContentController
        if permission != notificationPermission || controller.userScripts.isEmpty {
            notificationPermission = permission
            controller.removeAllUserScripts()
            let source = notificationScript.replacingOccurrences(of: "__PERMISSION__", with: permission)
            controller.addUserScript(WKUserScript(source: source, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        }
        webView.evaluateJavaScript("window.__threebotNotifications?.setPermission(\"\(permission)\")")
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage, replyHandler: @escaping (Any?, String?) -> Void) {
        let origin = message.frameInfo.securityOrigin
        guard message.frameInfo.isMainFrame, message.webView === webView,
              origin.protocol == gateway.scheme, unbracketed(origin.host) == unbracketed(gateway.host ?? ""),
              // WebKit reports the scheme's default port as 0.
              (origin.port == 0 ? 80 : origin.port) == (gateway.port ?? 80),
              let body = message.body as? [String: Any], let action = body["action"] as? String else {
            replyHandler(nil, "Not allowed")
            return
        }
        let center = UNUserNotificationCenter.current()
        switch action {
        case "permission":
            Task {
                let granted = (try? await center.requestAuthorization(options: [.alert, .sound])) ?? false
                applyNotificationPermission(granted ? "granted" : "denied")
                replyHandler(notificationPermission, nil)
            }
        case "show":
            guard let id = body["id"] as? String, let title = body["title"] as? String else {
                replyHandler(nil, "Missing notification")
                return
            }
            let content = UNMutableNotificationContent()
            content.title = title
            content.body = body["body"] as? String ?? ""
            content.sound = .default
            content.userInfo = ["id": id, "url": body["url"] as? String ?? ""]
            let tag = body["tag"] as? String ?? ""
            let identifier = tag.isEmpty ? "threebot-\(id)" : "threebot-tag-\(tag)"
            notificationRequests = notificationRequests.filter { $0.value != identifier }
            notificationRequests[id] = identifier
            center.add(UNNotificationRequest(identifier: identifier, content: content, trigger: nil))
            replyHandler(nil, nil)
        case "close":
            if let id = body["id"] as? String, let identifier = notificationRequests.removeValue(forKey: id) {
                center.removeDeliveredNotifications(withIdentifiers: [identifier])
            }
            replyHandler(nil, nil)
        default:
            replyHandler(nil, "Unknown action")
        }
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification) async -> UNNotificationPresentationOptions {
        // The page already skips notifications for the Bot on screen.
        [.banner, .list, .sound]
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse) async {
        let info = response.notification.request.content.userInfo
        let id = info["id"] as? String ?? ""
        let path = info["url"] as? String ?? ""
        await MainActor.run { openNotification(id: id, path: path) }
    }

    private func openNotification(id: String, path: String) {
        notificationRequests.removeValue(forKey: id)
        NSApp.activate(ignoringOtherApps: true)
        window.deminiaturize(nil)
        window.makeKeyAndOrderFront(nil)
        webView.callAsyncJavaScript("return window.__threebotNotifications?.clicked(id) ?? false", arguments: ["id": id], in: nil, in: .page) { [weak self] result in
            guard let self else { return }
            if case .success(let handled) = result, handled as? Bool == true { return }
            guard !path.isEmpty, let target = URL(string: path, relativeTo: self.gateway)?.absoluteURL,
                  self.isSameOrigin(target) else { return }
            self.webView.load(URLRequest(url: target))
        }
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        window.deminiaturize(nil)
        window.makeKeyAndOrderFront(nil)
        return true
    }

    private func createMenus() {
        let menu = NSMenu()
        let appItem = NSMenuItem()
        let appMenu = NSMenu()
        appMenu.addItem(withTitle: "About Threebot", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "Hide Threebot", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        let hideOthers = appMenu.addItem(withTitle: "Hide Others", action: #selector(NSApplication.hideOtherApplications(_:)), keyEquivalent: "h")
        hideOthers.keyEquivalentModifierMask = [.command, .option]
        appMenu.addItem(withTitle: "Show All", action: #selector(NSApplication.unhideAllApplications(_:)), keyEquivalent: "")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "Quit Threebot", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appItem.submenu = appMenu
        menu.addItem(appItem)

        let edit = NSMenu(title: "Edit")
        for (title, selector, key) in [
            ("Undo", "undo:", "z"), ("Redo", "redo:", "Z"),
            ("Cut", "cut:", "x"), ("Copy", "copy:", "c"),
            ("Paste", "paste:", "v"), ("Select All", "selectAll:", "a")
        ] {
            edit.addItem(withTitle: title, action: Selector(selector), keyEquivalent: key)
        }
        let editItem = NSMenuItem(title: "Edit", action: nil, keyEquivalent: "")
        editItem.submenu = edit
        menu.addItem(editItem)

        let view = NSMenu(title: "View")
        for (title, action, key) in [
            ("Reload", #selector(reloadPage), "r"),
            ("Zoom In", #selector(zoomIn), "+"),
            ("Zoom Out", #selector(zoomOut), "-"),
            ("Actual Size", #selector(actualSize), "0")
        ] {
            let item = view.addItem(withTitle: title, action: action, keyEquivalent: key)
            item.target = self
        }
        let viewItem = NSMenuItem(title: "View", action: nil, keyEquivalent: "")
        viewItem.submenu = view
        menu.addItem(viewItem)

        profilesMenu = NSMenu(title: "Profiles")
        profilesMenu.delegate = self
        populateProfilesMenu(with: cachedProfiles)
        let profilesItem = NSMenuItem(title: "Profiles", action: nil, keyEquivalent: "")
        profilesItem.submenu = profilesMenu
        menu.addItem(profilesItem)

        let windowMenu = NSMenu(title: "Window")
        windowMenu.addItem(withTitle: "Minimize", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        windowMenu.addItem(withTitle: "Zoom", action: #selector(NSWindow.performZoom(_:)), keyEquivalent: "")
        let fullscreen = windowMenu.addItem(withTitle: "Enter Full Screen", action: #selector(NSWindow.toggleFullScreen(_:)), keyEquivalent: "f")
        fullscreen.keyEquivalentModifierMask = [.command, .control]
        windowMenu.addItem(withTitle: "Close", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        windowMenu.addItem(.separator())
        windowMenu.addItem(withTitle: "Bring All to Front", action: #selector(NSApplication.arrangeInFront(_:)), keyEquivalent: "")
        let windowItem = NSMenuItem(title: "Window", action: nil, keyEquivalent: "")
        windowItem.submenu = windowMenu
        menu.addItem(windowItem)
        NSApp.mainMenu = menu
        NSApp.windowsMenu = windowMenu
    }

    private func activeWebView() -> WKWebView {
        (NSApp.keyWindow?.contentView as? WKWebView) ?? webView
    }

    @objc private func reloadPage() {
        let target = activeWebView()
        if target.url == nil {
            let origin = windowOrigin(for: target)
            target.load(URLRequest(url: origin))
        } else {
            target.reload()
        }
    }

    @objc private func zoomIn() { let v = activeWebView(); v.pageZoom = min(2, v.pageZoom + 0.1) }
    @objc private func zoomOut() { let v = activeWebView(); v.pageZoom = max(0.5, v.pageZoom - 0.1) }
    @objc private func actualSize() { activeWebView().pageZoom = 1 }

    func menuWillOpen(_ menu: NSMenu) {
        if menu === profilesMenu {
            isProfilesMenuOpen = true
        }
    }

    func menuDidClose(_ menu: NSMenu) {
        if menu === profilesMenu {
            isProfilesMenuOpen = false
        }
    }

    func menuNeedsUpdate(_ menu: NSMenu) {
        guard menu === profilesMenu else { return }
        populateProfilesMenu(with: cachedProfiles)
        Task { await fetchAndPopulateProfilesMenu(updateMenu: false) }
    }

    @objc private func refreshProfilesFromMenu() {
        Task { await fetchAndPopulateProfilesMenu() }
    }

    @objc private func openProfileFromMenu(_ sender: NSMenuItem) {
        guard let entry = sender.representedObject as? ProfileEntry,
              let url = URL(string: entry.url) else { return }
        openProfileWindow(url: url, title: "Threebot — \(entry.name)", profileId: entry.id)
    }

    private func matchingCookies(from cookies: [HTTPCookie], for url: URL) -> [HTTPCookie] {
        let rawHost = unbracketed(url.host ?? "").lowercased()
        guard !rawHost.isEmpty else { return [] }
        let scheme = (url.scheme ?? "http").lowercased()
        let path = url.path.isEmpty ? "/" : url.path
        let port = url.port ?? (scheme == "https" ? 443 : 80)
        let now = Date()

        return cookies.filter { cookie in
            if let expires = cookie.expiresDate, expires <= now {
                return false
            }
            if cookie.isSecure && scheme != "https" {
                return false
            }
            if let ports = cookie.portList, !ports.isEmpty, !ports.contains(NSNumber(value: port)) {
                return false
            }
            let cookiePath = cookie.path.isEmpty ? "/" : cookie.path
            if path != cookiePath {
                let prefix = cookiePath.hasSuffix("/") ? cookiePath : cookiePath + "/"
                if !path.hasPrefix(prefix) {
                    return false
                }
            }
            let domain = unbracketed(cookie.domain.lowercased())
            if domain.hasPrefix(".") {
                let suffix = String(domain.dropFirst())
                return rawHost == suffix || rawHost.hasSuffix("." + suffix)
            }
            return rawHost == domain
        }
    }

    private func fetchAndPopulateProfilesMenu(updateMenu: Bool = true) async {
        profilesFetchGeneration += 1
        let generation = profilesFetchGeneration
        let endpoint = gateway.appendingPathComponent("api/profiles")
        var request = URLRequest(url: endpoint)
        request.timeoutInterval = 3
        request.httpShouldHandleCookies = false
        if let store = webView?.configuration.websiteDataStore.httpCookieStore {
            let cookies = matchingCookies(from: await store.allCookies(), for: endpoint)
            if !cookies.isEmpty {
                for (field, value) in HTTPCookie.requestHeaderFields(with: cookies) {
                    request.setValue(value, forHTTPHeaderField: field)
                }
            }
        }
        guard let (data, response) = try? await URLSession.shared.data(for: request),
              let http = response as? HTTPURLResponse else {
            return
        }
        guard generation == profilesFetchGeneration else { return }
        if http.statusCode == 401 {
            cachedProfiles = []
            if updateMenu && !isProfilesMenuOpen {
                populateProfilesMenu(with: cachedProfiles)
            }
            return
        }
        guard (200...299).contains(http.statusCode) else {
            return
        }
        let directory = try? JSONDecoder().decode(ProfileDirectory?.self, from: data) ?? nil
        cachedProfiles = directory?.entries ?? []
        if updateMenu && !isProfilesMenuOpen {
            populateProfilesMenu(with: cachedProfiles)
        }
    }

    private func populateProfilesMenu(with entries: [ProfileEntry]) {
        guard profilesMenu != nil else { return }
        profilesMenu.removeAllItems()
        let activeEntries = entries.filter { $0.archived != true }
        if activeEntries.isEmpty {
            let empty = profilesMenu.addItem(withTitle: "No profiles available", action: nil, keyEquivalent: "")
            empty.isEnabled = false
        } else {
            for entry in activeEntries {
                let item = profilesMenu.addItem(withTitle: entry.name, action: #selector(openProfileFromMenu(_:)), keyEquivalent: "")
                item.target = self
                item.representedObject = entry
                if let entryURL = URL(string: entry.url) {
                    let key = originKey(for: entryURL)
                    let isOpen = isSameOrigin(entryURL, gateway) ? (window?.isVisible ?? false) : (profileWindows[key] != nil)
                    if isOpen {
                        item.state = .on
                    }
                }
            }
        }
        profilesMenu.addItem(.separator())
        let refresh = profilesMenu.addItem(withTitle: "Refresh Profiles", action: #selector(refreshProfilesFromMenu), keyEquivalent: "")
        refresh.target = self
    }

    private func originKey(for url: URL) -> String {
        let scheme = (url.scheme ?? "http").lowercased()
        let host = unbracketed(url.host ?? "").lowercased()
        let port = url.port ?? (scheme == "https" ? 443 : 80)
        return "\(scheme)://\(host):\(port)"
    }

    private func isSameOrigin(_ url: URL, _ other: URL? = nil) -> Bool {
        let target = other ?? gateway
        return url.scheme?.lowercased() == target.scheme?.lowercased()
            && unbracketed(url.host ?? "").lowercased() == unbracketed(target.host ?? "").lowercased()
            && (url.port ?? (url.scheme?.lowercased() == "https" ? 443 : 80)) == (target.port ?? (target.scheme?.lowercased() == "https" ? 443 : 80))
    }

    private func profileIDFromURL(_ url: URL) -> String? {
        guard url.scheme?.lowercased() == "http",
              let port = url.port, (1...65535).contains(port),
              let host = url.host?.lowercased(), !host.isEmpty else { return nil }
        if host == "127.0.0.1" {
            return "personal"
        }
        let suffix = ".threebot.localhost"
        guard host.hasSuffix(suffix) else { return nil }
        let prefix = String(host.dropLast(suffix.count))
        guard !prefix.isEmpty, !prefix.contains("."),
              prefix.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-" || $0 == "_") }) else {
            return nil
        }
        return prefix
    }

    private func isProfileURL(_ url: URL) -> Bool {
        profileIDFromURL(url) != nil
    }

    private func profileTitle(for url: URL) -> String {
        let key = originKey(for: url)
        if let entry = cachedProfiles.first(where: {
            guard let entryURL = URL(string: $0.url) else { return false }
            return originKey(for: entryURL) == key
        }) {
            return "Threebot — \(entry.name)"
        }
        if let id = profileIDFromURL(url) {
            return "Threebot — \(id)"
        }
        return "Threebot"
    }

    private func windowOrigin(for view: WKWebView) -> URL {
        if view === webView { return gateway }
        if let match = profileWindows.values.first(where: { $0.webView === view }) {
            return match.originURL
        }
        if let opener = popupOpeners[ObjectIdentifier(view)] {
            return windowOrigin(for: opener)
        }
        return view.url ?? gateway
    }

    private func isLocalBlob(_ url: URL, origin: URL? = nil) -> Bool {
        guard url.scheme == "blob", let inner = URL(string: String(url.absoluteString.dropFirst(5))) else { return false }
        return isSameOrigin(inner, origin ?? gateway)
    }

    private func openProfileWindow(url: URL, title: String?, profileId: String?) {
        if isSameOrigin(url, gateway) {
            window.deminiaturize(nil)
            window.makeKeyAndOrderFront(nil)
            NSApp.activate(ignoringOtherApps: true)
            return
        }
        let key = originKey(for: url)
        if let existing = profileWindows[key] {
            existing.window.deminiaturize(nil)
            existing.window.makeKeyAndOrderFront(nil)
            NSApp.activate(ignoringOtherApps: true)
            return
        }
        let id = profileId ?? profileIDFromURL(url) ?? key
        let configuration = WKWebViewConfiguration()
        if #available(macOS 14.0, *) {
            configuration.websiteDataStore = WKWebsiteDataStore(forIdentifier: deterministicUUID(for: "threebot-profile-\(id)"))
        } else {
            configuration.websiteDataStore = .default()
        }
        configuration.preferences.javaScriptCanOpenWindowsAutomatically = false
        let profileWebView = WKWebView(frame: .zero, configuration: configuration)
        profileWebView.navigationDelegate = self
        profileWebView.uiDelegate = self

        let profileWindow = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 1200, height: 800),
            styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
            backing: .buffered,
            defer: false
        )
        profileWindow.title = title ?? profileTitle(for: url)
        profileWindow.titleVisibility = .hidden
        profileWindow.titlebarAppearsTransparent = true
        profileWindow.titlebarSeparatorStyle = .none
        profileWindow.contentMinSize = NSSize(width: 360, height: 480)
        profileWindow.collectionBehavior = [.fullScreenPrimary]
        profileWindow.isReleasedWhenClosed = false
        profileWindow.contentView = profileWebView
        profileWindow.delegate = self
        profileWindow.cascadeTopLeft(from: NSPoint(x: window.frame.minX + 32, y: window.frame.maxY - 32))

        var components = URLComponents(url: url, resolvingAgainstBaseURL: false) ?? URLComponents()
        components.path = "/"
        components.query = nil
        components.fragment = nil
        let origin = components.url ?? url

        profileWindows[key] = ProfileWindow(id: id, originURL: origin, window: profileWindow, webView: profileWebView)
        profileWebView.load(URLRequest(url: url))
        profileWindow.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    private func disposePopup(_ view: WKWebView) {
        let id = ObjectIdentifier(view)
        popupOpeners.removeValue(forKey: id)
        guard popupViews.removeValue(forKey: id) != nil else { return }
        view.stopLoading()
        view.navigationDelegate = nil
        view.uiDelegate = nil
    }

    private func isAppWebView(_ view: WKWebView) -> Bool {
        view === webView || profileWindows.values.contains(where: { $0.webView === view })
    }

    func webView(_ view: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url else { decisionHandler(.cancel); return }
        let popup = popupViews[ObjectIdentifier(view)] != nil
        let targetView = popupOpeners[ObjectIdentifier(view)] ?? (isAppWebView(view) ? view : webView!)
        let currentOrigin = windowOrigin(for: targetView)
        let topLevel = action.targetFrame?.isMainFrame ?? true
        let clicked = action.navigationType == .linkActivated || action.navigationType == .formSubmitted
        if !popup && topLevel && clicked { userNavigation = true }

        let blankPopup = url.absoluteString == "about:blank" && (popup || action.targetFrame == nil)
        let inlineDocument = !topLevel && ["about:blank", "about:srcdoc"].contains(url.absoluteString)
        if blankPopup || inlineDocument {
            decisionHandler(.allow)
        } else if isSameOrigin(url, currentOrigin) || isLocalBlob(url, origin: currentOrigin) {
            // Same-site popup destinations reuse the visible app window.
            if (popup || action.targetFrame == nil) && !action.shouldPerformDownload {
                decisionHandler(.cancel)
                if url.path.hasPrefix("/t3/") {
                    // Files (PDFs, images) get their own closable window; the app page stays put.
                    openDocumentWindow(action.request, sourceView: targetView)
                } else {
                    userNavigation = true
                    targetView.load(action.request)
                }
                if popup { disposePopup(view) }
            } else {
                decisionHandler(action.shouldPerformDownload ? .download : .allow)
            }
        } else if topLevel && isProfileURL(url) {
            // Open other Threebot profiles in their own dedicated in-app window instead of Safari.
            decisionHandler(.cancel)
            openProfileWindow(url: url, title: profileTitle(for: url), profileId: profileIDFromURL(url))
            if popup { disposePopup(view) }
            else { userNavigation = false }
        } else if topLevel && (popup || clicked || userNavigation) && ["http", "https", "mailto"].contains(url.scheme?.lowercased() ?? "") {
            decisionHandler(.cancel)
            NSWorkspace.shared.open(url)
            if popup { disposePopup(view) }
            else { userNavigation = false }
        } else {
            decisionHandler(.cancel)
            if popup { disposePopup(view) }
        }
    }

    func webView(_ view: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        guard action.targetFrame == nil, let url = action.request.url,
              url.absoluteString == "about:blank" else { return nil }
        let child = WKWebView(frame: .zero, configuration: configuration)
        child.navigationDelegate = self
        child.uiDelegate = self
        popupViews[ObjectIdentifier(child)] = child
        popupOpeners[ObjectIdentifier(child)] = view
        return child
    }

    func webViewDidClose(_ view: WKWebView) { disposePopup(view) }

    // Voice input and voice chat need the microphone; only Threebot pages get it, and never the camera.
    func webView(_ view: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin, initiatedByFrame frame: WKFrameInfo,
                 type: WKMediaCaptureType, decisionHandler: @escaping (WKPermissionDecision) -> Void) {
        let port = origin.port == 0 ? (origin.protocol == "https" ? 443 : 80) : origin.port
        let currentOrigin = windowOrigin(for: view)
        let originPort = currentOrigin.port ?? (currentOrigin.scheme == "https" ? 443 : 80)
        let sameOrigin = isAppWebView(view) && origin.protocol == currentOrigin.scheme
            && unbracketed(origin.host) == unbracketed(currentOrigin.host ?? "") && port == originPort
        decisionHandler(sameOrigin && type == .microphone ? .grant : .deny)
    }

    private func openDocumentWindow(_ request: URLRequest, sourceView: WKWebView? = nil) {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = (sourceView ?? webView).configuration.websiteDataStore
        let view = WKWebView(frame: .zero, configuration: configuration)
        view.navigationDelegate = self
        view.uiDelegate = self
        let document = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 900, height: 1000),
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered,
            defer: false
        )
        document.title = request.url?.lastPathComponent ?? "Threebot"
        document.isReleasedWhenClosed = false
        document.contentView = view
        document.delegate = self
        let anchorWindow = sourceView?.window ?? window!
        document.cascadeTopLeft(from: NSPoint(x: anchorWindow.frame.minX + 40, y: anchorWindow.frame.maxY - 40))
        documentWindows.append(document)
        view.load(request)
        document.makeKeyAndOrderFront(nil)
    }

    func windowWillClose(_ notification: Notification) {
        guard let closing = notification.object as? NSWindow else { return }
        (closing.contentView as? WKWebView)?.stopLoading()
        documentWindows.removeAll { $0 === closing }
        profileWindows = profileWindows.filter { $0.value.window !== closing }
    }

    func webView(_ view: WKWebView, didFinish navigation: WKNavigation!) {
        if isAppWebView(view) { userNavigation = false }
        if view === webView {
            Task { await fetchAndPopulateProfilesMenu() }
        }
    }

    func webView(_ view: WKWebView, decidePolicyFor response: WKNavigationResponse, decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        let currentOrigin = windowOrigin(for: view)
        if response.isForMainFrame, let url = response.response.url,
           !isSameOrigin(url, currentOrigin), !isProfileURL(url), !isLocalBlob(url, origin: currentOrigin), url.absoluteString != "about:blank" {
            decisionHandler(.cancel)
            if userNavigation && ["http", "https", "mailto"].contains(url.scheme?.lowercased() ?? "") {
                NSWorkspace.shared.open(url)
            }
            userNavigation = false
            if !isAppWebView(view) { disposePopup(view) }
            return
        }
        let disposition = (response.response as? HTTPURLResponse)?.value(forHTTPHeaderField: "Content-Disposition") ?? ""
        let attachment = disposition.lowercased().hasPrefix("attachment")
        decisionHandler(response.isForMainFrame && (!response.canShowMIMEType || attachment) ? .download : .allow)
    }

    func webView(_ view: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { handleLoadError(view, error) }
    func webView(_ view: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { handleLoadError(view, error) }

    private func handleLoadError(_ view: WKWebView, _ error: Error) {
        if !isAppWebView(view) { disposePopup(view); return }
        userNavigation = false
        let failure = error as NSError
        guard !(failure.domain == NSURLErrorDomain && failure.code == NSURLErrorCancelled),
              !(failure.domain == "WebKitErrorDomain" && failure.code == 102), !showingLoadError else { return }
        showingLoadError = true
        let targetOrigin = windowOrigin(for: view)
        let hostWindow = view.window ?? window!
        let alert = NSAlert()
        alert.messageText = "Threebot could not load"
        alert.informativeText = "The local Threebot service must be running at \(targetOrigin.absoluteString)."
        alert.addButton(withTitle: "Retry")
        alert.addButton(withTitle: "Cancel")
        alert.beginSheetModal(for: hostWindow) { [weak self] result in
            guard let self else { return }
            self.showingLoadError = false
            if result == .alertFirstButtonReturn { view.load(URLRequest(url: targetOrigin)) }
        }
    }

    func webView(_ view: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
        let panel = NSOpenPanel()
        panel.canChooseFiles = true
        panel.canChooseDirectories = parameters.allowsDirectories
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.beginSheetModal(for: view.window ?? window) { result in
            completionHandler(result == .OK ? panel.urls : nil)
        }
    }

    // Memory's Forget asks with confirm(); WebKit answers false when the app doesn't.
    func webView(_ view: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        guard isAppWebView(view), frame.isMainFrame else { completionHandler(false); return }
        let alert = NSAlert()
        alert.messageText = message
        alert.addButton(withTitle: "OK")
        alert.addButton(withTitle: "Cancel")
        alert.beginSheetModal(for: view.window ?? window) { result in
            completionHandler(result == .alertFirstButtonReturn)
        }
    }

    // The existing sidebar uses prompt() when creating a section.
    func webView(_ view: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String, defaultText: String?, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (String?) -> Void) {
        guard isAppWebView(view), frame.isMainFrame else { completionHandler(nil); return }
        let alert = NSAlert()
        alert.messageText = prompt
        let field = NSTextField(string: defaultText ?? "")
        field.frame = NSRect(x: 0, y: 0, width: 280, height: 24)
        alert.accessoryView = field
        alert.addButton(withTitle: "OK")
        alert.addButton(withTitle: "Cancel")
        alert.window.initialFirstResponder = field
        alert.beginSheetModal(for: view.window ?? window) { result in
            completionHandler(result == .alertFirstButtonReturn ? field.stringValue : nil)
        }
    }

    func webView(_ view: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) { trackDownload(download) }
    func webView(_ view: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) { trackDownload(download) }

    private func trackDownload(_ download: WKDownload) {
        downloads[ObjectIdentifier(download)] = download
        download.delegate = self
    }

    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String, completionHandler: @escaping (URL?) -> Void) {
        let panel = NSSavePanel()
        panel.nameFieldStringValue = URL(fileURLWithPath: suggestedFilename).lastPathComponent
        panel.beginSheetModal(for: window) { [weak self] result in
            guard let self, result == .OK, let chosen = panel.url else {
                completionHandler(nil)
                self?.downloads.removeValue(forKey: ObjectIdentifier(download))
                return
            }
            // WebKit needs a new file. Keep an existing destination intact until
            // the complete download can replace it after the user's Save choice.
            // The file is staged in a private (0700) folder on the same volume, so
            // nobody else can read it while it downloads or if saving fails.
            let staging = chosen.deletingLastPathComponent().appendingPathComponent(".threebot-download-\(UUID().uuidString)")
            do {
                try FileManager.default.createDirectory(at: staging, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
            } catch {
                completionHandler(nil)
                self.downloads.removeValue(forKey: ObjectIdentifier(download))
                let alert = NSAlert()
                alert.messageText = "Could not save download"
                alert.informativeText = error.localizedDescription
                alert.beginSheetModal(for: self.window)
                return
            }
            let temporary = staging.appendingPathComponent(chosen.lastPathComponent)
            self.downloadDestinations[ObjectIdentifier(download)] = (temporary, chosen)
            completionHandler(temporary)
        }
    }

    func downloadDidFinish(_ download: WKDownload) {
        let id = ObjectIdentifier(download)
        downloads.removeValue(forKey: id)
        guard let destination = downloadDestinations.removeValue(forKey: id) else { return }
        do {
            if FileManager.default.fileExists(atPath: destination.chosen.path) {
                _ = try FileManager.default.replaceItemAt(destination.chosen, withItemAt: destination.temporary)
            } else {
                try FileManager.default.moveItem(at: destination.temporary, to: destination.chosen)
            }
            try? FileManager.default.removeItem(at: destination.temporary.deletingLastPathComponent())
        } catch {
            let alert = NSAlert()
            alert.messageText = "Could not save download"
            alert.informativeText = "The complete download is at \(destination.temporary.path). \(error.localizedDescription)"
            alert.beginSheetModal(for: window)
        }
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        let id = ObjectIdentifier(download)
        downloads.removeValue(forKey: id)
        if let destination = downloadDestinations.removeValue(forKey: id) {
            try? FileManager.default.removeItem(at: destination.temporary.deletingLastPathComponent())
        }
        let failure = error as NSError
        guard !(failure.domain == NSURLErrorDomain && failure.code == NSURLErrorCancelled) else { return }
        let alert = NSAlert()
        alert.messageText = "Download failed"
        alert.informativeText = error.localizedDescription
        alert.beginSheetModal(for: window)
    }
}

MainActor.assumeIsolated {
    let application = NSApplication.shared
    let delegate = AppDelegate()
    application.setActivationPolicy(.regular)
    application.delegate = delegate
    withExtendedLifetime(delegate) { application.run() }
}
