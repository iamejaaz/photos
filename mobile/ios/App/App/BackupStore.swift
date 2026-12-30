import CryptoKit
import Foundation
import Security

final class BackupStore {
    static let shared = BackupStore()

    let accountLock = NSRecursiveLock()
    private var epoch = UUID()
    var generation: UUID {
        accountLock.lock()
        defer { accountLock.unlock() }
        return epoch
    }

    private let defaults = UserDefaults.standard
    private let lock = NSLock()
    private var doneHashes: [String: String]?

    var site: String { defaults.string(forKey: "photos.backup.site") ?? "" }
    var user: String { defaults.string(forKey: "photos.backup.user") ?? "" }
    var clientId: String { defaults.string(forKey: "photos.backup.clientId") ?? "" }
    var expiresAt: Date { Date(timeIntervalSince1970: defaults.double(forKey: "photos.backup.expiresAt")) }
    var accessToken: String { keychain("access") ?? "" }
    var refreshToken: String { keychain("refresh") ?? "" }
    var signedIn: Bool { !site.isEmpty && !refreshToken.isEmpty }

    var enabled: Bool {
        get { defaults.bool(forKey: "photos.backup.enabled") }
        set { defaults.set(newValue, forKey: "photos.backup.enabled") }
    }
    var wifiOnly: Bool {
        get { defaults.object(forKey: "photos.backup.wifiOnly") as? Bool ?? true }
        set { defaults.set(newValue, forKey: "photos.backup.wifiOnly") }
    }
    var includeVideos: Bool {
        get { defaults.object(forKey: "photos.backup.includeVideos") as? Bool ?? true }
        set { defaults.set(newValue, forKey: "photos.backup.includeVideos") }
    }
    var skippedFolders: Set<String> {
        get { Set(defaults.stringArray(forKey: "photos.backup.skippedFolders") ?? []) }
        set { defaults.set(Array(newValue), forKey: "photos.backup.skippedFolders") }
    }
    var pendingClips: Int {
        get { defaults.integer(forKey: "photos.backup.pendingClips") }
        set { defaults.set(newValue, forKey: "photos.backup.pendingClips") }
    }
    var total: Int { defaults.integer(forKey: "photos.backup.total") }
    var done: Int { defaults.integer(forKey: "photos.backup.done") }
    var attention: Int { defaults.integer(forKey: "photos.backup.attention") }
    var attentionReason: String { defaults.string(forKey: "photos.backup.attentionReason") ?? "" }
    var lastRun: Double { defaults.double(forKey: "photos.backup.lastRun") }
    var lastError: String { defaults.string(forKey: "photos.backup.lastError") ?? "" }

    func signIn(site: String, user: String, clientId: String, accessToken: String, refreshToken: String, expiresIn: Double) {
        accountLock.lock()
        defer { accountLock.unlock() }
        epoch = UUID()
        if !signedIn { defaults.removeObject(forKey: "photos.backup.lastError") }
        if site != self.site || user != self.user {
            if signedIn { signOut() }
            resetDoneCache()
        }
        defaults.set(site, forKey: "photos.backup.site")
        defaults.set(user, forKey: "photos.backup.user")
        defaults.set(clientId, forKey: "photos.backup.clientId")
        if defaults.string(forKey: "photos.backup.pausedFor") == "\(site)|\(user)" {
            enabled = true
            defaults.removeObject(forKey: "photos.backup.pausedFor")
        }
        saveTokens(accessToken: accessToken, refreshToken: refreshToken, expiresIn: expiresIn)
    }

    func saveTokens(accessToken: String, refreshToken: String, expiresIn: Double) {
        setKeychain("access", accessToken)
        setKeychain("refresh", refreshToken)
        defaults.set(Date().timeIntervalSince1970 + expiresIn, forKey: "photos.backup.expiresAt")
    }

    private var vaultAccount: String { "vault:\(site.utf8.count):\(site)\(user)" }

    var vaultKey: SymmetricKey? {
        guard let value = keychain(vaultAccount), let bytes = Data(base64Encoded: value), bytes.count == 32 else { return nil }
        return SymmetricKey(data: bytes)
    }

    func setVaultKey(_ value: String, site: String?, user: String?) -> Bool {
        accountLock.lock()
        defer { accountLock.unlock() }
        guard site == self.site, user == self.user, !self.user.isEmpty, PhotosTransport.validSite(self.site) else { return false }
        guard signedIn, Data(base64Encoded: value)?.count == 32 else { return false }
        let account = vaultAccount
        if let existing = keychain(account) { return existing == value }
        setKeychain(account, value)
        return keychain(account) == value
    }

    static let uploads = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0].appendingPathComponent("photos-uploads", isDirectory: true)

    func signOut() {
        accountLock.lock()
        defer { accountLock.unlock() }
        try? FileManager.default.removeItem(at: Self.uploads)
        epoch = UUID()
        setKeychain(vaultAccount, nil)
        if enabled { defaults.set("\(site)|\(user)", forKey: "photos.backup.pausedFor") }
        for key in ["site", "user", "clientId", "expiresAt", "total", "done", "pendingClips", "attention", "attentionReason", "held"] { defaults.removeObject(forKey: "photos.backup.\(key)") }
        enabled = false
        setKeychain("access", nil)
        setKeychain("refresh", nil)
        resetDoneCache()
    }

    func progress(total: Int, done: Int) {
        defaults.set(total, forKey: "photos.backup.total")
        defaults.set(done, forKey: "photos.backup.done")
    }

    private struct Held: Codable {
        let reason: String
        let at: Double
        let attempts: Int
        let version: String
    }

    private var version: String { Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "" }

    private var heldItems: [String: Held] {
        get { defaults.data(forKey: "photos.backup.held").flatMap { try? JSONDecoder().decode([String: Held].self, from: $0) } ?? [:] }
        set { defaults.set(try? JSONEncoder().encode(newValue), forKey: "photos.backup.held") }
    }

    func held() -> [String: String] {
        lock.lock()
        defer { lock.unlock() }
        let now = Date().timeIntervalSince1970
        return heldItems.filter { _, item in
            let waited = now - item.at
            return item.version == version && waited >= 0 && waited < Double(min(24, 1 << min(5, item.attempts - 1))) * 3600
        }.mapValues { $0.reason }
    }

    func hold(_ key: String, reason: String) {
        lock.lock()
        defer { lock.unlock() }
        var items = heldItems
        let before = items[key].flatMap { $0.version == version ? $0.attempts : nil } ?? 0
        items[key] = Held(reason: reason, at: Date().timeIntervalSince1970, attempts: before + 1, version: version)
        heldItems = items
    }

    func releaseHeld() {
        lock.lock()
        defer { lock.unlock() }
        heldItems = [:]
    }

    func setAttention(_ count: Int, reason: String?) {
        defaults.set(count, forKey: "photos.backup.attention")
        defaults.set(reason ?? "", forKey: "photos.backup.attentionReason")
    }

    func finished(_ error: String?) {
        defaults.set(Date().timeIntervalSince1970 * 1000, forKey: "photos.backup.lastRun")
        defaults.set(error ?? "", forKey: "photos.backup.lastError")
    }

    func isDone(_ key: String) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return loadDone()[key] != nil
    }

    var backedUp: Int {
        lock.lock()
        defer { lock.unlock() }
        return loadDone().keys.filter { !$0.hasPrefix("live:") }.count
    }

    func hashOf(_ key: String) -> String? {
        lock.lock()
        defer { lock.unlock() }
        guard let hash = loadDone()[key], !hash.isEmpty else { return nil }
        return hash
    }

    func markDone(_ key: String, hash: String? = nil) {
        lock.lock()
        defer { lock.unlock() }
        let value = hash ?? loadDone()[key] ?? ""
        doneHashes?[key] = value
        guard let entry = try? JSONEncoder().encode([key, value]) else { return }
        let line = Data("\n".utf8) + entry
        if !FileManager.default.fileExists(atPath: doneLog.path) { try? Data().write(to: doneLog) }
        guard let log = try? FileHandle(forWritingTo: doneLog) else { return }
        defer { try? log.close() }
        _ = try? log.seekToEnd()
        try? log.write(contentsOf: line)
    }

    func saveDone() {
        lock.lock()
        defer { lock.unlock() }
        guard let done = doneHashes, FileManager.default.fileExists(atPath: doneLog.path) else { return }
        _ = writeDone(done)
    }

    private func writeDone(_ done: [String: String]) -> Bool {
        do { try JSONEncoder().encode(done).write(to: doneFile, options: .atomic) } catch { return false }
        try? FileManager.default.removeItem(at: doneLog)
        return true
    }

    private func resetDoneCache() {
        lock.lock()
        defer { lock.unlock() }
        doneHashes = nil
    }

    private var folder: URL {
        let folder = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        return folder
    }

    private var doneFile: URL {
        let account = SHA256.hash(data: Data("\(site)|\(user)".utf8)).prefix(8).map { String(format: "%02x", $0) }.joined()
        return folder.appendingPathComponent("backup-done-\(account).json")
    }

    private var doneLog: URL { doneFile.appendingPathExtension("log") }

    private func loadDone() -> [String: String] {
        if let done = doneHashes { return done }
        let data = try? Data(contentsOf: doneFile)
        if data == nil && FileManager.default.fileExists(atPath: doneFile.path) { return [:] }
        let saved = data.flatMap { try? JSONDecoder().decode([String: String].self, from: $0) }
        var done = saved ?? [:]
        let legacy = folder.appendingPathComponent("backup-done.json")
        if saved == nil {
            let keys = (try? Data(contentsOf: legacy)).flatMap { try? JSONDecoder().decode([String].self, from: $0) } ?? []
            for key in keys { done[key] = "" }
        }
        let log = (try? Data(contentsOf: doneLog)) ?? Data()
        for line in log.split(separator: 10) {
            if let entry = try? JSONDecoder().decode([String].self, from: line), entry.count == 2 { done[entry[0]] = entry[1] }
        }
        doneHashes = done
        let changed = !log.isEmpty || (saved == nil && !done.isEmpty)
        if !changed || writeDone(done), saved == nil { try? FileManager.default.removeItem(at: legacy) }
        return done
    }

    private func keychain(_ name: String) -> String? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: "io.frappe.photos.backup",
            kSecAttrAccount as String: name,
            kSecReturnData as String: true,
        ]
        var result: AnyObject?
        guard SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess, let data = result as? Data else { return nil }
        return String(data: data, encoding: .utf8)
    }

    private func setKeychain(_ name: String, _ value: String?) {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: "io.frappe.photos.backup",
            kSecAttrAccount as String: name,
        ]
        guard let value = value, !value.isEmpty else {
            SecItemDelete(query as CFDictionary)
            return
        }
        let item: [String: Any] = [
            kSecValueData as String: Data(value.utf8),
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        ]
        guard SecItemUpdate(query as CFDictionary, item as CFDictionary) != errSecSuccess else { return }
        SecItemDelete(query as CFDictionary)
        SecItemAdd(query.merging(item) { $1 } as CFDictionary, nil)
    }
}
