import AVFoundation
import BackgroundTasks
import Clibsodium
import CoreLocation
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
    static let refreshIdentifier = "io.frappe.photos.refresh"
    private static let maxDropsInRow = 3
    private static let resumable = 8 * 1024 * 1024
    private static let uploadLife: TimeInterval = 24 * 60 * 60
    private let staging = FileManager.default.temporaryDirectory.appendingPathComponent("photos-backup-v2", isDirectory: true)

    private let store = BackupStore.shared
    private let monitor = NWPathMonitor()
    private var online: Bool?
    private var wifiAvailable: Bool?
    private var runningWifiOnly = false
    private var allowMobileData = false
    private var runningBrief = false
    private var runningSkippedFolders = Set<String>()
    private var task: Task<Void, Never>?
    private var watching = false
    private var changed: DispatchWorkItem?
    private var changedWhileRunning = false
    private var backgrounded = true
    private var extensionID = UIBackgroundTaskIdentifier.invalid
    private var deadline: DispatchWorkItem?
    private var largeRun = false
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
            self?.networkChanged(online: path.status == .satisfied, wifiAvailable: path.status == .satisfied && path.usesInterfaceType(.wifi) && !path.isExpensive)
        }
        monitor.start(queue: .main)
        for name in [UIDevice.batteryLevelDidChangeNotification, UIDevice.batteryStateDidChangeNotification] {
            NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
                Task { @MainActor in self?.updateScreen() }
            }
        }
    }

    @MainActor private func updateScreen() {
        let device = UIDevice.current
        device.isBatteryMonitoringEnabled = largeRun
        let low = device.batteryState == .unplugged && device.batteryLevel <= 0.2
        UIApplication.shared.isIdleTimerDisabled = largeRun && !backgrounded && !low
    }

    private func networkChanged(online: Bool, wifiAvailable: Bool) {
        let wifiOnly = store.wifiOnly && !allowMobileData
        let previous = wifiOnly ? self.wifiAvailable : self.online
        let available = wifiOnly ? wifiAvailable : online
        self.online = online
        self.wifiAvailable = wifiAvailable
        if !available {
            if wifiOnly { task?.cancel() }
        } else if previous == false && !backgrounded {
            if task == nil { start() }
            else if !wifiOnly || task?.isCancelled == true { changedWhileRunning = true }
        }
    }

    func register() {
        BGTaskScheduler.shared.register(forTaskWithIdentifier: Self.taskIdentifier, using: .main) { task in
            guard let task = task as? BGProcessingTask else { return task.setTaskCompleted(success: false) }
            self.schedule()
            var expired = false
            var run = self.runningBrief ? self.task : nil
            task.expirationHandler = {
                DispatchQueue.main.async {
                    expired = true
                    run?.cancel()
                }
            }
            Task { @MainActor in
                await run?.value
                if !expired {
                    run = self.start(scheduled: true)
                    await run?.value
                }
                task.setTaskCompleted(success: !expired && run != nil && run?.isCancelled == false && self.store.lastError.isEmpty)
            }
        }
        BGTaskScheduler.shared.register(forTaskWithIdentifier: Self.refreshIdentifier, using: .main) { task in
            self.schedule()
            guard self.task == nil else { return task.setTaskCompleted(success: true) }
            let run = self.start(scheduled: true, brief: true)
            task.expirationHandler = { run?.cancel() }
            Task {
                await run?.value
                task.setTaskCompleted(success: run != nil && run?.isCancelled == false)
            }
        }
    }

    func schedule() {
        guard store.signedIn, store.enabled else {
            BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: Self.taskIdentifier)
            BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: Self.refreshIdentifier)
            return
        }
        let request = BGProcessingTaskRequest(identifier: Self.taskIdentifier)
        request.requiresNetworkConnectivity = true
        request.earliestBeginDate = Date(timeIntervalSinceNow: 15 * 60)
        try? BGTaskScheduler.shared.submit(request)
        let refresh = BGAppRefreshTaskRequest(identifier: Self.refreshIdentifier)
        refresh.earliestBeginDate = request.earliestBeginDate
        try? BGTaskScheduler.shared.submit(refresh)
    }

    // UIKit grants a short extension to an in-flight foreground backup. Scheduled
    // processing has its own expiration handler and can run for much longer.
    @MainActor func enteredBackground() {
        backgrounded = true
        updateScreen()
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
        updateScreen()
        endExtension()
        if task?.isCancelled == true { changedWhileRunning = true }
    }

    @discardableResult
    func start(scheduled: Bool = false, brief: Bool = false, anyNetwork: Bool = false) -> Task<Void, Never>? {
        dispatchPrecondition(condition: .onQueue(.main))
        let wifiOnly = store.wifiOnly && !anyNetwork && !allowMobileData
        if let task = task {
            if anyNetwork { allowMobileData = true }
            // Recreate the session when the user changes its network policy.
            if runningWifiOnly != wifiOnly || runningSkippedFolders != store.skippedFolders {
                changedWhileRunning = true
                task.cancel()
            }
            if runningBrief && !brief { changedWhileRunning = true }
            return task
        }
        guard scheduled || !backgrounded else { return nil }
        guard store.signedIn, store.enabled, permission == "granted" || permission == "partial" else { return nil }
        guard store.vaultKey != nil else {
            store.finished("Unlock Photos to resume backup")
            return nil
        }
        if anyNetwork { allowMobileData = true }
        if !watching {
            watching = true
            PHPhotoLibrary.shared().register(self)
        }

        if !scheduled { schedule() }
        guard !wifiOnly || wifiAvailable != false else { return nil }
        runningWifiOnly = wifiOnly
        runningBrief = brief
        runningSkippedFolders = store.skippedFolders
        let run = Task { @MainActor in
            // A cold scheduled launch can precede the monitor's first callback.
            while wifiOnly && self.wifiAvailable == nil && !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 100_000_000)
            }
            if !Task.isCancelled && (!wifiOnly || self.wifiAvailable == true) {
                await self.run(wifiOnly: wifiOnly, brief: brief, scheduled: scheduled)
            }
            self.largeRun = false
            self.updateScreen()
            self.endExtension()
            self.task = nil
            self.onStatus?()
            if self.changedWhileRunning {
                self.changedWhileRunning = false
                if !self.backgrounded { self.start() }
            }
            if self.task == nil { self.allowMobileData = false }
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

    private func run(wifiOnly: Bool, brief: Bool, scheduled: Bool) async {
        let client = BackupClient(store: store, wifiOnly: wifiOnly)
        guard let vault = client.vault, client.active else { return }
        defer { store.saveDone() }
        defer {
            if Task.isCancelled && !brief {
                try? client.ifActive(evenIfCancelled: true) {
                    store.finished("Backup interrupted. Resume to finish pending items.")
                }
            }
        }
        var skipped: String?
        var dropped = false
        var dropsInRow = 0
        do {
            let manager = FileManager.default
            if manager.fileExists(atPath: staging.path) { try manager.removeItem(at: staging) }
            try manager.createDirectory(at: staging, withIntermediateDirectories: false, attributes: [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication])
            defer { try? manager.removeItem(at: staging) }
            try manager.createDirectory(at: BackupStore.uploads, withIntermediateDirectories: true, attributes: [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication])
            for file in try manager.contentsOfDirectory(at: BackupStore.uploads, includingPropertiesForKeys: [.contentModificationDateKey]) {
                let changed = try? file.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate
                if (changed ?? .distantPast).timeIntervalSinceNow < -Self.uploadLife { try? manager.removeItem(at: file) }
            }
            let folder = try await client.retrying { _ in try await client.uploadFolder() }
            try Task.checkCancellation()
            let items = assets()
            let held = store.held()
            var attention = 0
            var reason: String?
            func hold(_ key: String, _ message: String) {
                store.hold(key, reason: message)
                attention += 1
                reason = message
                store.setAttention(attention, reason: reason)
            }
            var done = 0
            var pending: [PHAsset] = []
            for asset in items {
                try Task.checkCancellation()
                let name = key(asset)
                if let message = held["live:" + name] {
                    attention += 1
                    reason = message
                }
                if store.isDone(name) {
                    done += 1
                } else if let message = held[name] {
                    attention += 1
                    reason = message
                } else {
                    pending.append(asset)
                }
            }
            if brief { pending.removeAll { $0.mediaType == .video } }
            try client.ifActive {
                store.progress(total: items.count + store.pendingClips, done: done)
                store.setAttention(attention, reason: reason)
            }
            emit()
            if !scheduled && pending.count > 50 {
                await MainActor.run {
                    largeRun = true
                    updateScreen()
                }
            }
            var cursor = 0
            while cursor < pending.count {
                var batch: [Staged] = []
                var stagedBytes = 0
                defer { batch.forEach { try? manager.removeItem(at: $0.file) } }
                while cursor < pending.count, batch.count < (brief ? 5 : 24), stagedBytes < 64 * 1024 * 1024 {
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
                let titles = batch.map { $0.title }
                var wanted = try await client.retrying { _ in try await client.missing(titles) }
                let present = batch.filter { !wanted.contains($0.title) }.map { ($0.title, $0.size) }
                let proven = try await client.proven(Dictionary(present, uniquingKeysWith: { first, _ in first }))
                try await withThrowingTaskGroup(of: (at: Int, result: Result<Sent, Error>)?.self) { group in
                    var waiting = Array(batch.indices)
                    var sending = Set<String>()
                    while true {
                        while sending.count < Self.uploadsAtOnce, let next = waiting.firstIndex(where: { !sending.contains(batch[$0].title) }) {
                            guard client.active else { throw BackupError.signedOut }
                            let at = waiting.remove(at: next)
                            let item = batch[at]
                            if item.asset.mediaType == .video && !store.includeVideos { continue }
                            let missing = wanted.contains(item.title)
                            sending.insert(item.title)
                            group.addTask {
                                guard missing || !proven.contains(item.title) else { return (at, .success(("", nil))) }
                                do {
                                    return (at, .success(try await self.send(item, missing: missing, client: client, vault: vault, folder: folder)))
                                } catch {
                                    return (at, .failure(error))
                                }
                            }
                        }
                        guard let answer = try await group.next() else { break }
                        guard let (at, result) = answer else { continue }
                        let (asset, _, name, _, title, _) = batch[at]
                        sending.remove(title)
                        do {
                            let sent = try result.get()
                            wanted.remove(title)
                            dropsInRow = 0
                            try client.ifActive {
                                store.markDone(key(asset), hash: title)
                                done += 1
                                store.progress(total: items.count + store.pendingClips, done: done)
                            }
                            emit()
                            if let details = sent.details {
                                group.addTask {
                                    await client.index(sent.node, details: details)
                                    return nil
                                }
                            }
                        } catch BackupError.rejected(let message) {
                            try client.ifActive { hold(key(asset), name + ": " + message) }
                        } catch where BackupClient.retryable(error) {
                            dropped = true
                            dropsInRow += 1
                            if dropsInRow >= Self.maxDropsInRow { throw error }
                            skipped = "Some items did not upload. Backup will try them again."
                        }
                    }
                }
            }
            if !brief {
                let left = try await backUpClips(of: items, count: done, client: client, vault: vault, folder: folder, held: held, hold: hold)
                skipped = skipped ?? left.message
                dropped = dropped || left.dropped
            }
            try client.ifActive { store.finished(skipped) }
            if dropped { DispatchQueue.main.asyncAfter(deadline: .now() + 60) { self.start() } }
        } catch BackupError.storageFull(let message) {
            if client.active { store.finished(message) }
        } catch {
            if client.active && !brief { store.finished("Backup paused. Check your connection and available space.") }
        }
    }

    private typealias Staged = (asset: PHAsset, file: URL, name: String, mime: String, title: String, size: Int)
    private typealias Sent = (node: String, details: VaultPhoto.Details?)

    private static var uploadsAtOnce: Int {
        let device = ProcessInfo.processInfo
        return device.isLowPowerModeEnabled || device.thermalState.rawValue >= ProcessInfo.ThermalState.serious.rawValue ? 1 : 3
    }

    private func send(_ item: Staged, missing: Bool, client: BackupClient, vault: SymmetricKey, folder: String) async throws -> Sent {
        let (asset, file, name, mime, title, size) = item
        guard size > 0 else { throw BackupError.rejected("Cannot check source size") }
        let taken = asset.creationDate ?? Date()
        guard missing else {
            let node = try await client.retrying { _ in
                try await client.confirm(folder: folder, name: title, size: size, taken: taken, upload: nil)
            }
            return (node, nil)
        }
        let manager = FileManager.default
        var keep = asset.mediaType == .video && size >= Self.resumable
        let target = keep ? BackupStore.uploads.appendingPathComponent(title) : staging.appendingPathComponent(UUID().uuidString)
        let ticket = BackupClient.ticket(target)
        defer {
            if !keep {
                try? manager.removeItem(at: target)
                try? manager.removeItem(at: ticket)
            }
        }
        if !keep || !manager.fileExists(atPath: target.path) {
            try? manager.removeItem(at: ticket)
            let part = staging.appendingPathComponent(UUID().uuidString)
            defer { try? manager.removeItem(at: part) }
            do {
                try await VaultPhoto.encrypt(file, to: part, name: name, mime: mime,
                    date: taken, title: title, key: vault,
                    width: asset.pixelWidth, height: asset.pixelHeight, duration: asset.duration)
                try manager.moveItem(at: part, to: target)
            } catch {
                keep = false
                throw error
            }
        }
        try? manager.setAttributes([.modificationDate: Date()], ofItemAtPath: target.path)
        let details = VaultPhoto.details(file, mime: mime, location: asset.location)
        let screen = try? VaultPhoto.screen(file, sealed: target, title: title, mime: mime, size: size, key: vault)
        try manager.removeItem(at: file)
        do {
            let node = try await client.retrying { tried in
                var stored = false
                if tried > 0 { stored = try await client.missing([title]).isEmpty }
                return try await client.confirm(folder: folder, name: title, size: size, taken: taken, upload: stored ? nil : target)
            }
            keep = false
            if let screen { await client.screen(node, packet: screen) }
            return (node, details)
        } catch BackupError.rejected(let message) {
            keep = false
            throw BackupError.rejected(message)
        } catch BackupError.storageFull(let message) {
            keep = false
            throw BackupError.storageFull(message)
        }
    }

    private func backUpClips(of items: [PHAsset], count: Int, client: BackupClient, vault: SymmetricKey, folder: String,
                             held: [String: String], hold: (String, String) -> Void) async throws -> (message: String?, dropped: Bool) {
        var waiting: [(asset: PHAsset, title: String)] = []
        var failed = 0
        for asset in items where asset.mediaSubtypes.contains(.photoLive) && !store.isDone("live:" + key(asset)) {
            if held["live:" + key(asset)] != nil {
                failed += 1
                continue
            }
            if let title = store.hashOf(key(asset)), title.hasSuffix(".penc") { waiting.append((asset, title)) }
        }
        for start in stride(from: 0, to: waiting.count, by: 500).reversed() {
            let range = start..<min(start + 500, waiting.count)
            let missing = try await client.retrying { _ in try await client.missing(Array(Set(waiting[range].map { $0.title }))) }
            let found = waiting[range].filter { !missing.contains($0.title) }
            waiting.replaceSubrange(range, with: found)
        }
        var message: String?
        var dropped = false
        var dropsInRow = 0
        var left = waiting.count
        func report() throws {
            try client.ifActive {
                store.pendingClips = left + failed
                store.progress(total: items.count + left + failed, done: count)
            }
            emit()
        }
        try report()
        for (asset, title) in waiting {
            guard client.active else { throw BackupError.signedOut }
            var settled = true
            do {
                if let still = try await client.retrying({ _ in try await client.stored(title) }) {
                    guard still.pairs else {
                        left = 0
                        try report()
                        return (nil, false)
                    }
                    if !still.paired { settled = try await backUpClip(asset, still: still.node, title: title, client: client, vault: vault, folder: folder) }
                    if settled { try client.ifActive { store.markDone("live:" + key(asset)) } }
                }
                dropsInRow = 0
            } catch BackupError.hidden {
            } catch BackupError.rejected(let reason) {
                try client.ifActive { hold("live:" + key(asset), reason) }
                settled = false
            } catch where BackupClient.retryable(error) {
                dropped = true
                dropsInRow += 1
                if dropsInRow >= Self.maxDropsInRow { throw error }
                message = "Some items did not upload. Backup will try them again."
                settled = false
            }
            left -= 1
            if !settled { failed += 1 }
            try report()
        }
        return (message, dropped)
    }

    private func backUpClip(_ asset: PHAsset, still: String, title: String, client: BackupClient, vault: SymmetricKey, folder: String) async throws -> Bool {
        guard clipResource(asset) != nil else { return true }
        let manager = FileManager.default
        var stillKey = try await client.retrying { _ in try await client.fileKey(still, title: title) }
        defer { Sodium().utils.zero(&stillKey) }
        guard let (file, name, mime) = try? await export(asset, clip: true) else { throw BackupError.rejected("Could not read an item for backup") }
        defer { try? manager.removeItem(at: file) }
        let clip = VaultPhoto.title(try VaultPhoto.digest(file), vault)
        let size = try file.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0
        let taken = asset.creationDate ?? Date()
        if try await client.retrying({ _ in try await client.missing([clip]) }).contains(clip) {
            let movie = AVURLAsset(url: file)
            let duration = try await movie.load(.duration).seconds
            guard let track = try await movie.loadTracks(withMediaType: .video).first else { throw BackupError.rejected("Unsupported media") }
            let (natural, transform) = try await track.load(.naturalSize, .preferredTransform)
            let shown = natural.applying(transform)
            let target = staging.appendingPathComponent(UUID().uuidString)
            defer { try? manager.removeItem(at: target) }
            var clipKey = VaultPhoto.newKey()
            defer { Sodium().utils.zero(&clipKey) }
            try await VaultPhoto.encrypt(file, to: target, name: name, mime: mime, date: taken, title: clip, key: vault,
                width: Int(abs(shown.width)), height: Int(abs(shown.height)), duration: duration, fileKey: clipKey)
            let packet = try VaultPhoto.liveKey(clipKey, still: stillKey, node: still)
            _ = try await client.retrying { _ in try await client.pair(still: still, clip: clip, packet: packet) }
            try await client.retrying { tried in
                var stored = false
                if tried > 0 { stored = try await client.missing([clip]).isEmpty }
                try await client.confirm(folder: folder, name: clip, size: size, taken: taken, upload: stored ? nil : target)
            }
        }
        guard let stored = try await client.retrying({ _ in try await client.stored(clip) }) else { return false }
        var clipKey = try await client.retrying { _ in try await client.fileKey(stored.node, title: clip) }
        defer { Sodium().utils.zero(&clipKey) }
        let packet = try VaultPhoto.liveKey(clipKey, still: stillKey, node: still)
        return try await client.retrying { _ in try await client.pair(still: still, clip: clip, packet: packet) }
    }

    private func clipResource(_ asset: PHAsset) -> PHAssetResource? {
        let resources = PHAssetResource.assetResources(for: asset)
        return resources.first { $0.type == .fullSizePairedVideo } ?? resources.first { $0.type == .pairedVideo }
    }

    private func primaryResource(_ asset: PHAsset) -> (PHAssetResource, String)? {
        let resources = PHAssetResource.assetResources(for: asset)
        let preferred: [PHAssetResourceType] = asset.mediaType == .video ? [.fullSizeVideo, .video] : [.fullSizePhoto, .photo]
        guard let resource = preferred.lazy.compactMap({ type in resources.first { $0.type == type } }).first else {
            return nil
        }
        return (resource, resource.originalFilename)
    }

    private func mediaOptions() -> PHFetchOptions {
        let options = PHFetchOptions()
        options.sortDescriptors = [NSSortDescriptor(key: "creationDate", ascending: false)]
        let types: [PHAssetMediaType] = store.includeVideos ? [.image, .video] : [.image]
        options.predicate = NSPredicate(format: "mediaType IN %@", types.map { $0.rawValue })
        return options
    }

    private func albums() -> [PHAssetCollection] {
        var found: [PHAssetCollection] = []
        PHAssetCollection.fetchAssetCollections(with: .album, subtype: .any, options: nil).enumerateObjects { album, _, _ in
            if album.assetCollectionSubtype != .albumCloudShared && album.assetCollectionSubtype != .albumMyPhotoStream { found.append(album) }
        }
        return found
    }

    func folders() -> [[String: Any]] {
        let options = mediaOptions()
        let rows: [[String: Any]] = albums().compactMap { album in
            let count = PHAsset.fetchAssets(in: album, options: options).count
            return count > 0 ? ["id": album.localIdentifier, "name": album.localizedTitle ?? "", "count": count] : nil
        }
        return [["id": "none"], ["id": "screenshots"]] + rows
    }

    private func chosen(_ assets: [PHAsset]) -> [PHAsset] {
        let skipped = store.skippedFolders
        guard !skipped.isEmpty else { return assets }
        let screenshotsOff = skipped.contains("screenshots")
        guard permission == "granted" else {
            return assets.filter { !screenshotsOff || !$0.mediaSubtypes.contains(.photoScreenshot) }
        }
        var on = Set<String>(), off = Set<String>()
        for album in albums() {
            let kept = !skipped.contains(album.localIdentifier)
            PHAsset.fetchAssets(in: album, options: mediaOptions()).enumerateObjects { asset, _, stop in
                if Task.isCancelled { stop.pointee = true; return }
                if kept { on.insert(asset.localIdentifier) } else { off.insert(asset.localIdentifier) }
            }
        }
        return assets.filter { asset in
            if on.contains(asset.localIdentifier) { return true }
            if asset.mediaSubtypes.contains(.photoScreenshot) { return !screenshotsOff }
            return !off.contains(asset.localIdentifier) && !skipped.contains("none")
        }
    }

    func assets() -> [PHAsset] {
        let result = PHAsset.fetchAssets(with: mediaOptions())
        var assets: [PHAsset] = []
        result.enumerateObjects { asset, _, stop in
            if Task.isCancelled { stop.pointee = true; return }
            assets.append(asset)
        }
        return chosen(assets)
    }

    func key(_ asset: PHAsset) -> String {
        "\(asset.localIdentifier):\(Int(asset.modificationDate?.timeIntervalSince1970 ?? 0))"
    }

    private func export(_ asset: PHAsset, clip: Bool = false) async throws -> (URL, String, String) {
        guard let (resource, name) = clip ? clipResource(asset).map({ ($0, $0.originalFilename) }) : primaryResource(asset) else { throw BackupError.failed("The photo could not be read") }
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

    static func newKey() -> [UInt8] { aead.key() }

    static func fileKey(_ packet: Data, title: String, key: SymmetricKey) throws -> [UInt8] {
        let id = Data(title.dropLast(5).utf8)
        var master = key.withUnsafeBytes { Array($0) }
        defer { Sodium().utils.zero(&master) }
        guard packet.count > id.count + wrappedSize, packet.prefix(id.count) == id,
              let bytes = aead.decrypt(nonceAndAuthenticatedCipherText: Array(packet.dropFirst(id.count).prefix(wrappedSize)), secretKey: master,
                                       additionalData: Array("PHS1:key:".utf8) + id) else { throw BackupError.rejected("Invalid encrypted backup") }
        return bytes
    }

    struct Details: Encodable {
        var camera: String?
        var latitude, longitude: Double?
    }

    static func details(_ file: URL, mime: String, location: CLLocation?) -> Details? {
        guard mime.hasPrefix("image/") else { return nil }
        var details = Details()
        let source = CGImageSourceCreateWithURL(file as CFURL, nil)
        let properties = source.flatMap { CGImageSourceCopyPropertiesAtIndex($0, 0, nil) } as? [CFString: Any]
        let tags = properties?[kCGImagePropertyTIFFDictionary] as? [CFString: Any]
        let words = [kCGImagePropertyTIFFMake, kCGImagePropertyTIFFModel].compactMap { tags?[$0] as? String }
            .joined(separator: " ").split(whereSeparator: \.isWhitespace).map(String.init)
        if let first = words.first {
            let start = words.dropFirst().firstIndex { $0.lowercased() == first.lowercased() } ?? 0
            details.camera = String(words[start...].joined(separator: " ").prefix(140))
        }
        if let point = location?.coordinate, CLLocationCoordinate2DIsValid(point) {
            details.latitude = (point.latitude * 1_000_000).rounded() / 1_000_000
            details.longitude = (point.longitude * 1_000_000).rounded() / 1_000_000
        }
        return details.camera == nil && details.latitude == nil ? nil : details
    }

    static func index(_ details: Details, node: String, key: SymmetricKey) throws -> String {
        var master = key.withUnsafeBytes { Array($0) }
        defer { Sodium().utils.zero(&master) }
        return try seal(Array(JSONEncoder().encode(details)), key: master, context: "index:" + node).base64EncodedString()
    }

    static func proven(_ data: Data, sizes: [String: Int], key: SymmetricKey) -> Set<String> {
        var found = Set<String>()
        var rest = data
        while rest.count > 4 {
            let length = rest.prefix(4).reduce(0) { $0 * 256 + Int($1) }
            rest = Data(rest.dropFirst(4))
            guard let head = try? JSONSerialization.jsonObject(with: rest.prefix(length)) as? [String: Any],
                  let count = head["size"] as? Int, count >= 0, count <= rest.count - length else { break }
            let packet = Data(rest.dropFirst(length).prefix(count))
            rest = Data(rest.dropFirst(length + count))
            if let title = head["title"] as? String, let size = sizes[title], let stored = head["stored"] as? Int,
               proves(packet, stored: stored, title: title, size: size, key: key) { found.insert(title) }
        }
        return found
    }

    private static func proves(_ packet: Data, stored: Int, title: String, size: Int, key: SymmetricKey) -> Bool {
        guard size > 0, stored == 8 + packet.count + Stream.HeaderBytes + size + Stream.ABytes * ((size + block - 1) / block),
              var fileKey = try? fileKey(packet, title: title, key: key) else { return false }
        defer { Sodium().utils.zero(&fileKey) }
        let id = String(title.dropLast(5))
        guard let preview = aead.decrypt(nonceAndAuthenticatedCipherText: Array(packet.dropFirst(64 + wrappedSize)), secretKey: fileKey,
                                         additionalData: Array(("PHS1:preview:" + id).utf8)) else { return false }
        return validPreview(Data(preview), size: size)
    }

    static func liveKey(_ clip: [UInt8], still: [UInt8], node: String) throws -> String {
        try seal(clip, key: still, context: "live:" + node).base64EncodedString()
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
            image = try shrink(file, to: 480)
        }
        return try jpeg(image, quality: 0.8).base64EncodedString()
    }

    private static func shrink(_ file: URL, to edge: Int) throws -> CGImage {
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: edge,
        ]
        guard let source = CGImageSourceCreateWithURL(file as CFURL, nil),
              let photo = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else {
            throw BackupError.rejected("Cannot read a photo")
        }
        return photo
    }

    static func screen(_ file: URL, sealed: URL, title: String, mime: String, size: Int, key: SymmetricKey) throws -> String? {
        let whole = mime == "image/jpeg" || mime == "image/jpg"
        guard whole ? size > 1_048_576 : ["image/heic", "image/heif", "image/tiff", "image/dng", "image/x-adobe-dng"].contains(mime) else { return nil }
        let image = try jpeg(shrink(file, to: 2048), quality: 0.7)
        guard image.count <= 2_097_088, !whole || image.count < size else { return nil }
        let original = try Data(contentsOf: file, options: .mappedIfSafe)
        let moving = ["MotionPhoto", "MicroVideo"].contains { original.range(of: Data($0.utf8)) != nil }
        let input = try FileHandle(forReadingFrom: sealed)
        defer { try? input.close() }
        try input.seek(toOffset: 8)
        var fileKey = try Self.fileKey(input.read(upToCount: 64 + wrappedSize + 1) ?? Data(), title: title, key: key)
        defer { Sodium().utils.zero(&fileKey) }
        return try seal([moving ? 1 : 0] + image, key: fileKey, context: "screen:" + title.dropLast(5)).base64EncodedString()
    }

    private static func jpeg(_ image: CGImage, quality: Double) throws -> Data {
        let jpeg = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(jpeg, "public.jpeg" as CFString, 1, nil) else {
            throw BackupError.rejected("Cannot create thumbnail")
        }
        CGImageDestinationAddImage(destination, image, [kCGImageDestinationLossyCompressionQuality: quality] as CFDictionary)
        guard CGImageDestinationFinalize(destination) else { throw BackupError.rejected("Cannot encode thumbnail") }
        return jpeg as Data
    }

    static func encrypt(_ file: URL, to target: URL, name: String, mime: String, date: Date, title: String, key: SymmetricKey, width: Int, height: Int, duration: Double, fileKey given: [UInt8]? = nil) async throws {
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
        var fileKey = given ?? aead.key()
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

final class FreeSpace {
    private let store = BackupStore.shared
    private let engine = BackupEngine.shared
    private let site: String, user: String
    private let lock = NSLock()
    private var found: [String: PHAsset] = [:]
    private var confirmed: [String: [String]] = [:]
    var stopped = false

    init() {
        site = store.site
        user = store.user
    }

    private func check() throws {
        guard !stopped, store.site == site, store.user == user else { throw CancellationError() }
    }

    private func resources(_ asset: PHAsset) -> (still: PHAssetResource, clip: PHAssetResource?)? {
        guard asset.sourceType == .typeUserLibrary, asset.burstIdentifier == nil, asset.canPerform(.delete) else { return nil }
        let all = PHAssetResource.assetResources(for: asset)
        let main: PHAssetResourceType = asset.mediaType == .video ? .video : .photo
        let live = asset.mediaSubtypes.contains(.photoLive)
        guard all.count == (live ? 2 : 1), let still = all.first(where: { $0.type == main }) else { return nil }
        let clip = all.first { $0.type == .pairedVideo }
        return live == (clip != nil) ? (still, clip) : nil
    }

    private func read(_ resource: PHAssetResource, _ body: @escaping (Data) throws -> Void) async throws {
        let options = PHAssetResourceRequestOptions()
        options.isNetworkAccessAllowed = false
        let manager = PHAssetResourceManager.default()
        try await VaultPhoto.request { (finish: @escaping (Result<Void, Error>) -> Void) in
            let id = manager.requestData(for: resource, options: options) { bytes in
                do { try body(bytes) } catch { finish(.failure(error)) }
            } completionHandler: { error in
                if let error { finish(.failure(error)) } else { finish(.success(())) }
            }
            return { manager.cancelDataRequest(id) }
        }
    }

    private func title(_ resource: PHAssetResource, _ key: SymmetricKey) async throws -> (title: String, size: Int) {
        var hash = SHA256()
        var size = 0
        try await read(resource) { bytes in
            hash.update(data: bytes)
            size += bytes.count
        }
        return (VaultPhoto.title(hash.finalize().map { String(format: "%02x", $0) }.joined(), key), size)
    }

    func find(progress: (Int, Int) -> Void) async throws -> [[String: Any]] {
        let client = BackupClient(store: store, wifiOnly: false)
        guard let key = client.vault else { throw BackupError.failed("Locked") }
        let assets = engine.assets().filter { store.isDone(engine.key($0)) }
        var rows: [[String: Any]] = []
        for start in stride(from: 0, to: assets.count, by: 8) {
            try check()
            progress(start, assets.count)
            var batch: [(asset: PHAsset, still: String, clip: String?, size: Int, total: Int)] = []
            var sizes: [String: Int] = [:]
            for asset in assets[start..<min(start + 8, assets.count)] {
                try check()
                guard let parts = resources(asset), let still = try? await title(parts.still, key) else { continue }
                var clip: (title: String, size: Int)?
                if let resource = parts.clip {
                    guard store.isDone("live:" + engine.key(asset)), let read = try? await title(resource, key) else { continue }
                    clip = read
                }
                sizes[still.title] = still.size
                if let clip { sizes[clip.title] = clip.size }
                batch.append((asset, still.title, clip?.title, still.size, still.size + (clip?.size ?? 0)))
            }
            let proven = try await client.proven(sizes)
            for item in batch {
                let id = engine.key(item.asset)
                let stored = proven.contains(item.still) && (item.clip.map { proven.contains($0) } ?? true)
                if !stored && item.clip != nil { continue }
                lock.withLock {
                    found[id] = item.asset
                    if stored { confirmed[id] = [item.still] + (item.clip.map { [$0] } ?? []) }
                }
                rows.append(["id": id, "size": item.total, "taken": Int((item.asset.creationDate ?? Date()).timeIntervalSince1970 * 1000), "stored": stored])
            }
        }
        try check()
        return rows
    }

    func match(_ id: String, key: Data, header: Data, macs: Data) async throws -> Bool {
        try check()
        guard let asset = lock.withLock({ found[id] }), let parts = resources(asset), parts.clip == nil,
              let same = VaultPhoto.SameContent(key: key, header: header, macs: macs) else { return false }
        try await read(parts.still) { same.add($0) }
        guard same.finish() else { return false }
        try check()
        lock.withLock { confirmed[id] = [] }
        return true
    }

    func remove(_ ids: Set<String>) async throws -> Bool {
        try check()
        let known = lock.withLock { confirmed.filter { ids.contains($0.key) } }
        let assets = engine.assets().filter { known[engine.key($0)] != nil }
        guard assets.count == ids.count, !assets.isEmpty else { throw BackupError.conflict }
        let titles = Array(Set(known.values.joined()))
        if !titles.isEmpty {
            guard try await BackupClient(store: store, wifiOnly: false).missing(titles).isEmpty else { throw BackupError.conflict }
        }
        try check()
        do {
            try await PHPhotoLibrary.shared().performChanges { PHAssetChangeRequest.deleteAssets(assets as NSArray) }
            return true
        } catch let error as PHPhotosError where error.code == .userCancelled {
            return false
        }
    }
}

extension VaultPhoto {
    final class SameContent {
        private var state = crypto_secretstream_xchacha20poly1305_state()
        private let macs: [UInt8]
        private var waiting = Data()
        private var at = 0
        private var same = true

        init?(key: Data, header: Data, macs: Data) {
            guard key.count == 32, header.count == 24, !macs.isEmpty, macs.count % 8 == 0 else { return nil }
            self.macs = Array(macs)
            guard crypto_secretstream_xchacha20poly1305_init_pull(&state, Array(header), Array(key)) == 0 else { return nil }
        }

        deinit { sodium_memzero(&state, MemoryLayout.size(ofValue: state)) }

        func add(_ bytes: Data) {
            guard same else { return }
            waiting.append(bytes)
            while same, waiting.count > 4 << 20 {
                push(Array(waiting.prefix(4 << 20)), tag: 0)
                waiting = Data(waiting.dropFirst(4 << 20))
            }
        }

        func finish() -> Bool {
            guard same, !waiting.isEmpty else { return false }
            push(Array(waiting), tag: 3)
            return same && at == macs.count
        }

        private func push(_ plain: [UInt8], tag: UInt8) {
            var cipher = [UInt8](repeating: 0, count: plain.count + 17)
            guard at + 8 <= macs.count,
                  crypto_secretstream_xchacha20poly1305_push(&state, &cipher, nil, plain, UInt64(plain.count), nil, 0, tag) == 0 else {
                same = false
                return
            }
            same = cipher[(plain.count + 1)..<(plain.count + 9)].elementsEqual(macs[at..<(at + 8)])
            at += 8
        }
    }
}
