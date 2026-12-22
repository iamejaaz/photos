import AuthenticationServices
import Capacitor
import Foundation
import LocalAuthentication
import Security
import UIKit
import UserNotifications

@objc(PhotosShellPlugin)
public class PhotosShellPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "PhotosShellPlugin"
    public let jsName = "PhotosShell"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "authorize", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "openExternal", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "shareText", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "screenLockAvailable", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "confirmScreenLock", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "vaultTrustStatus", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "saveVaultKey", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "unlockVaultKey", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "forgetVaultKey", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "captureScreen", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setLandscape", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setTheme", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "movieProgress", returnType: CAPPluginReturnPromise),
    ]

    private static let screenshotSide: CGFloat = 1280
    private var signIn: ASWebAuthenticationSession?

    override public func load() {
        bridge?.notificationRouter.localNotificationHandler = self
    }

    @objc func authorize(_ call: CAPPluginCall) {
        guard let address = call.getString("url"), let url = URL(string: address), let scheme = call.getString("scheme") else {
            return call.reject("A sign-in needs a url and a callback scheme")
        }
        DispatchQueue.main.async {
            let session = ASWebAuthenticationSession(url: url, callbackURLScheme: scheme) { [weak self] callback, error in
                self?.signIn = nil
                if let callback = callback { return call.resolve(["url": callback.absoluteString]) }
                if (error as? ASWebAuthenticationSessionError)?.code == .canceledLogin { return call.resolve(["cancelled": true]) }
                call.reject(error?.localizedDescription ?? "Sign-in failed")
            }
            session.prefersEphemeralWebBrowserSession = false
            session.presentationContextProvider = self
            self.signIn = session
            session.start()
        }
    }

    @objc func openExternal(_ call: CAPPluginCall) {
        guard let address = call.getString("url"), let url = URL(string: address), ["http", "https"].contains(url.scheme?.lowercased() ?? "") else {
            return call.reject("Only web links can be opened")
        }
        DispatchQueue.main.async {
            UIApplication.shared.open(url)
            call.resolve()
        }
    }

    @objc func shareText(_ call: CAPPluginCall) {
        guard let text = call.getString("text"), !text.isEmpty else { return call.reject("Nothing to share") }
        DispatchQueue.main.async {
            guard let controller = self.bridge?.viewController else { return call.reject("Nothing to show the share sheet in") }
            let item: Any = URL(string: text).map { $0 as Any } ?? text
            let sheet = UIActivityViewController(activityItems: [item], applicationActivities: nil)
            sheet.popoverPresentationController?.sourceView = controller.view
            controller.present(sheet, animated: true)
            call.resolve()
        }
    }

    @objc func screenLockAvailable(_ call: CAPPluginCall) {
        call.resolve(["available": LAContext().canEvaluatePolicy(.deviceOwnerAuthentication, error: nil)])
    }

    @objc func confirmScreenLock(_ call: CAPPluginCall) {
        let context = LAContext()
        context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: call.getString("title") ?? "Unlock") { confirmed, _ in
            call.resolve(["confirmed": confirmed])
        }
    }

    private let vaultQueue = DispatchQueue(label: "io.frappe.photos.trusted")
    private var pendingSaves: [String: LAContext] = [:]

    private func withVaultItem(_ call: CAPPluginCall, _ work: @escaping (String, [String: Any]) -> Void) {
        guard let scope = call.getString("scope"), scope.utf8.count == 64,
              scope.utf8.allSatisfy({ "0123456789abcdef".utf8.contains($0) })
        else { return call.reject("Invalid vault scope") }
        vaultQueue.async {
            work(scope, [
                kSecClass as String: kSecClassGenericPassword,
                kSecAttrService as String: "io.frappe.photos.trusted",
                kSecAttrAccount as String: scope,
            ])
        }
    }

    @objc func vaultTrustStatus(_ call: CAPPluginCall) {
        withVaultItem(call) { _, item in
            var query = item
            let context = LAContext()
            let available = context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: nil)
            context.interactionNotAllowed = true
            query[kSecUseAuthenticationContext as String] = context
            query[kSecReturnAttributes as String] = true
            var attributes: CFTypeRef?
            let status = SecItemCopyMatching(query as CFDictionary, &attributes)
            call.resolve(["available": available, "saved": status == errSecSuccess || status == errSecInteractionNotAllowed])
        }
    }

    @objc func saveVaultKey(_ call: CAPPluginCall) {
        guard let encoded = call.getString("key"), let key = Data(base64Encoded: encoded),
              key.count == 32, key.base64EncodedString() == encoded else { return call.reject("Invalid vault key") }
        withVaultItem(call) { scope, item in
            let context = LAContext()
            context.localizedFallbackTitle = ""
            self.pendingSaves.updateValue(context, forKey: scope)?.invalidate()
            context.evaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, localizedReason: "Use biometrics to unlock Photos on this device") { ok, _ in
                self.vaultQueue.async {
                    defer { context.invalidate() }
                    guard self.pendingSaves[scope] === context else { return call.reject("Save cancelled") }
                    self.pendingSaves[scope] = nil
                    guard ok, let access = SecAccessControlCreateWithFlags(
                        nil, kSecAttrAccessibleWhenPasscodeSetThisDeviceOnly, .biometryCurrentSet, nil
                    ) else { return call.reject("Could not confirm biometrics") }
                    var entry = item
                    entry[kSecAttrAccessControl as String] = access
                    entry[kSecValueData as String] = key
                    let status = SecItemDelete(item as CFDictionary)
                    guard status == errSecSuccess || status == errSecItemNotFound,
                          SecItemAdd(entry as CFDictionary, nil) == errSecSuccess
                    else { return call.reject("Could not save vault key") }
                    call.resolve()
                }
            }
        }
    }

    @objc func unlockVaultKey(_ call: CAPPluginCall) {
        withVaultItem(call) { _, item in
            let context = LAContext()
            defer { context.invalidate() }
            context.localizedFallbackTitle = ""
            let title = call.getString("title") ?? ""
            context.localizedReason = title.isEmpty ? "Unlock Photos" : title
            var query = item
            query[kSecUseAuthenticationContext as String] = context
            query[kSecReturnData as String] = true
            var result: CFTypeRef?
            guard SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess,
                  let key = result as? Data, key.count == 32 else { return call.reject("Could not unlock Photos") }
            call.resolve(["key": key.base64EncodedString()])
        }
    }

    @objc func forgetVaultKey(_ call: CAPPluginCall) {
        withVaultItem(call) { scope, item in
            self.pendingSaves.removeValue(forKey: scope)?.invalidate()
            let status = SecItemDelete(item as CFDictionary)
            guard status == errSecSuccess || status == errSecItemNotFound else { return call.reject("Could not forget vault key") }
            call.resolve()
        }
    }

    @objc func captureScreen(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            guard let view = self.bridge?.viewController?.view, view.bounds.width > 0, view.bounds.height > 0 else {
                return call.reject("Nothing to capture")
            }
            let format = UIGraphicsImageRendererFormat()
            format.scale = min(UIScreen.main.scale, Self.screenshotSide / max(view.bounds.width, view.bounds.height))
            let image = UIGraphicsImageRenderer(bounds: view.bounds, format: format).image { _ in
                view.drawHierarchy(in: view.bounds, afterScreenUpdates: true)
            }
            guard let data = image.jpegData(compressionQuality: 0.8) else { return call.reject("Could not capture the screen") }
            call.resolve(["dataUrl": "data:image/jpeg;base64," + data.base64EncodedString()])
        }
    }

    @objc func setLandscape(_ call: CAPPluginCall) {
        let landscape = call.getBool("landscape") ?? false
        DispatchQueue.main.async {
            AppDelegate.orientations = landscape ? .landscape : AppDelegate.restingOrientations
            if #available(iOS 16.0, *) {
                self.bridge?.viewController?.setNeedsUpdateOfSupportedInterfaceOrientations()
                self.bridge?.viewController?.view.window?.windowScene?.requestGeometryUpdate(
                    UIWindowScene.GeometryPreferences.iOS(interfaceOrientations: AppDelegate.orientations)
                )
            }
            call.resolve()
        }
    }

    private static let themeKey = "theme"

    static var interfaceStyle: UIUserInterfaceStyle {
        switch UserDefaults.standard.string(forKey: themeKey) {
        case "dark": return .dark
        case "light": return .light
        default: return .unspecified
        }
    }

    @objc func setTheme(_ call: CAPPluginCall) {
        UserDefaults.standard.set(call.getString("mode"), forKey: Self.themeKey)
        DispatchQueue.main.async {
            self.bridge?.viewController?.view.window?.overrideUserInterfaceStyle = Self.interfaceStyle
            call.resolve()
        }
    }

    @objc func movieProgress(_ call: CAPPluginCall) {
        guard let id = call.getString("id"), let state = call.getString("state") else { return call.resolve() }
        let title = call.getString("title") ?? ""
        let done = call.getInt("done") ?? 0
        let total = call.getInt("total") ?? 0
        let left = call.getDouble("left")
        DispatchQueue.main.async {
            MovieProgress.shared.handle(id: id, title: title, done: done, total: total, left: left, state: state)
            call.resolve()
        }
    }
}

extension PhotosShellPlugin: NotificationHandlerProtocol {
    public func willPresent(notification: UNNotification) -> UNNotificationPresentationOptions {
        guard notification.request.identifier.hasPrefix(MovieProgress.notificationPrefix) else { return [] }
        return [.banner, .list, .sound]
    }

    public func didReceive(response: UNNotificationResponse) {}
}

extension PhotosShellPlugin: ASWebAuthenticationPresentationContextProviding {
    public func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        bridge?.viewController?.view.window ?? ASPresentationAnchor()
    }
}
