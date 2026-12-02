import AuthenticationServices
import Capacitor
import Foundation
import LocalAuthentication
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
