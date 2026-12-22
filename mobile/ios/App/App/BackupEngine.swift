import AVFoundation
import BackgroundTasks
import CryptoKit
import Foundation
import ImageIO
import Network
import Photos
import Sodium
import UniformTypeIdentifiers
import UIKit

final class BackupEngine: NSObject, PHPhotoLibraryChangeObserver {
    static let shared = BackupEngine()
    static let taskIdentifier = "io.frappe.photos.backup"
    private let staging = FileManager.default.temporaryDirectory.appendingPathComponent("photos-backup-v2", isDirectory: true)

    private let store = BackupStore.shared
    private let monitor = NWPathMonitor()
    private var wifiAvailable: Bool?
    private var runningWifiOnly = false
    private var task: Task<Void, Never>?
    private var watching = false
    private var changed: DispatchWorkItem?
    private var changedWhileRunning = false
    private var backgrounded = true
    private var extensionID = UIBackgroundTaskIdentifier.invalid
    private var deadline: DispatchWorkItem?
    var onStatus: (() -> Void)?

    var network: String {
        let path = monitor.currentPath
        guard path.status == .satisfied else { return "none" }
        return path.usesInterfaceType(.wifi) && !path.isExpensive && !path.isConstrained ? "wifi" : "mobile"
    }

    var running: Bool { task != nil }

    private override init() {
        super.init()
        monitor.pathUpdateHandler = { [weak self] path in
            self?.networkChanged(wifiAvailable: path.status == .satisfied && path.usesInterfaceType(.wifi) && !path.isExpensive && !path.isConstrained)
        }
        monitor.start(queue: .main)
    }

    private func networkChanged(wifiAvailable available: Bool) {
        let previous = wifiAvailable
        wifiAvailable = available
        guard store.wifiOnly else { return }
        if !available {
            task?.cancel()
        } else if previous == false && !backgrounded {
            if task == nil { start() }
            else if task?.isCancelled == true { changedWhileRunning = true }
        }
    }

    func register() {
        // Discard a previous process's interrupted staging even after sign-out
        // or PhotoKit permission changes. Called once at process launch.
        try? FileManager.default.removeItem(at: staging)
        BGTaskScheduler.shared.register(forTaskWithIdentifier: Self.taskIdentifier, using: .main) { task in
            guard let task = task as? BGProcessingTask else { return task.setTaskCompleted(success: false) }
            self.schedule()
            let run = self.start(scheduled: true)
            task.expirationHandler = { run?.cancel() }
            Task {
                await run?.value
                task.setTaskCompleted(success: run != nil && run?.isCancelled == false && self.store.lastError.isEmpty)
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

    // UIKit grants a short extension to an in-flight foreground backup. Scheduled
    // processing has its own expiration handler and can run for much longer.
    @MainActor func enteredBackground() {
        backgrounded = true
        guard let run = task, extensionID == .invalid else { return }
        let app = UIApplication.shared
        extensionID = app.beginBackgroundTask(withName: "Photos backup") {
            guard self.extensionID != .invalid else { return }
            run.cancel()
            self.endExtension()
        }
        guard extensionID != .invalid else { run.cancel(); return }
        checkDeadline(run)
    }

    // UIKit may report unlimited time during the transition. Recheck until
    // the budget is finite and leave seven seconds to remove staged files.
    @MainActor private func checkDeadline(_ run: Task<Void, Never>) {
        let seconds = UIApplication.shared.backgroundTimeRemaining
        guard seconds > 7 else { run.cancel(); return }
        let cutoff = DispatchWorkItem { self.checkDeadline(run) }
        deadline = cutoff
        DispatchQueue.main.asyncAfter(deadline: .now() + min(5, seconds - 7), execute: cutoff)
    }

    @MainActor private func endExtension() {
        deadline?.cancel()
        deadline = nil
        guard extensionID != .invalid else { return }
        UIApplication.shared.endBackgroundTask(extensionID)
        extensionID = .invalid
    }

    @MainActor func enteredForeground() {
        backgrounded = false
        endExtension()
        if task?.isCancelled == true { changedWhileRunning = true }
    }

    @discardableResult
    func start(scheduled: Bool = false) -> Task<Void, Never>? {
        dispatchPrecondition(condition: .onQueue(.main))
        let wifiOnly = store.wifiOnly
        if let task = task {
            // Recreate the session when the user changes its network policy.
            if runningWifiOnly != wifiOnly {
                changedWhileRunning = true
                task.cancel()
            }
            return task
        }
        guard scheduled || !backgrounded else { return nil }
        guard store.signedIn, store.enabled else { return nil }
        guard store.vaultKey != nil else {
            store.finished("Unlock Photos to resume backup")
            return nil
        }
        let canReadDevice = permission == "granted" || permission == "partial"
        if canReadDevice && !watching {
            watching = true
            PHPhotoLibrary.shared().register(self)
        }

        if !scheduled { schedule() }
        guard !wifiOnly || wifiAvailable != false else { return nil }
        runningWifiOnly = wifiOnly
        let run = Task { @MainActor in
            // A cold scheduled launch can precede the monitor's first callback.
            while self.wifiAvailable == nil && !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 100_000_000)
            }
            if !Task.isCancelled && (!wifiOnly || self.wifiAvailable == true) {
                if canReadDevice { await self.run(wifiOnly: wifiOnly) }
                if self.network == "wifi" && !Task.isCancelled {
                    await self.copyLibrary()
                }
            }
            self.endExtension()
            self.task = nil
            self.onStatus?()
            if self.changedWhileRunning {
                self.changedWhileRunning = false
                if !self.backgrounded { self.start() }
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
                guard !self.backgrounded else { return }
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

    private func prepareStaging() throws {
        let manager = FileManager.default
        if manager.fileExists(atPath: staging.path) { try manager.removeItem(at: staging) }
        try manager.createDirectory(at: staging, withIntermediateDirectories: false,
            attributes: [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication])
    }

    private func run(wifiOnly: Bool) async {
        let client = BackupClient(store: store, wifiOnly: wifiOnly)
        guard let vault = client.vault, client.active else { return }
        defer {
            if Task.isCancelled {
                try? client.ifActive(evenIfCancelled: true) {
                    store.finished("Backup interrupted. Resume to finish pending items.")
                }
            }
        }
        var skipped: String?
        do {
            let manager = FileManager.default
            try prepareStaging()
            defer { try? manager.removeItem(at: staging) }
            let folder = try await client.uploadFolder()
            try Task.checkCancellation()
            let items = assets()
            let pending = try items.filter {
                try Task.checkCancellation()
                return !store.isDone(key($0))
            }
            var done = items.count - pending.count
            try client.ifActive { store.progress(total: items.count, done: done) }
            emit()
            var cursor = 0
            while cursor < pending.count {
                var batch: [(asset: PHAsset, file: URL, name: String, mime: String, title: String, size: Int)] = []
                var stagedBytes = 0
                defer { batch.forEach { try? manager.removeItem(at: $0.file) } }
                while cursor < pending.count, batch.count < 25, stagedBytes < 64 * 1024 * 1024 {
                    guard client.active else { return }
                    let asset = pending[cursor]
                    if asset.mediaType == .video && !batch.isEmpty { break }
                    cursor += 1
                    guard let (file, name, mime) = try? await export(asset) else {
                        skipped = "Could not read an item for backup"
                        continue
                    }
                    let title = VaultPhoto.title(try VaultPhoto.digest(file), vault)
                    let size = try file.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0
                    batch.append((asset, file, name, mime, title, size))
                    stagedBytes += size
                    if asset.mediaType == .video { break }
                }
                if batch.isEmpty { continue }
                var wanted = try await client.missing(batch.map { $0.title })
                for (asset, file, name, mime, title, size) in batch {
                    guard client.active else { return }
                    if asset.mediaType == .video && !store.includeVideos { continue }
                    do {
                        guard size > 0 else {
                            throw BackupError.rejected("Cannot check source size")
                        }
                        if wanted.contains(title) {
                            let target = staging.appendingPathComponent(UUID().uuidString)
                            defer { try? manager.removeItem(at: target) }
                            try await VaultPhoto.encrypt(file, to: target, name: name, mime: mime,
                                date: asset.creationDate ?? Date(), title: title, key: vault,
                                width: asset.pixelWidth, height: asset.pixelHeight, duration: asset.duration)
                            try manager.removeItem(at: file)
                            try await client.confirm(folder: folder, name: title, size: size, upload: target)
                            wanted.remove(title)
                        } else {
                            try await client.confirm(folder: folder, name: title, size: size, upload: nil)
                        }
                        try client.ifActive {
                            store.markDone(key(asset), hash: title)
                            done += 1
                            store.progress(total: items.count, done: done)
                        }
                        emit()
                    } catch BackupError.rejected(let message) {
                        skipped = message
                    }
                }
            }
            try client.ifActive { store.finished(skipped) }
        } catch {
            if client.active { store.finished("Backup paused. Check your connection and available space.") }
        }
    }

    // Run after device backups. A dedicated unmetered session keeps copies
    // off cellular even when the user allows mobile data for new uploads.
    private func copyLibrary() async {
        let client = BackupClient(store: store, wifiOnly: true)
        let manager = FileManager.default
        do {
            try prepareStaging()
            defer { try? manager.removeItem(at: staging) }
            var failures = 0
            while client.active && network == "wifi" {
                let rows = try await client.pending(after: store.copyCursor)
                if rows.isEmpty {
                    try client.ifActive { store.copyCursor = "" }
                    return
                }
                for row in rows {
                    guard client.active && network == "wifi" else { return }
                    if await MainActor.run(body: { self.changedWhileRunning }) { return }
                    do {
                        try await client.copy(row, staging: staging)
                    } catch {
                        guard client.active else { return }
                        failures += 1
                    }
                    // Unverified rows remain pending on the server. Advance
                    // past undecodable files and retry after the cursor wraps.
                    try client.ifActive { store.copyCursor = row.name }
                    if failures >= 3 { return }
                }
            }
        } catch {
            // The next scheduled wake resumes from the last completed item.
            return
        }
    }

    private func primaryResource(_ asset: PHAsset) -> (PHAssetResource, String)? {
        let resources = PHAssetResource.assetResources(for: asset)
        let preferred: [PHAssetResourceType] = asset.mediaType == .video ? [.fullSizeVideo, .video] : [.fullSizePhoto, .photo]
        guard let resource = preferred.lazy.compactMap({ type in resources.first { $0.type == type } }).first else {
            return nil
        }
        return (resource, resource.originalFilename)
    }

    func assets() -> [PHAsset] {
        let options = PHFetchOptions()
        options.sortDescriptors = [NSSortDescriptor(key: "creationDate", ascending: false)]
        let types: [PHAssetMediaType] = store.includeVideos ? [.image, .video] : [.image]
        options.predicate = NSPredicate(format: "mediaType IN %@", types.map { $0.rawValue })
        let result = PHAsset.fetchAssets(with: options)
        var assets: [PHAsset] = []
        result.enumerateObjects { asset, _, stop in
            if Task.isCancelled { stop.pointee = true; return }
            assets.append(asset)
        }
        return assets
    }

    func key(_ asset: PHAsset) -> String {
        "\(asset.localIdentifier):\(Int(asset.modificationDate?.timeIntervalSince1970 ?? 0))"
    }

    private func export(_ asset: PHAsset) async throws -> (URL, String, String) {
        guard let (resource, name) = primaryResource(asset) else { throw BackupError.failed("The photo could not be read") }
        let suffix = UTType(resource.uniformTypeIdentifier)?.preferredFilenameExtension ?? "bin"
        let file = staging.appendingPathComponent(UUID().uuidString).appendingPathExtension(suffix)
        let options = PHAssetResourceRequestOptions()
        options.isNetworkAccessAllowed = true
        let manager = PHAssetResourceManager.default()
        guard FileManager.default.createFile(atPath: file.path, contents: nil) else {
            throw BackupError.failed("Cannot stage photo")
        }
        do {
            let output = try FileHandle(forWritingTo: file)
            // PhotoKit delivers serial chunks. Write each before the callback returns.
            try await VaultPhoto.request { (finish: @escaping (Result<Void, Error>) -> Void) in
                let id = manager.requestData(for: resource, options: options) { bytes in
                    do { try output.write(contentsOf: bytes) }
                    catch { finish(.failure(error)) }
                } completionHandler: { error in
                    if let error { finish(.failure(error)) }
                    else { finish(Result { try output.close() }) }
                }
                return { manager.cancelDataRequest(id) }
            }
        } catch {
            try? FileManager.default.removeItem(at: file)
            throw error
        }
        let mime = UTType(resource.uniformTypeIdentifier)?.preferredMIMEType
            ?? UTType(filenameExtension: (name as NSString).pathExtension)?.preferredMIMEType
            ?? "application/octet-stream"
        return (file, name, mime)
    }

    private func emit() {
        DispatchQueue.main.async { self.onStatus?() }
    }
}

enum VaultPhoto {
    private static let block = 4 * 1024 * 1024
    private static let formats: Set<String> = [
        "image/jpeg", "image/jpg", "image/png", "image/gif", "image/bmp", "image/webp", "image/avif",
        "image/heic", "image/heif", "image/heic-sequence", "image/heif-sequence", "image/tiff",
        "image/x-adobe-dng", "image/dng", "video/mp4", "video/quicktime", "video/webm",
        "video/x-matroska", "video/x-m4v", "video/mpeg", "video/3gpp", "video/3gpp2", "video/x-msvideo", "video/mp2t",
    ]

    static func digest(_ file: URL) throws -> String {
        let handle = try FileHandle(forReadingFrom: file)
        defer { try? handle.close() }
        var hash = SHA256()
        while let data = try handle.read(upToCount: block), !data.isEmpty {
            try Task.checkCancellation()
            hash.update(data: data)
        }
        return hash.finalize().map { String(format: "%02x", $0) }.joined()
    }

    static func title(_ hash: String, _ key: SymmetricKey) -> String {
        let mac = HMAC<SHA256>.authenticationCode(for: Data(("PHS1:dedup:" + hash).utf8), using: key)
        return mac.map { String(format: "%02x", $0) }.joined() + ".penc"
    }

    private typealias Stream = SecretStream.XChaCha20Poly1305
    private static let stream = Sodium().secretStream.xchacha20poly1305
    private static let aead = Sodium().aead.xchacha20poly1305ietf
    private static let wrappedSize = aead.NonceBytes + Stream.KeyBytes + aead.ABytes

    private static func seal(_ data: [UInt8], key: [UInt8], context: String) throws -> Data {
        guard let packet: [UInt8] = aead.encrypt(message: data, secretKey: key, additionalData: Array(("PHS1:" + context).utf8)) else {
            throw BackupError.rejected("Cannot encrypt media")
        }
        return Data(packet)
    }

    static func maximumLength(_ size: Int) -> Int64 {
        Int64(size + 8 + 524288 + Stream.HeaderBytes + Stream.ABytes * ((size + block - 1) / block))
    }

    static func verify(_ file: URL, title: String, size: Int, key: SymmetricKey) throws {
        let failure = BackupError.rejected("Invalid encrypted backup")
        let handle = try FileHandle(forReadingFrom: file)
        defer { try? handle.close() }
        func read(_ count: Int) throws -> Data {
            guard let bytes = try handle.read(upToCount: count), bytes.count == count else { throw failure }
            return bytes
        }
        func open(_ packet: Data, _ key: [UInt8], _ context: String) throws -> [UInt8] {
            guard let bytes = aead.decrypt(nonceAndAuthenticatedCipherText: Array(packet), secretKey: key,
                                           additionalData: Array(("PHS1:" + context).utf8)) else { throw failure }
            return bytes
        }
        try Task.checkCancellation()
        let id = String(title.dropLast(5))
        guard size > 0, try read(4) == Data("PHS1".utf8) else { throw failure }
        let length = try read(4).reduce(0) { $0 * 256 + Int($1) }
        let prefix = 64 + wrappedSize
        guard length > prefix + aead.NonceBytes + aead.ABytes, length <= 524288,
              try read(64) == Data(id.utf8) else { throw failure }
        var master = key.withUnsafeBytes { Array($0) }
        defer { Sodium().utils.zero(&master) }
        var fileKey = try open(read(wrappedSize), master, "key:" + id)
        defer { Sodium().utils.zero(&fileKey) }
        let preview = try open(read(length - prefix), fileKey, "preview:" + id)
        guard validPreview(Data(preview), size: size),
              let reader = stream.initPull(secretKey: fileKey, header: Array(try read(Stream.HeaderBytes))) else { throw failure }
        let checksum = try hashChunks(size: size) { length, expected in
            guard let (bytes, tag) = reader.pull(cipherText: Array(try read(length + Stream.ABytes))),
                  tag == expected else { throw failure }
            return Data(bytes)
        }
        guard try handle.read(upToCount: 1)?.isEmpty != false, Self.title(checksum, key) == title else { throw failure }
    }

    private static func hashChunks(size: Int, process: (Int, Stream.Tag) throws -> Data) throws -> String {
        var hash = SHA256()
        for offset in stride(from: 0, to: size, by: block) {
            try Task.checkCancellation()
            try autoreleasepool {
                let count = min(block, size - offset)
                hash.update(data: try process(count, offset + count == size ? .FINAL : .MESSAGE))
            }
        }
        return hash.finalize().map { String(format: "%02x", $0) }.joined()
    }

    private struct Preview: Codable {
        let name, mime, thumb: String
        let size, width, height, date: Int
        let duration: Double
    }

    static func validPreview(_ data: Data, size: Int) -> Bool {
        guard String(data: data, encoding: .utf8) != nil,
              let preview = try? JSONDecoder().decode(Preview.self, from: data) else { return false }
        return validPreview(preview, size: size)
    }

    private static func validPreview(_ p: Preview, size: Int) -> Bool {
        let maxInteger = 9_007_199_254_740_991
        guard !p.name.isEmpty, p.name.rangeOfCharacter(from: CharacterSet(charactersIn: "/\\\0")) == nil,
              formats.contains(p.mime), (1...maxInteger).contains(p.size), p.size == size,
              (1...maxInteger).contains(p.width), (1...maxInteger).contains(p.height),
              (-maxInteger...maxInteger).contains(p.date), p.duration.isFinite,
              p.mime.hasPrefix("video/") ? p.duration > 0 : p.duration == 0,
              p.thumb.hasPrefix("/9j/"), let jpeg = Data(base64Encoded: p.thumb),
              jpeg.suffix(2) == Data([0xff, 0xd9]), jpeg.base64EncodedString() == p.thumb else { return false }
        return true
    }

    // A cancelled task must not wait for a late PhotoKit or AVFoundation callback.
    static func request<T>(_ start: (@escaping (Result<T, Error>) -> Void) -> @Sendable () -> Void) async throws -> T {
        try Task.checkCancellation()
        let result = AsyncThrowingStream<T, Error> { stream in
            let cancel = start { value in
                stream.yield(with: value)
                stream.finish()
            }
            stream.onTermination = { reason in
                if case .finished(nil) = reason { return }
                cancel()
            }
        }
        var iterator = result.makeAsyncIterator()
        guard let value = try await iterator.next() else { throw CancellationError() }
        try Task.checkCancellation()
        return value
    }

    private static func thumbnail(_ file: URL, video: Bool) async throws -> String {
        let image: CGImage
        if video {
            let frames = AVAssetImageGenerator(asset: AVURLAsset(url: file))
            frames.appliesPreferredTrackTransform = true
            frames.maximumSize = CGSize(width: 480, height: 480)
            image = try await request { finish in
                frames.generateCGImagesAsynchronously(forTimes: [NSValue(time: .zero)]) { _, frame, _, _, _ in
                    if let frame { finish(.success(frame)) }
                    else { finish(.failure(BackupError.rejected("Cannot read a video frame"))) }
                }
                return { frames.cancelAllCGImageGeneration() }
            }
        } else {
            let options: [CFString: Any] = [
                kCGImageSourceCreateThumbnailFromImageAlways: true,
                kCGImageSourceCreateThumbnailWithTransform: true,
                kCGImageSourceThumbnailMaxPixelSize: 480,
            ]
            guard let source = CGImageSourceCreateWithURL(file as CFURL, nil),
                  let photo = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else {
                throw BackupError.rejected("Cannot read a photo")
            }
            image = photo
        }
        let jpeg = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(jpeg, "public.jpeg" as CFString, 1, nil) else {
            throw BackupError.rejected("Cannot create thumbnail")
        }
        CGImageDestinationAddImage(destination, image, [kCGImageDestinationLossyCompressionQuality: 0.8] as CFDictionary)
        guard CGImageDestinationFinalize(destination) else { throw BackupError.rejected("Cannot encode thumbnail") }
        return jpeg.base64EncodedString()
    }

    static func encryptSource(_ file: URL, to target: URL, row: BackupClient.Source, title: String, key: SymmetricKey) async throws {
        let invalid = BackupError.rejected("Cannot read original metadata")
        let parser = DateFormatter()
        parser.locale = Locale(identifier: "en_US_POSIX")
        parser.dateFormat = "yyyy-MM-dd HH:mm:ss"
        let parts = row.taken.split(separator: ".", maxSplits: 1)
        guard let stamp = parts.first,
              let base = parser.date(from: stamp.replacingOccurrences(of: "T", with: " ")) else { throw invalid }
        var date = base
        if parts.count == 2 {
            guard let fraction = Double("0." + parts[1]), (0..<1).contains(fraction) else { throw invalid }
            date.addTimeInterval(fraction)
        }
        let width: Int, height: Int, duration: Double
        if row.mime.hasPrefix("video/") {
            let asset = AVURLAsset(url: file)
            guard let track = try await asset.loadTracks(withMediaType: .video).first else { throw invalid }
            let size = try await track.load(.naturalSize)
            let transform = try await track.load(.preferredTransform)
            let bounds = size.applying(transform)
            guard let w = Int(exactly: abs(bounds.width.rounded())), let h = Int(exactly: abs(bounds.height.rounded())) else { throw invalid }
            width = w
            height = h
            duration = try await asset.load(.duration).seconds
        } else {
            guard let image = CGImageSourceCreateWithURL(file as CFURL, nil),
                  let info = CGImageSourceCopyPropertiesAtIndex(image, 0, nil) as? [CFString: Any],
                  let w = info[kCGImagePropertyPixelWidth] as? Int,
                  let h = info[kCGImagePropertyPixelHeight] as? Int else { throw invalid }
            let rotated = (info[kCGImagePropertyOrientation] as? Int ?? 1) >= 5
            width = rotated ? h : w
            height = rotated ? w : h
            duration = 0
        }
        try await encrypt(file, to: target, name: row.title, mime: row.mime, date: date,
                          title: title, key: key, width: width, height: height, duration: duration)
    }

    static func encrypt(_ file: URL, to target: URL, name: String, mime: String, date: Date, title: String, key: SymmetricKey, width: Int, height: Int, duration: Double) async throws {
        try Task.checkCancellation()
        let video = mime.hasPrefix("video/")
        let input = try FileHandle(forReadingFrom: file)
        defer { try? input.close() }
        let size = try input.seekToEnd()
        try input.seek(toOffset: 0)
        guard formats.contains(mime), size > 0, size <= 9_007_199_254_740_991 else {
            throw BackupError.rejected("Unsupported media")
        }
        let previewData = Preview(name: name, mime: mime, thumb: try await thumbnail(file, video: video),
                                  size: Int(size), width: width, height: height,
                                  date: Int(date.timeIntervalSince1970 * 1000), duration: video ? duration : 0)
        guard validPreview(previewData, size: Int(size)) else { throw BackupError.rejected("Invalid preview metadata") }
        let metadata = try JSONEncoder().encode(previewData)
        let id = String(title.dropLast(5))
        var master = key.withUnsafeBytes { Array($0) }
        var fileKey = aead.key()
        defer {
            Sodium().utils.zero(&master)
            Sodium().utils.zero(&fileKey)
        }
        guard let writer = stream.initPush(secretKey: fileKey) else {
            throw BackupError.rejected("Cannot encrypt media")
        }
        var preview = Data(id.utf8)
        try preview.append(seal(fileKey, key: master, context: "key:" + id))
        try preview.append(seal(Array(metadata), key: fileKey, context: "preview:" + id))
        guard preview.count <= 524288 else { throw BackupError.rejected("Thumbnail is too large") }
        var header = Data("PHS1".utf8)
        withUnsafeBytes(of: UInt32(preview.count).bigEndian) { header.append(contentsOf: $0) }
        header.append(preview)
        header.append(contentsOf: writer.header())
        try header.write(to: target)
        let output = try FileHandle(forWritingTo: target)
        defer { try? output.close() }
        try output.seekToEnd()
        let checksum = try hashChunks(size: Int(size)) { length, tag in
            guard let data = try input.read(upToCount: length), data.count == length else { throw BackupError.rejected("Media changed during backup") }
            guard let packet = writer.push(message: Array(data), tag: tag) else { throw BackupError.rejected("Cannot encrypt media") }
            try output.write(contentsOf: Data(packet))
            return data
        }
        guard try input.seekToEnd() == size, Self.title(checksum, key) == title else { throw BackupError.rejected("Media changed during backup") }
    }
}
