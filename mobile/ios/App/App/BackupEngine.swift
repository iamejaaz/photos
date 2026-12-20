import BackgroundTasks
import CryptoKit
import Foundation
import ImageIO
import Network
import Photos
import UniformTypeIdentifiers

final class BackupEngine: NSObject, PHPhotoLibraryChangeObserver {
    static let shared = BackupEngine()
    static let taskIdentifier = "io.frappe.photos.backup"
    private static let batch = 25

    private let store = BackupStore.shared
    private let monitor = NWPathMonitor()
    private var path: NWPath?
    private var task: Task<Void, Never>?
    private var watching = false
    private var changed: DispatchWorkItem?
    private var changedWhileRunning = false
    var onStatus: (() -> Void)?

    var running: Bool { task != nil }

    private override init() {
        super.init()
        monitor.pathUpdateHandler = { [weak self] path in self?.path = path }
        monitor.start(queue: DispatchQueue(label: "photos.backup.network"))
    }

    func register() {
        BGTaskScheduler.shared.register(forTaskWithIdentifier: Self.taskIdentifier, using: .main) { task in
            guard let task = task as? BGProcessingTask else { return task.setTaskCompleted(success: false) }
            self.schedule()
            let run = self.start()
            task.expirationHandler = { run?.cancel() }
            Task {
                await run?.value
                task.setTaskCompleted(success: true)
            }
        }
    }

    func schedule() {
        guard store.signedIn, store.enabled else {
            BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: Self.taskIdentifier)
            return
        }
        let request = BGProcessingTaskRequest(identifier: Self.taskIdentifier)
        request.requiresNetworkConnectivity = true
        request.earliestBeginDate = Date(timeIntervalSinceNow: 15 * 60)
        try? BGTaskScheduler.shared.submit(request)
    }

    @discardableResult
    func start() -> Task<Void, Never>? {
        dispatchPrecondition(condition: .onQueue(.main))
        if let task = task { return task }
        guard store.signedIn, store.enabled, permission == "granted" || permission == "partial" else { return nil }
        guard store.vaultKey != nil else {
            store.finished("Unlock encrypted photos to resume backup")
            return nil
        }
        if !watching {
            watching = true
            PHPhotoLibrary.shared().register(self)
        }
        if store.wifiOnly, path?.isExpensive == true { return nil }
        let run = Task {
            await self.run()
            await MainActor.run {
                self.task = nil
                self.onStatus?()
                if self.changedWhileRunning {
                    self.changedWhileRunning = false
                    self.start()
                }
            }
        }
        task = run
        onStatus?()
        return run
    }

    func photoLibraryDidChange(_ change: PHChange) {
        DispatchQueue.main.async {
            self.changed?.cancel()
            let work = DispatchWorkItem {
                if self.task == nil { self.start() } else { self.changedWhileRunning = true }
            }
            self.changed = work
            DispatchQueue.main.asyncAfter(deadline: .now() + 2, execute: work)
        }
    }

    var permission: String {
        switch PHPhotoLibrary.authorizationStatus(for: .readWrite) {
        case .authorized: return "granted"
        case .limited: return "partial"
        case .denied, .restricted: return "denied"
        default: return "prompt"
        }
    }

    private func run() async {
        let client = BackupClient(store: store)
        guard let vault = store.vaultKey, client.active else { return }
        var skipped: String?
        do {
            let folder = try await client.uploadFolder()
            let items = assets()
            let pending = items.filter { !store.isDone(key($0)) }
            var done = items.count - pending.count
            store.progress(total: items.count, done: done)
            emit()
            for start in stride(from: 0, to: pending.count, by: Self.batch) {
                guard !Task.isCancelled, client.active else { return }
                let slice = Array(pending[start..<min(pending.count, start + Self.batch)])
                var exported: [(PHAsset, URL, String, String, String)] = []
                defer { exported.forEach { try? FileManager.default.removeItem(at: $0.1) } }
                for asset in slice {
                    guard !Task.isCancelled, client.active else { return }
                    guard let (file, name, mime) = try? await export(asset) else {
                        skipped = "Could not read a photo for backup"
                        continue
                    }
                    guard let hash = try? sha1(file) else {
                        skipped = "Could not read a photo for backup"
                        try? FileManager.default.removeItem(at: file)
                        continue
                    }
                    exported.append((asset, file, name, mime, VaultPhoto.title(hash, vault)))
                }
                if exported.isEmpty { continue }
                var wanted = try await client.missing(exported.map { $0.4 })
                for (asset, file, name, mime, title) in exported {
                    guard !Task.isCancelled, client.active else { return }
                    if wanted.contains(title) {
                        let target = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
                        defer { try? FileManager.default.removeItem(at: target) }
                        do {
                            try autoreleasepool {
                                try VaultPhoto.encrypt(file, to: target, name: name, mime: mime, date: asset.creationDate ?? Date(), title: title, key: vault)
                            }
                            try await client.upload(folder: folder, name: title, file: target)
                            wanted.remove(title)
                        } catch BackupError.rejected(let message) {
                            skipped = message
                            continue
                        }
                    }
                    guard client.active else { return }
                    store.markDone(key(asset), hash: title)
                    done += 1
                    store.progress(total: items.count, done: done)
                    emit()
                }
            }
            store.finished(skipped)
        } catch {
            if client.active { store.finished(error.localizedDescription) }
        }
        schedule()
    }

    func freeable() async throws -> (assets: [PHAsset], bytes: Int64) {
        ([], 0)
    }

    private func primaryResource(_ asset: PHAsset) -> (PHAssetResource, String)? {
        let resources = PHAssetResource.assetResources(for: asset)
        let preferred: [PHAssetResourceType] = [.fullSizePhoto, .photo]
        guard let resource = preferred.lazy.compactMap({ type in resources.first { $0.type == type } }).first else {
            return nil
        }
        return (resource, resource.originalFilename)
    }

    func assets() -> [PHAsset] {
        let options = PHFetchOptions()
        options.sortDescriptors = [NSSortDescriptor(key: "creationDate", ascending: false)]
        options.predicate = NSPredicate(format: "mediaType == %d", PHAssetMediaType.image.rawValue)
        let result = PHAsset.fetchAssets(with: options)
        var assets: [PHAsset] = []
        result.enumerateObjects { asset, _, _ in
            assets.append(asset)
        }
        return assets
    }

    func key(_ asset: PHAsset) -> String {
        "\(asset.localIdentifier):\(Int(asset.modificationDate?.timeIntervalSince1970 ?? 0))"
    }

    private func export(_ asset: PHAsset) async throws -> (URL, String, String) {
        guard let (resource, name) = primaryResource(asset) else { throw BackupError.failed("The photo could not be read") }
        let file = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let options = PHAssetResourceRequestOptions()
        options.isNetworkAccessAllowed = true
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            PHAssetResourceManager.default().writeData(for: resource, toFile: file, options: options) { error in
                if let error = error {
                    try? FileManager.default.removeItem(at: file)
                    continuation.resume(throwing: error)
                } else { continuation.resume() }
            }
        }
        let mime = UTType(resource.uniformTypeIdentifier)?.preferredMIMEType
            ?? UTType(filenameExtension: (name as NSString).pathExtension)?.preferredMIMEType
            ?? "application/octet-stream"
        return (file, name, mime)
    }

    private func sha1(_ file: URL) throws -> String {
        let handle = try FileHandle(forReadingFrom: file)
        defer { try? handle.close() }
        var hasher = Insecure.SHA1()
        while true {
            let data = handle.readData(ofLength: 1 << 20)
            if data.isEmpty { break }
            hasher.update(data: data)
        }
        return hasher.finalize().map { String(format: "%02x", $0) }.joined()
    }

    private func emit() {
        DispatchQueue.main.async { self.onStatus?() }
    }
}

enum VaultPhoto {
    static func title(_ hash: String, _ key: SymmetricKey) -> String {
        let mac = HMAC<SHA256>.authenticationCode(for: Data(("PHE1:dedup:" + hash).utf8), using: key)
        return mac.map { String(format: "%02x", $0) }.joined() + ".penc"
    }

    static func encrypt(_ file: URL, to target: URL, name: String, mime: String, date: Date, title: String, key: SymmetricKey) throws {
        let jpeg = NSMutableData()
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageIfAbsent: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: 480,
        ]
        guard mime.hasPrefix("image/"), let source = CGImageSourceCreateWithURL(file as CFURL, nil),
              let thumb = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary),
              let destination = CGImageDestinationCreateWithData(jpeg, "public.jpeg" as CFString, 1, nil) else {
            throw BackupError.rejected("Cannot create the encrypted photo thumbnail")
        }
        CGImageDestinationAddImage(destination, thumb, [kCGImageDestinationLossyCompressionQuality: 0.8] as CFDictionary)
        guard CGImageDestinationFinalize(destination) else { throw BackupError.rejected("Cannot encode the photo thumbnail") }
        let bytes = try Data(contentsOf: file, options: .mappedIfSafe)
        let metadata = try JSONSerialization.data(withJSONObject: [
            "name": name, "mime": mime, "date": Int64(date.timeIntervalSince1970 * 1000),
            "size": bytes.count, "thumb": jpeg.base64EncodedString(),
        ])
        guard let preview = try AES.GCM.seal(metadata, using: key, authenticating: Data(("PHE1:preview:" + title).utf8)).combined,
              preview.count <= 524288,
              let original = try AES.GCM.seal(bytes, using: key, authenticating: Data(("PHE1:original:" + title).utf8)).combined else {
            throw BackupError.rejected("Cannot encrypt this photo")
        }
        var header = Data("PHE1".utf8)
        withUnsafeBytes(of: UInt32(preview.count).bigEndian) { header.append(contentsOf: $0) }
        header.append(preview)
        try header.write(to: target)
        let output = try FileHandle(forWritingTo: target)
        defer { try? output.close() }
        try output.seekToEnd()
        try output.write(contentsOf: original)
    }
}
