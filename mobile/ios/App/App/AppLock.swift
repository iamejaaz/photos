import LocalAuthentication
import UIKit

final class AppLock {
    static let shared = AppLock()
    private static let key = "appLock"
    private static let tripSeconds = 300
    private var window: UIWindow?
    private let button = UIButton(type: .system)
    private var locked = false
    private var asked = false
    private var prompting = false
    private var leftAt: UInt64?
    private var waiting: [() -> Void] = []
    var showingSheet = false
    var signingIn = false
    var leavingToReturn = false

    var delay: Int {
        get { UserDefaults.standard.object(forKey: Self.key) as? Int ?? -1 }
        set { UserDefaults.standard.set(newValue, forKey: Self.key) }
    }
    private var now: UInt64 { clock_gettime_nsec_np(CLOCK_MONOTONIC_RAW) / 1_000_000_000 }

    func connect(_ scene: UIScene) {
        hide()
        locked = delay >= 0
        if locked { show(scene) }
    }

    func resignActive(_ scene: UIScene) {
        if delay >= 0, !showingSheet, !signingIn { show(scene) }
    }

    func enteredBackground(_ scene: UIScene) {
        if delay >= 0 { show(scene) }
        if !locked { leftAt = now }
    }

    func enteringForeground() {
        if !prompting { asked = false }
        guard !locked, delay >= 0, let leftAt else { return }
        let allowed = max(delay, signingIn || leavingToReturn ? Self.tripSeconds : 0)
        locked = now - leftAt >= UInt64(allowed)
    }

    func becameActive() {
        leavingToReturn = false
        guard locked else { return hide() }
        button.isHidden = prompting || !asked
        if !asked { ask() }
    }

    func whenOpen(_ work: @escaping () -> Void) {
        if locked { waiting.append(work) } else { work() }
    }

    private func show(_ scene: UIScene) {
        guard window == nil, let scene = scene as? UIWindowScene else { return }
        scene.windows.forEach { $0.endEditing(true) }
        let controller = UIViewController()
        let view = controller.view!
        view.backgroundColor = UIColor { trait in
            trait.userInterfaceStyle == .dark ? UIColor(white: 0x17 / 255.0, alpha: 1) : .white
        }
        view.accessibilityViewIsModal = true
        let mark = UIImageView(image: UIImage(named: "Splash"))
        button.setTitle("Unlock", for: .normal)
        button.titleLabel?.font = .preferredFont(forTextStyle: .headline)
        button.tintColor = .label
        button.isHidden = true
        button.removeTarget(nil, action: nil, for: .allEvents)
        button.addTarget(self, action: #selector(ask), for: .touchUpInside)
        for item in [mark, button] {
            item.translatesAutoresizingMaskIntoConstraints = false
            view.addSubview(item)
            item.centerXAnchor.constraint(equalTo: view.centerXAnchor).isActive = true
        }
        NSLayoutConstraint.activate([
            mark.centerYAnchor.constraint(equalTo: view.centerYAnchor),
            button.bottomAnchor.constraint(equalTo: view.safeAreaLayoutGuide.bottomAnchor, constant: -64),
            button.widthAnchor.constraint(greaterThanOrEqualToConstant: 120),
            button.heightAnchor.constraint(equalToConstant: 48),
        ])
        let cover = UIWindow(windowScene: scene)
        cover.windowLevel = .alert + 1
        cover.overrideUserInterfaceStyle = PhotosShellPlugin.interfaceStyle
        cover.rootViewController = controller
        cover.isHidden = false
        window = cover
    }

    private func hide() {
        window?.isHidden = true
        window = nil
    }

    @objc private func ask() {
        guard !prompting else { return }
        asked = true
        prompting = true
        button.isHidden = true
        LAContext().evaluatePolicy(.deviceOwnerAuthentication, localizedReason: "Unlock Frappe Photos") { ok, error in
            DispatchQueue.main.async {
                self.prompting = false
                guard ok || (error as? LAError)?.code == .passcodeNotSet else {
                    self.button.isHidden = false
                    return
                }
                self.locked = false
                self.leftAt = nil
                self.hide()
                let work = self.waiting
                self.waiting = []
                work.forEach { $0() }
            }
        }
    }
}
