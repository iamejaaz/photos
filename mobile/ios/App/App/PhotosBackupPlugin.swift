import Capacitor
import Foundation
import Photos
import UIKit

@objc(PhotosBackupPlugin)
public class PhotosBackupPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "PhotosBackupPlugin"
    public let jsName = "PhotosBackup"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "setVaultKey", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stageFile", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "saveVaultPhoto", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "configure", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getStatus", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setOptions", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getFolders", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "requestPermission", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "openSettings", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "runNow", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "findCopies", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stopFinding", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "matchCopy", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "removeCopies", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "signOut", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "saveToDevice", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "shareFiles", returnType: CAPPluginReturnPromise),
    ]

    private let downloads = PhotosTransport.makeSession()
    private let store = BackupStore.shared
    private let engine = BackupEngine.shared
    private var freeSpace: FreeSpace?

    private let staging = DispatchQueue(label: "photos.staging")
    private var shareFolder: URL { FileManager.default.temporaryDirectory.appendingPathComponent("share", isDirectory: true) }

    private func staged(_ slot: Int, _ name: String) -> URL {
        shareFolder.appendingPathComponent(String(slot), isDirectory: true)
            .appendingPathComponent(name.replacingOccurrences(of: "/", with: "_"))
    }

    override public func load() {
        let leftover = shareFolder
        staging.async { try? FileManager.default.removeItem(at: leftover) }
        engine.onStatus = { [weak self] in
            guard let self = self else { return }
            self.notifyListeners("status", data: self.status())
        }
        NotificationCenter.default.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
            self?.engine.start()
            self?.engine.onStatus?()
        }
    }

    private func status() -> [String: Any] {
        [
            "enabled": store.enabled,
            "wifiOnly": store.wifiOnly,
            "network": engine.network,
            "includeVideos": store.includeVideos,
            "skippedFolders": Array(store.skippedFolders),
            "permission": engine.permission,
            "running": engine.running,
            "total": store.total,
            "done": store.done,
            "backedUp": store.backedUp,
            "canFree": true,
            "lastRun": store.lastRun > 0 ? store.lastRun : NSNull(),
            "lastError": store.lastError.isEmpty ? NSNull() : store.lastError,
            "attention": store.attention,
            "attentionReason": store.attentionReason,
            "signedIn": store.signedIn,
            "site": store.site,
            "user": store.user,
        ]
    }

    @objc func setVaultKey(_ call: CAPPluginCall) {
        guard call.getString("site") == store.site, call.getString("user") == store.user,
              let key = call.getString("key"), store.setVaultKey(key, site: call.getString("site"), user: call.getString("user")) else { return call.reject("Could not unlock backups") }
        DispatchQueue.main.async {
            self.engine.schedule()
            self.engine.start()
            call.resolve()
        }
    }

    @objc func stageFile(_ call: CAPPluginCall) {
        let file = staged(call.getInt("slot") ?? 0, call.getString("name") ?? "photo")
        staging.async {
            do {
                if let value = call.getString("data") {
                    guard let data = Data(base64Encoded: value) else { return call.reject("Invalid media") }
                    let handle = try FileHandle(forWritingTo: file)
                    defer { try? handle.close() }
                    try handle.seekToEnd()
                    try handle.write(contentsOf: data)
                } else {
                    let slot = file.deletingLastPathComponent()
                    try? FileManager.default.removeItem(at: slot)
                    try FileManager.default.createDirectory(at: slot, withIntermediateDirectories: true)
                    try Data().write(to: file, options: .completeFileProtectionUntilFirstUserAuthentication)
                    if let video = call.getString("video") {
                        let handle = try FileHandle(forWritingTo: file)
                        return PhotosMediaHandler.shared.copyVideo(video, to: handle) { copied in
                            try? handle.close()
                            if copied { return call.resolve() }
                            try? FileManager.default.removeItem(at: file)
                            call.reject("Could not prepare the file")
                        }
                    }
                }
                call.resolve()
            } catch {
                call.reject("Could not prepare the file")
            }
        }
    }

    @objc func saveVaultPhoto(_ call: CAPPluginCall) {
        let name = (call.getString("name") ?? "photo").replacingOccurrences(of: "/", with: "_")
        let file = staged(call.getInt("slot") ?? 0, name)
        guard FileManager.default.fileExists(atPath: file.path),
              let mime = call.getString("mime"), mime.hasPrefix("image/") || mime.hasPrefix("video/") else { return call.reject("Invalid media") }
        PHPhotoLibrary.requestAuthorization(for: .addOnly) { status in
            guard status == .authorized || status == .limited else { return call.reject("Allow Frappe Photos to add to your library") }
            PHPhotoLibrary.shared().performChanges({
                let options = PHAssetResourceCreationOptions()
                options.originalFilename = name
                options.shouldMoveFile = true
                PHAssetCreationRequest.forAsset().addResource(with: mime.hasPrefix("video/") ? .video : .photo, fileURL: file, options: options)
            }) { success, error in
                success ? call.resolve() : call.reject(error?.localizedDescription ?? "Could not save")
            }
        }
    }

    @objc func configure(_ call: CAPPluginCall) {
        let site = call.getString("site") ?? "", clientId = call.getString("clientId") ?? "", refresh = call.getString("refreshToken") ?? ""
        guard PhotosTransport.validSite(site), PhotosTransport.validToken(call.getString("accessToken") ?? ""), !(call.getString("user") ?? "").isEmpty, !clientId.isEmpty, !refresh.isEmpty else { return call.reject("site, clientId and refreshToken are required") }
        store.signIn(site: site, user: call.getString("user") ?? "", clientId: clientId,
                     accessToken: call.getString("accessToken") ?? "", refreshToken: refresh,
                     expiresIn: call.getDouble("expiresIn") ?? 3600)
        engine.schedule()
        DispatchQueue.main.async {
            self.engine.start()
            call.resolve(self.status())
        }
    }

    @objc func getStatus(_ call: CAPPluginCall) { call.resolve(status()) }

    @objc func setOptions(_ call: CAPPluginCall) {
        if let enabled = call.getBool("enabled") { store.enabled = enabled }
        if let videos = call.getBool("includeVideos") { store.includeVideos = videos }
        if let wifiOnly = call.getBool("wifiOnly") { store.wifiOnly = wifiOnly }
        if let folders = call.getArray("skippedFolders", String.self) { store.skippedFolders = Set(folders) }
        engine.schedule()
        DispatchQueue.main.async {
            self.engine.start()
            self.notifyListeners("status", data: self.status())
            call.resolve(self.status())
        }
    }

    @objc func getFolders(_ call: CAPPluginCall) { call.resolve(["folders": engine.folders()]) }

    @objc func requestPermission(_ call: CAPPluginCall) {
        PHPhotoLibrary.requestAuthorization(for: .readWrite) { _ in
            DispatchQueue.main.async {
                self.engine.start()
                call.resolve(self.status())
            }
        }
    }

    @objc func openSettings(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            if let url = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(url) }
            call.resolve()
        }
    }

    @objc func runNow(_ call: CAPPluginCall) {
        let anyNetwork = call.getBool("anyNetwork") ?? false
        store.releaseHeld()
        DispatchQueue.main.async { self.engine.start(anyNetwork: anyNetwork) }
        call.resolve()
    }

    @objc func findCopies(_ call: CAPPluginCall) {
        freeSpace?.stopped = true
        let space = FreeSpace()
        freeSpace = space
        Task {
            do {
                let items = try await space.find { done, total in
                    self.notifyListeners("freeProgress", data: ["done": done, "total": total])
                }
                call.resolve(["items": items])
            } catch {
                call.reject("Could not check this phone")
            }
        }
    }

    @objc func stopFinding(_ call: CAPPluginCall) {
        freeSpace?.stopped = true
        freeSpace = nil
        call.resolve()
    }

    @objc func matchCopy(_ call: CAPPluginCall) {
        func bytes(_ name: String) -> Data { call.getString(name).flatMap { Data(base64Encoded: $0) } ?? Data() }
        guard let space = freeSpace, let id = call.getString("id") else { return call.reject("Nothing to check") }
        Task {
            do { call.resolve(["match": try await space.match(id, key: bytes("key"), header: bytes("header"), macs: bytes("macs"))]) }
            catch { call.reject("Could not check this item") }
        }
    }

    @objc func removeCopies(_ call: CAPPluginCall) {
        guard let space = freeSpace, let ids = call.getArray("ids", String.self) else { return call.reject("Nothing to remove") }
        Task {
            do { call.resolve(["removed": try await space.remove(Set(ids))]) }
            catch BackupError.conflict { call.reject("Some items changed", "CHANGED") }
            catch { call.reject("Could not remove these items") }
        }
    }

    @objc func signOut(_ call: CAPPluginCall) {
        let site = store.site, clientId = store.clientId, token = store.refreshToken
        store.signOut()
        engine.schedule()
        if !site.isEmpty, !token.isEmpty { BackupClient.revoke(site: site, clientId: clientId, refreshToken: token) }
        call.resolve()
    }

    @objc func saveToDevice(_ call: CAPPluginCall) {
        guard let address = call.getString("url"), let url = URL(string: address), PhotosTransport.allows(url, site: store.site) else { return call.reject("A download needs a url") }
        var request = URLRequest(url: url)
        for (key, value) in call.getObject("headers") ?? [:] { request.setValue("\(value)", forHTTPHeaderField: key) }
        let index = call.getInt("index") ?? 1, total = call.getInt("total") ?? 1
        var watch: NSKeyValueObservation?
        let task = downloads.downloadTask(with: request) { location, response, error in
            watch?.invalidate()
            guard let location = location, let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
                return call.reject(error?.localizedDescription ?? "The download failed")
            }
            let name = (call.getString("name") ?? http.suggestedFilename ?? "photo").replacingOccurrences(of: "/", with: "_")
            let file = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + "-" + name)
            do { try FileManager.default.moveItem(at: location, to: file) } catch { return call.reject(error.localizedDescription) }
            let isVideo = (http.mimeType ?? "").hasPrefix("video/")
            let isImage = (http.mimeType ?? "").hasPrefix("image/")
            guard isVideo || isImage else {
                DispatchQueue.main.async { self.share(file, call) }
                return
            }
            PHPhotoLibrary.requestAuthorization(for: .addOnly) { status in
                guard status == .authorized || status == .limited else { return call.reject("Allow Frappe Photos to add to your library") }
                PHPhotoLibrary.shared().performChanges({
                    let request = PHAssetCreationRequest.forAsset()
                    let options = PHAssetResourceCreationOptions()
                    options.originalFilename = name
                    request.addResource(with: isVideo ? .video : .photo, fileURL: file, options: options)
                }) { success, error in
                    try? FileManager.default.removeItem(at: file)
                    success ? call.resolve() : call.reject(error?.localizedDescription ?? "Could not save")
                }
            }
        }
        var shown = -2
        watch = task.progress.observe(\.fractionCompleted) { [weak self] progress, _ in
            let percent = progress.totalUnitCount > 0 ? Int(progress.fractionCompleted * 100) : -1
            guard percent != shown else { return }
            shown = percent
            self?.notifyListeners("saveProgress", data: ["index": index, "total": total, "percent": percent])
        }
        task.resume()
    }

    @objc func shareFiles(_ call: CAPPluginCall) {
        let files = call.getArray("files", JSObject.self) ?? []
        let headers = call.getObject("headers") ?? [:]
        Task {
            var downloaded: [URL] = []
            for (index, file) in files.enumerated() {
                if file["mime"] != nil {
                    let target = self.staged(index, (file["name"] as? String) ?? "photo")
                    guard FileManager.default.fileExists(atPath: target.path) else { return call.reject("Nothing to share") }
                    downloaded.append(target)
                    continue
                }
                guard let address = file["url"] as? String, let url = URL(string: address), PhotosTransport.allows(url, site: store.site) else { continue }
                var request = URLRequest(url: url)
                for (key, value) in headers { request.setValue("\(value)", forHTTPHeaderField: key) }
                guard let (location, response) = try? await self.download(request, index: index + 1, total: files.count),
                      let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
                    return call.reject("The site could not send the files")
                }
                let name = ((file["name"] as? String) ?? http.suggestedFilename ?? "photo").replacingOccurrences(of: "/", with: "_")
                let target = self.staged(index, name)
                let slot = target.deletingLastPathComponent()
                try? FileManager.default.removeItem(at: slot)
                try? FileManager.default.createDirectory(at: slot, withIntermediateDirectories: true)
                try? FileManager.default.moveItem(at: location, to: target)
                downloaded.append(target)
            }
            guard !downloaded.isEmpty else { return call.reject("Nothing to share") }
            let items = downloaded
            await MainActor.run { self.present(items, call) }
        }
    }

    private func download(_ request: URLRequest, index: Int, total: Int) async throws -> (URL, URLResponse) {
        try await withCheckedThrowingContinuation { continuation in
            var watch: NSKeyValueObservation?
            let task = downloads.downloadTask(with: request) { location, response, error in
                watch?.invalidate()
                guard let location = location, let response = response else {
                    return continuation.resume(throwing: error ?? URLError(.badServerResponse))
                }
                let kept = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
                do {
                    try FileManager.default.moveItem(at: location, to: kept)
                    continuation.resume(returning: (kept, response))
                } catch {
                    continuation.resume(throwing: error)
                }
            }
            var shown = -2
            watch = task.progress.observe(\.fractionCompleted) { [weak self] progress, _ in
                let percent = progress.totalUnitCount > 0 ? Int(progress.fractionCompleted * 100) : -1
                guard percent != shown else { return }
                shown = percent
                self?.notifyListeners("shareProgress", data: ["index": index, "total": total, "percent": percent])
            }
            task.resume()
        }
    }

    private func share(_ file: URL, _ call: CAPPluginCall) {
        present([file], call)
    }

    private func present(_ files: [URL], _ call: CAPPluginCall) {
        guard let controller = bridge?.viewController else { return call.reject("Nothing to show the file in") }
        let sheet = UIActivityViewController(activityItems: files, applicationActivities: nil)
        sheet.popoverPresentationController?.sourceView = controller.view
        let folder = shareFolder, staging = staging
        sheet.completionWithItemsHandler = { activity, _, _, _ in
            AppLock.shared.showingSheet = false
            if activity != .copyToPasteboard { staging.async { try? FileManager.default.removeItem(at: folder) } }
        }
        AppLock.shared.showingSheet = true
        controller.present(sheet, animated: true)
        call.resolve()
    }
}
