import CryptoKit
import Foundation

enum BackupError: LocalizedError {
    case conflict
    case signedOut
    case rejected(String)
    case failed(String)

    var errorDescription: String? {
        switch self {
        case .conflict: return "File name conflict"
        case .signedOut: return "Sign in to Frappe Photos again to keep backing up"
        case .rejected(let message), .failed(let message): return message
        }
    }
}

final class PhotosTransport: NSObject, URLSessionTaskDelegate {
    static func validToken(_ token: String) -> Bool {
        !token.isEmpty && token.range(of: "[^A-Za-z0-9._~+/=-]", options: .regularExpression) == nil
    }

    static func secure(_ url: URL) -> Bool {
        url.scheme == "https" && url.host?.isEmpty == false && url.user == nil && url.password == nil && url.fragment == nil
    }

    static func validSite(_ site: String) -> Bool {
        guard let url = URL(string: site), secure(url), url.query == nil else { return false }
        return url.path.isEmpty
    }

    static func allows(_ url: URL, site: String) -> Bool {
        guard validSite(site), secure(url), let base = URL(string: site) else { return false }
        return base.host == url.host && base.port == url.port
    }

    static func makeSession(queue: OperationQueue? = nil, wifiOnly: Bool = false) -> URLSession {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.allowsCellularAccess = !wifiOnly
        configuration.allowsExpensiveNetworkAccess = !wifiOnly
        configuration.allowsConstrainedNetworkAccess = !wifiOnly
        configuration.timeoutIntervalForRequest = 120
        configuration.httpCookieStorage = nil
        configuration.httpShouldSetCookies = false
        configuration.urlCredentialStorage = nil
        configuration.urlCache = nil
        return URLSession(configuration: configuration, delegate: PhotosTransport(), delegateQueue: queue)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        guard task.originalRequest?.httpMethod == "GET", let url = request.url, Self.secure(url) else {
            return completionHandler(nil)
        }
        var clean = URLRequest(url: url)
        clean.setValue(request.value(forHTTPHeaderField: "Range"), forHTTPHeaderField: "Range")
        completionHandler(clean)
    }
}

private final class BackupDownload: NSObject, URLSessionDownloadDelegate {
    let limit: Int64

    init(limit: Int64) { self.limit = limit }

    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }

    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didFinishDownloadingTo location: URL) {}

    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didWriteData bytesWritten: Int64, totalBytesWritten: Int64, totalBytesExpectedToWrite: Int64) {
        if totalBytesWritten > limit || totalBytesExpectedToWrite > limit {
            downloadTask.cancel()
        }
    }
}

final class BackupClient {
    private static let chunkSize = 16 * 1024 * 1024
    private static let drive = "/api/suite/drive/"
    private let store: BackupStore
    private let session: URLSession

    private let site: String
    private let user: String

    let vault: SymmetricKey?
    private let generation: UUID

    var active: Bool { !Task.isCancelled && currentAccount }

    private var currentAccount: Bool {
        vault != nil && store.signedIn && store.enabled && store.site == site && store.user == user && store.generation == generation && PhotosTransport.validSite(site)
    }

    init(store: BackupStore, wifiOnly: Bool) {
        store.accountLock.lock()
        defer { store.accountLock.unlock() }
        generation = store.generation
        vault = store.vaultKey
        site = store.site
        user = store.user
        self.store = store
        session = PhotosTransport.makeSession(wifiOnly: wifiOnly)
    }

    deinit { session.invalidateAndCancel() }

    func ifActive(evenIfCancelled: Bool = false, _ body: () -> Void) throws {
        store.accountLock.lock()
        defer { store.accountLock.unlock() }
        guard currentAccount, evenIfCancelled || !Task.isCancelled else { throw BackupError.signedOut }
        body()
    }

    func uploadFolder() async throws -> String {
        let folder = try await call("/api/method/photos.api.backup.upload_folder", json: [:])["message"] as? String ?? ""
        if folder.isEmpty { throw BackupError.failed("The site has no Photos folder for this account") }
        return folder
    }

    func missing(_ names: [String]) async throws -> Set<String> {
        let result = try await call("/api/method/photos.api.vault.missing", json: ["names": names])
        guard let missing = result["message"] as? [String], Set(missing).isSubset(of: names) else {
            throw BackupError.failed("Could not check encrypted backups")
        }
        return Set(missing)
    }

    func confirm(folder: String, name: String, size: Int, upload: URL?) async throws {
        if let upload {
            do {
                try await sendMedia(folder: folder, name: name, file: upload)
                return
            } catch BackupError.conflict {
                try Task.checkCancellation()
            }
        }
        _ = try await verifyCopy(name: name, size: size)
    }

    private func verifyCopy(name: String, size: Int) async throws -> String {
        guard let key = vault, active else { throw BackupError.signedOut }
        let result = try await call("/api/method/photos.api.vault.library", json: ["title": name])
        guard let rows = result["message"] as? [[String: Any]], rows.count == 1,
              rows[0]["title"] as? String == name, let node = rows[0]["name"] as? String,
              node.range(of: "^[a-zA-Z0-9_-]{1,140}$", options: .regularExpression) != nil,
              let url = URL(string: site + "/api/method/photos.api.vault.original?node=" + node)
        else { throw BackupError.rejected("Cannot identify a unique backup") }
        let file = try await download(URLRequest(url: url), limit: VaultPhoto.maximumLength(size))
        defer { try? FileManager.default.removeItem(at: file) }
        do {
            try VaultPhoto.verify(file, title: name, size: size, key: key)
        } catch {
            guard active else { throw BackupError.signedOut }
            throw BackupError.rejected("Existing backup could not be verified")
        }
        return node
    }

    private func download(_ initial: URLRequest, limit: Int64) async throws -> URL {
        try await ensureFresh()
        for attempt in 0...1 {
            let token = store.accessToken
            guard active, PhotosTransport.validToken(token) else { throw BackupError.signedOut }
            var request = initial
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
            request.setValue("application/octet-stream", forHTTPHeaderField: "Accept")
            let (file, response) = try await session.download(for: request, delegate: BackupDownload(limit: limit))
            var keep = false
            defer { if !keep { try? FileManager.default.removeItem(at: file) } }
            guard active else { throw BackupError.signedOut }
            guard let http = response as? HTTPURLResponse, http.url == request.url else { throw BackupError.failed("Unexpected backup response") }
            if http.statusCode == 401 && attempt == 0 {
                try await refresh()
                continue
            }
            if http.statusCode == 403 {
                throw BackupError.rejected("Access denied. Unlock hidden photos to verify this item.")
            }
            guard http.statusCode == 200 else { throw BackupError.failed("Could not read backup") }
            keep = true
            return file
        }
        throw BackupError.signedOut
    }

    struct Source: Decodable {
        let name, blob, mime, title, taken, parent_node: String
        let size: Int
    }

    private static let legacy = "/api/method/photos.api.legacy."

    func pending(after: String) async throws -> [Source] {
        let result = try await call(Self.legacy + "pending", json: ["user": user, "after": after, "streaming": 1])
        guard let rows = result["message"] as? [[String: Any]], rows.count <= 24 else {
            throw BackupError.failed("Unexpected copy response")
        }
        return try JSONDecoder().decode([Source].self, from: JSONSerialization.data(withJSONObject: rows))
    }

    func copy(_ row: Source, staging: URL) async throws {
        guard let key = vault, active else { throw BackupError.signedOut }
        let invalid = BackupError.rejected("Invalid library source")
        guard (1...1024 * 1024 * 1024).contains(row.size),
              let url = URL(string: site + Self.legacy + "original") else { throw invalid }
        // Two files at peak: source and ciphertext, or ciphertext and
        // multipart body. Leave room for the OS and avoid a partial download.
        let required = 2 * VaultPhoto.maximumLength(row.size) + 64 * 1024 * 1024
        guard let free = try staging.resourceValues(forKeys: [.volumeAvailableCapacityKey]).volumeAvailableCapacity,
              Int64(free) >= required else {
            throw BackupError.failed("Not enough space to encrypt this file")
        }
        let source = ["node": row.name, "user": user, "blob": row.blob]
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONSerialization.data(withJSONObject: source)
        let file = try await download(request, limit: Int64(row.size))
        let manager = FileManager.default
        defer { try? manager.removeItem(at: file) }
        guard try file.resourceValues(forKeys: [.fileSizeKey]).fileSize == row.size else { throw invalid }
        let ext = [
            "video/mp4": "mp4", "video/quicktime": "mov", "video/webm": "webm",
            "video/x-matroska": "mkv", "image/heic": "heic", "image/heif": "heif",
        ][row.mime] ?? "img"
        let original = staging.appendingPathComponent(UUID().uuidString).appendingPathExtension(ext)
        try manager.moveItem(at: file, to: original)
        defer { try? manager.removeItem(at: original) }
        let name = VaultPhoto.title(try VaultPhoto.digest(original), key)
        if try await missing([name]).contains(name) {
            let target = staging.appendingPathComponent(UUID().uuidString)
            defer { try? manager.removeItem(at: target) }
            try await VaultPhoto.encryptSource(original, to: target, row: row, title: name, key: key)
            try manager.removeItem(at: original)
            try await sendMedia(folder: row.parent_node, name: name, file: target, source: source)
        }
        // Even after a successful finish, authenticate the stored copy against
        // the digest of the original before checkpointing its exact version.
        let node = try await verifyCopy(name: name, size: row.size)
        let args = source.merging(["copy": node, "title": name]) { _, new in new }
        guard try await call(Self.legacy + "verified", json: args)["message"] as? Bool == true else {
            throw BackupError.failed("Could not checkpoint copy")
        }
    }

    private func sendMedia(folder: String, name: String, file: URL, source: [String: String]? = nil) async throws {
        let mime = "application/octet-stream"
        let size = (try FileManager.default.attributesOfItem(atPath: file.path)[.size] as? NSNumber)?.intValue ?? 0
        let session = try Self.data(try await call(Self.drive + "uploads", json: [
            "parent_node": folder, "size": size, "filename": name, "mime": mime,
        ]))
        guard let id = session["upload_id"] as? String, id.range(of: "^[A-Za-z0-9_-]{1,140}$", options: .regularExpression) != nil else { throw BackupError.failed("The site did not start the upload") }
        let path = Self.drive + "uploads/" + (id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? id)
        if session["mode"] as? String == "direct" {
            try await sendDirect(upload: session, name: name, mime: mime, file: file, size: size)
        } else if session["mode"] as? String == "chunked" {
            let handle = try FileHandle(forReadingFrom: file)
            defer { try? handle.close() }
            var offset = 0
            while offset < size {
                try Task.checkCancellation()
                try handle.seek(toOffset: UInt64(offset))
                guard let chunk = try handle.read(upToCount: min(Self.chunkSize, size - offset)), !chunk.isEmpty else { throw BackupError.failed("Upload interrupted") }
                let reply = try Self.data(try await call(path + "/chunk?offset=\(offset)", method: "PUT", body: chunk, contentType: "application/octet-stream"))
                let received = (reply["received"] as? NSNumber)?.intValue ?? -1
                if chunk.isEmpty || received != offset + chunk.count || received > size { throw BackupError.failed("The site lost part of the upload") }
                offset = received
            }
        } else { throw BackupError.failed("Unknown upload mode") }
        let node: [String: Any]
        if let source {
            let args = source.merging(["upload_id": id, "title": name]) { _, new in new }
            guard let result = try await call(Self.legacy + "finish", json: args)["message"] as? [String: Any] else {
                throw BackupError.failed("Copy was not committed")
            }
            node = result
        } else {
            node = try Self.data(try await call(path + "/finish", json: ["parent_node": folder, "title": name]))
        }
        guard let result = node["name"] as? String, !result.isEmpty, node["title"] as? String == name, node["parent_node"] as? String == folder, node["size"] as? Int == size else { throw BackupError.failed("Upload did not return a file") }
    }

    private func sendDirect(upload: [String: Any], name: String, mime: String, file: URL, size: Int) async throws {
        guard let target = upload["url"] as? String, let url = URL(string: target), PhotosTransport.secure(url), active else { throw BackupError.failed("The site did not start the upload") }
        let boundary = "photos" + UUID().uuidString.replacingOccurrences(of: "-", with: "")
        let fields = upload["fields"] as? [String: Any] ?? [:]
        var head = Data()
        for (key, value) in fields {
            guard key.range(of: "^[a-zA-Z0-9_.-]+$", options: .regularExpression) != nil, key.lowercased() != "file", value is String else { throw BackupError.failed("Invalid storage form") }
            head.append(Data("--\(boundary)\r\nContent-Disposition: form-data; name=\"\(key)\"\r\n\r\n\(value)\r\n".utf8))
        }
        let safe = name.replacingOccurrences(of: "\"", with: "")
        let type = mime.isEmpty ? "application/octet-stream" : mime
        head.append(Data("--\(boundary)\r\nContent-Disposition: form-data; name=\"file\"; filename=\"\(safe)\"\r\nContent-Type: \(type)\r\n\r\n".utf8))
        let body = file.deletingLastPathComponent().appendingPathComponent("photos-upload-\(UUID().uuidString)")
        FileManager.default.createFile(atPath: body.path, contents: nil)
        defer { try? FileManager.default.removeItem(at: body) }
        let output = try FileHandle(forWritingTo: body)
        let input = try FileHandle(forReadingFrom: file)
        do {
            defer { try? output.close(); try? input.close() }
            try output.write(contentsOf: head)
            var offset = 0
            while offset < size {
                guard active, let chunk = try input.read(upToCount: min(Self.chunkSize, size - offset)), !chunk.isEmpty else { throw BackupError.failed("Upload interrupted") }
                try output.write(contentsOf: chunk)
                offset += chunk.count
            }
            try output.write(contentsOf: Data("\r\n--\(boundary)--\r\n".utf8))
        }
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("multipart/form-data; boundary=\(boundary)", forHTTPHeaderField: "Content-Type")
        guard active else { throw BackupError.signedOut }
        let (_, response) = try await session.upload(for: request, fromFile: body)
        guard active else { throw BackupError.signedOut }
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        if status < 200 || status >= 300 { throw BackupError.failed("Storage refused the file") }
    }

    private static func data(_ response: [String: Any]) throws -> [String: Any] {
        guard let data = response["data"] as? [String: Any] else { throw BackupError.failed("The site sent an unexpected answer") }
        return data
    }

    static func revoke(site: String, clientId: String, refreshToken: String) {
        guard PhotosTransport.validSite(site), let url = URL(string: site + "/api/method/frappe.integrations.oauth2.revoke_token") else { return }
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
        request.httpBody = form(["token": refreshToken, "token_type_hint": "refresh_token", "client_id": clientId])
        let session = PhotosTransport.makeSession()
        session.dataTask(with: request).resume()
        session.finishTasksAndInvalidate()
    }

    private func call(_ path: String, json: [String: Any]) async throws -> [String: Any] {
        try await call(path, body: try JSONSerialization.data(withJSONObject: json), contentType: "application/json")
    }

    private func call(_ path: String, method: String = "POST", body: Data, contentType: String) async throws -> [String: Any] {
        try await ensureFresh()
        var (status, data) = try await send(path, method: method, body: body, contentType: contentType)
        if status == 401 {
            try await refresh()
            (status, data) = try await send(path, method: method, body: body, contentType: contentType)
        }
        if status == 409 { throw BackupError.conflict }
        if [400, 413, 415, 417].contains(status) { throw BackupError.rejected("The site rejected an item (HTTP \(status))") }
        if !(200..<300).contains(status) { throw BackupError.failed("The site refused backup (HTTP \(status))") }
        return (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:]
    }

    private func send(_ path: String, method: String, body: Data, contentType: String) async throws -> (Int, Data) {
        let token = store.accessToken
        guard active, PhotosTransport.validToken(token), let url = URL(string: site + path) else { throw BackupError.signedOut }
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.setValue(contentType, forHTTPHeaderField: "Content-Type")
        let (data, response) = try await session.upload(for: request, from: body)
        guard active else { throw BackupError.signedOut }
        return ((response as? HTTPURLResponse)?.statusCode ?? 0, data)
    }

    private func ensureFresh() async throws {
        if !active { throw BackupError.signedOut }
        if store.expiresAt.timeIntervalSinceNow < 60 { try await refresh() }
    }

    private func refresh() async throws {
        let refreshToken = store.refreshToken
        guard active, let url = URL(string: site + "/api/method/frappe.integrations.oauth2.get_token") else { throw BackupError.signedOut }
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
        request.httpBody = Self.form(["grant_type": "refresh_token", "refresh_token": refreshToken, "client_id": store.clientId])
        let (data, response) = try await session.data(for: request)
        guard active else { throw BackupError.signedOut }
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        if status >= 500 || status == 429 { throw BackupError.failed("The site is not answering") }
        let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:]
        guard status == 200, let access = json["access_token"] as? String, PhotosTransport.validToken(access) else {
            if status == 401 || status == 400 { try ifActive { store.signOut() } }
            throw BackupError.signedOut
        }
        let expires = (json["expires_in"] as? NSNumber)?.doubleValue ?? 3600
        try ifActive { store.saveTokens(accessToken: access, refreshToken: json["refresh_token"] as? String ?? store.refreshToken, expiresIn: expires) }
    }

    private static func form(_ values: [String: String]) -> Data {
        var allowed = CharacterSet.alphanumerics
        allowed.insert(charactersIn: "-._~")
        return values.map { "\($0.key)=\($0.value.addingPercentEncoding(withAllowedCharacters: allowed) ?? "")" }
            .joined(separator: "&").data(using: .utf8)!
    }
}
