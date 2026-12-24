import AuthenticationServices
import Capacitor
import CryptoKit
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
        CAPPluginMethod(name: "passkey", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "authorize", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "openExternal", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "shareText", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "screenLockAvailable", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "confirmScreenLock", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "appLock", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setAppLock", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "vaultTrustStatus", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "saveVaultKey", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "unlockVaultKey", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "forgetVaultKey", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "captureScreen", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setLandscape", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setTheme", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "movieProgress", returnType: CAPPluginReturnPromise),
    ]

    private var requestController: ASAuthorizationController?
    private var passkeyCall: CAPPluginCall?

    @objc func passkey(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            guard #available(iOS 18.0, *), self.passkeyCall == nil,
                  let page = self.bridge?.webView?.url, page.scheme == "capacitor", page.host == "localhost",
                  let host = call.getString("host"), let name = call.getString("name"),
                  let challenge = Data(base64Encoded: call.getString("challenge") ?? ""), challenge.count == 32,
                  let salt = Data(base64Encoded: call.getString("salt") ?? ""), salt.count == 32,
                  let id = Data(base64Encoded: call.getString("id") ?? ""), !id.isEmpty else {
                return call.reject("Passkey unavailable")
            }
            let provider = ASAuthorizationPlatformPublicKeyCredentialProvider(relyingPartyIdentifier: host)
            let request: ASAuthorizationRequest
            if call.getBool("create") == true {
                let registration = provider.createCredentialRegistrationRequest(challenge: challenge, name: name, userID: id)
                registration.prf = .inputValues(.init(saltInput1: salt))
                registration.userVerificationPreference = .required
                request = registration
            } else {
                let assertion = provider.createCredentialAssertionRequest(challenge: challenge)
                assertion.allowedCredentials = [ASAuthorizationPlatformPublicKeyCredentialDescriptor(credentialID: id)]
                assertion.prf = .inputValues(.init(saltInput1: salt))
                assertion.userVerificationPreference = .required
                request = assertion
            }
            let controller = ASAuthorizationController(authorizationRequests: [request])
            controller.delegate = self
            controller.presentationContextProvider = self
            self.requestController = controller
            self.passkeyCall = call
            AppLock.shared.whenOpen { controller.performRequests() }
        }
    }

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
                AppLock.shared.showingSheet = false
                if let callback = callback { return call.resolve(["url": callback.absoluteString]) }
                if (error as? ASWebAuthenticationSessionError)?.code == .canceledLogin { return call.resolve(["cancelled": true]) }
                call.reject(error?.localizedDescription ?? "Sign-in failed")
            }
            session.prefersEphemeralWebBrowserSession = false
            session.presentationContextProvider = self
            self.signIn = session
            AppLock.shared.showingSheet = session.start()
        }
    }

    @objc func openExternal(_ call: CAPPluginCall) {
        guard let address = call.getString("url"), let url = URL(string: address), ["http", "https"].contains(url.scheme?.lowercased() ?? "") else {
            return call.reject("Only web links can be opened")
        }
        DispatchQueue.main.async {
            AppLock.shared.leavingToReturn = call.getBool("returns") ?? false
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
            sheet.completionWithItemsHandler = { _, _, _, _ in AppLock.shared.showingSheet = false }
            AppLock.shared.showingSheet = true
            controller.present(sheet, animated: true)
            call.resolve()
        }
    }

    @objc func screenLockAvailable(_ call: CAPPluginCall) {
        call.resolve(["available": LAContext().canEvaluatePolicy(.deviceOwnerAuthentication, error: nil)])
    }

    @objc func confirmScreenLock(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            AppLock.shared.whenOpen {
                LAContext().evaluatePolicy(.deviceOwnerAuthentication, localizedReason: call.getString("title") ?? "Unlock") { confirmed, _ in
                    call.resolve(["confirmed": confirmed])
                }
            }
        }
    }

    @objc func appLock(_ call: CAPPluginCall) {
        call.resolve(["delay": AppLock.shared.delay, "blocksScreenshots": false,
                      "available": LAContext().canEvaluatePolicy(.deviceOwnerAuthentication, error: nil)])
    }

    @objc func setAppLock(_ call: CAPPluginCall) {
        let delay = call.getInt("delay") ?? -1
        LAContext().evaluatePolicy(.deviceOwnerAuthentication, localizedReason: call.getString("title") ?? "Change app lock") { ok, error in
            let allowed = ok || (delay < 0 && (error as? LAError)?.code == .passcodeNotSet)
            DispatchQueue.main.async {
                if allowed { AppLock.shared.delay = delay }
                call.resolve(["confirmed": allowed])
            }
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

    // The original service always requires biometrics. Never fall back to the
    // device service after cancellation, lockout or any other authentication error.
    private func deviceItem(_ item: [String: Any]) -> [String: Any] {
        var result = item
        result[kSecAttrService as String] = "io.frappe.photos.trusted.device"
        return result
    }

    private func itemExists(_ item: [String: Any]) -> Bool? {
        var query = item
        let context = LAContext()
        context.interactionNotAllowed = true
        query[kSecUseAuthenticationContext as String] = context
        query[kSecReturnAttributes as String] = true
        var attributes: CFTypeRef?
        switch SecItemCopyMatching(query as CFDictionary, &attributes) {
        case errSecSuccess, errSecInteractionNotAllowed: return true
        case errSecItemNotFound: return false
        default: return nil
        }
    }

    @objc func vaultTrustStatus(_ call: CAPPluginCall) {
        withVaultItem(call) { _, item in
            guard let biometric = self.itemExists(item),
                  let saved = biometric ? true : self.itemExists(self.deviceItem(item))
            else { return call.reject("Could not check Photos key") }
            let available = LAContext().canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: nil)
            call.resolve(["available": available, "biometric": biometric,
                          "saved": saved])
        }
    }

    private func removeItem(_ item: [String: Any]) -> Bool {
        let status = SecItemDelete(item as CFDictionary)
        return status == errSecSuccess || status == errSecItemNotFound
    }

    // Stage the replacement before retiring the previous mode.
    private func storeKey(_ key: Data, item: [String: Any], access: SecAccessControl?, call: CAPPluginCall) {
        let target = access == nil ? deviceItem(item) : item
        let previous = access == nil ? item : deviceItem(item)
        var entry = target
        entry[kSecValueData as String] = key
        if let access {
            entry[kSecAttrAccessControl as String] = access
        } else {
            entry[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        }
        // Keychain can outlive an app reinstall. Refresh a device entry only
        // after manual recovery, without ever weakening a biometric entry in place.
        var status = SecItemAdd(entry as CFDictionary, nil)
        if access == nil && status == errSecDuplicateItem {
            let value = [kSecValueData as String: key]
            status = SecItemUpdate(target as CFDictionary, value as CFDictionary)
        }
        guard status == errSecSuccess else { return call.reject("Could not save vault key") }
        guard removeItem(previous) else {
            _ = removeItem(target)
            return call.reject("Could not change biometric unlock")
        }
        call.resolve()
    }

    @objc func saveVaultKey(_ call: CAPPluginCall) {
        guard let encoded = call.getString("key"), let key = Data(base64Encoded: encoded),
              key.count == 32, key.base64EncodedString() == encoded else { return call.reject("Invalid vault key") }
        let biometric = call.getBool("biometric") ?? true
        withVaultItem(call) { scope, item in
            self.pendingSaves.removeValue(forKey: scope)?.invalidate()
            guard biometric else {
                return self.storeKey(key, item: item, access: nil, call: call)
            }
            let context = LAContext()
            context.localizedFallbackTitle = ""
            self.pendingSaves[scope] = context
            context.evaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, localizedReason: "Use biometrics to unlock Photos on this device") { ok, _ in
                self.vaultQueue.async {
                    defer { context.invalidate() }
                    guard self.pendingSaves[scope] === context else { return call.reject("Save cancelled") }
                    self.pendingSaves[scope] = nil
                    guard ok, let access = SecAccessControlCreateWithFlags(
                        nil, kSecAttrAccessibleWhenPasscodeSetThisDeviceOnly, .biometryCurrentSet, nil
                    ) else { return call.reject("Could not confirm biometrics") }
                    self.storeKey(key, item: item, access: access, call: call)
                }
            }
        }
    }

    @objc func unlockVaultKey(_ call: CAPPluginCall) {
        withVaultItem(call) { _, item in
            guard let biometric = self.itemExists(item) else { return call.reject("Could not check Photos key") }
            guard biometric else { return self.readKey(item, biometric: false, call: call) }
            DispatchQueue.main.async {
                AppLock.shared.whenOpen {
                    self.vaultQueue.async { self.readKey(item, biometric: true, call: call) }
                }
            }
        }
    }

    private func readKey(_ item: [String: Any], biometric: Bool, call: CAPPluginCall) {
        let context = LAContext()
        defer { context.invalidate() }
        context.localizedFallbackTitle = ""
        let title = call.getString("title") ?? ""
        context.localizedReason = title.isEmpty ? "Unlock Photos" : title
        var query = biometric ? item : self.deviceItem(item)
        query[kSecUseAuthenticationContext as String] = context
        query[kSecReturnData as String] = true
        var result: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess,
              let key = result as? Data, key.count == 32 else { return call.reject("Could not unlock Photos") }
        call.resolve(["key": key.base64EncodedString()])
    }

    @objc func forgetVaultKey(_ call: CAPPluginCall) {
        withVaultItem(call) { scope, item in
            self.pendingSaves.removeValue(forKey: scope)?.invalidate()
            let deviceRemoved = self.removeItem(self.deviceItem(item))
            guard self.removeItem(item), deviceRemoved else { return call.reject("Could not forget vault key") }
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

extension PhotosShellPlugin: ASAuthorizationControllerDelegate, ASAuthorizationControllerPresentationContextProviding {
    public func presentationAnchor(for controller: ASAuthorizationController) -> ASPresentationAnchor {
        bridge?.viewController?.view.window ?? ASPresentationAnchor()
    }

    public func authorizationController(controller: ASAuthorizationController, didCompleteWithError error: Error) {
        guard requestController === controller else { return }
        passkeyCall?.reject("Passkey unavailable")
        passkeyCall = nil
        requestController = nil
    }

    public func authorizationController(controller: ASAuthorizationController, didCompleteWithAuthorization authorization: ASAuthorization) {
        guard #available(iOS 18.0, *), requestController === controller else { return }
        defer { passkeyCall = nil; requestController = nil }
        let id: Data
        let output: SymmetricKey?
        if let result = authorization.credential as? ASAuthorizationPlatformPublicKeyCredentialRegistration {
            id = result.credentialID
            output = result.prf?.first
        } else if let result = authorization.credential as? ASAuthorizationPlatformPublicKeyCredentialAssertion {
            id = result.credentialID
            output = result.prf?.first
        } else {
            passkeyCall?.reject("Passkey unavailable")
            return
        }
        var response: [String: Any] = ["id": id.base64EncodedString()]
        if let output {
            response["output"] = output.withUnsafeBytes { Data($0).base64EncodedString() }
        }
        passkeyCall?.resolve(response)
    }
}
