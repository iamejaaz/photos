import UIKit
import Capacitor

class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options connectionOptions: UIScene.ConnectionOptions) {
        SceneDelegateProxy.shared.scene(scene, willConnectTo: session, options: connectionOptions)
        window?.overrideUserInterfaceStyle = PhotosShellPlugin.interfaceStyle
        AppLock.shared.connect(scene)
    }

    func sceneWillResignActive(_ scene: UIScene) {
        AppLock.shared.resignActive(scene)
    }

    func sceneDidBecomeActive(_ scene: UIScene) {
        AppLock.shared.becameActive()
    }

    func sceneDidEnterBackground(_ scene: UIScene) {
        BackupEngine.shared.enteredBackground()
        AppLock.shared.enteredBackground(scene)
    }

    func sceneWillEnterForeground(_ scene: UIScene) {
        BackupEngine.shared.enteredForeground()
        AppLock.shared.enteringForeground()
    }

    func scene(_ scene: UIScene, openURLContexts URLContexts: Set<UIOpenURLContext>) {
        SceneDelegateProxy.shared.scene(scene, openURLContexts: URLContexts)
    }

    func scene(_ scene: UIScene, continue userActivity: NSUserActivity) {
        SceneDelegateProxy.shared.scene(scene, continue: userActivity)
    }
}
