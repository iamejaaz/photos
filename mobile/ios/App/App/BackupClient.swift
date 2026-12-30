import CryptoKit
import Foundation

enum BackupError: LocalizedError {
    case conflict
    case signedOut
    case hidden
    case rejected(String)
    case storageFull(String)
    case failed(String)
    case unavailable(Int)

    var errorDescription: String? {
        switch self {
        case .conflict: return "File name conflict"
        case .signedOut: return "Sign in to Frappe Photos again to keep backing up"
        case .hidden: return "Access denied. Unlock hidden photos to verify this item."
        case .rejected(let message), .storageFull(let message), .failed(let message): return message
        case .unavailable(let status): return "The site is not answering (HTTP \(status))"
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
    private static let chunkSize = 4 * 1024 * 1024
    private static let drive = "/api/suite/drive/"
    private static let retries = 3
    private let store: BackupStore
    private let session: URLSession

    private let site: String
    private let user: String

    let vault: SymmetricKey?
    private let generation: UUID
    private let refreshLock = NSLock()
    private var refreshing: Task<Void, Error>?
    private var proofsMissing = false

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

    static func retryable(_ error: Error) -> Bool {
        if case BackupError.unavailable = error { return true }
        guard let error = error as? URLError else { return false }
        return error.code != .cancelled
    }

    private static func retryable(_ status: Int) -> Bool { status == 408 || status == 429 || status >= 500 }

    func retrying<T>(_ attempt: (Int) async throws -> T) async throws -> T {
        var tried = 0
        while true {
            do {
                return try await attempt(tried)
            } catch where tried < Self.retries && Self.retryable(error) {
                try await Task.sleep(nanoseconds: 2_000_000_000 << UInt64(tried))
                tried += 1
            }
        }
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

    func proven(_ sizes: [String: Int]) async throws -> Set<String> {
        guard let key = vault, !sizes.isEmpty, !proofsMissing else { return [] }
        let body = try JSONSerialization.data(withJSONObject: ["names": Array(sizes.keys)])
        do {
            let data = try await retrying { _ in try await answer("/api/method/photos.api.vault.proofs", body: body, contentType: "application/json") }
            return VaultPhoto.proven(data, sizes: sizes, key: key)
        } catch {
            guard active else { throw error }
            proofsMissing = !Self.retryable(error)
            return []
        }
    }

    func stored(_ title: String) async throws -> (node: String, paired: Bool, pairs: Bool)? {
        let result = try await call("/api/method/photos.api.vault.library", json: ["title": title])
        guard let rows = result["message"] as? [[String: Any]], rows.count < 2 else { throw BackupError.rejected("Cannot identify a unique backup") }
        guard let row = rows.first else { return nil }
        guard row["title"] as? String == title, let node = row["name"] as? String,
              node.range(of: "^[a-zA-Z0-9_-]{1,140}$", options: .regularExpression) != nil else { throw BackupError.rejected("Cannot identify a unique backup") }
        return (node, row["live_video"] is String, row.keys.contains("live_video"))
    }

    func fileKey(_ node: String, title: String) async throws -> [UInt8] {
        guard let key = vault, let url = URL(string: site + "/api/method/photos.api.vault.preview?node=" + node) else { throw BackupError.signedOut }
        try await ensureFresh()
        for attempt in 0...1 {
            let token = store.accessToken
            guard active, PhotosTransport.validToken(token) else { throw BackupError.signedOut }
            var request = URLRequest(url: url)
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
            request.setValue("application/octet-stream", forHTTPHeaderField: "Accept")
            let (data, response) = try await session.data(for: request)
            guard active else { throw BackupError.signedOut }
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            if status == 401 && attempt == 0 {
                try await refresh(token)
                continue
            }
            if status == 403 { throw BackupError.hidden }
            if Self.retryable(status) { throw BackupError.unavailable(status) }
            guard status == 200 else { throw BackupError.failed("Could not read backup") }
            return try VaultPhoto.fileKey(data, title: title, key: key)
        }
        throw BackupError.signedOut
    }

    func pair(still: String, clip: String, packet: String) async throws -> Bool {
        try await call("/api/method/photos.api.vault.pair", json: ["still": still, "clip": clip, "packet": packet])["message"] as? Bool ?? false
    }

    func index(_ node: String, details: VaultPhoto.Details) async {
        guard let key = vault, let packet = try? VaultPhoto.index(details, node: node, key: key) else { return }
        _ = try? await call("/api/method/photos.api.vault.set_index", json: ["node": node, "packet": packet])
    }

    func screen(_ node: String, packet: String) async {
        _ = try? await call("/api/method/photos.api.vault.set_screen", json: ["node": node, "packet": packet])
    }

    @discardableResult
    func confirm(folder: String, name: String, size: Int, taken: Date, upload: URL?) async throws -> String {
        if let upload {
            do {
                return try await sendMedia(folder: folder, name: name, taken: taken, file: upload)
            } catch BackupError.conflict {
                try Task.checkCancellation()
            }
        }
        guard let key = vault, active else { throw BackupError.signedOut }
        let result = try await call("/api/method/photos.api.vault.library", json: ["title": name])
        guard let rows = result["message"] as? [[String: Any]], rows.count == 1,
              rows[0]["title"] as? String == name, let node = rows[0]["name"] as? String,
              node.range(of: "^[a-zA-Z0-9_-]{1,140}$", options: .regularExpression) != nil,
              let url = URL(string: site + "/api/method/photos.api.vault.original?node=" + node)
        else { throw BackupError.rejected("Cannot identify a unique backup") }
        try await ensureFresh()
        for attempt in 0...1 {
            let token = store.accessToken
            guard active, PhotosTransport.validToken(token) else { throw BackupError.signedOut }
            var request = URLRequest(url: url)
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
            request.setValue("application/octet-stream", forHTTPHeaderField: "Accept")
            let delegate = BackupDownload(limit: VaultPhoto.maximumLength(size))
            let (file, response) = try await session.download(for: request, delegate: delegate)
            defer { try? FileManager.default.removeItem(at: file) }
            guard active else { throw BackupError.signedOut }
            guard let http = response as? HTTPURLResponse, http.url == url else { throw BackupError.failed("Unexpected backup response") }
            if http.statusCode == 401 && attempt == 0 {
                try await refresh(token)
                continue
            }
            if http.statusCode == 403 {
                throw BackupError.rejected("Access denied. Unlock hidden photos to verify this item.")
            }
            if Self.retryable(http.statusCode) { throw BackupError.unavailable(http.statusCode) }
            guard http.statusCode == 200 else { throw BackupError.failed("Could not read backup") }
            do {
                try VaultPhoto.verify(file, title: name, size: size, key: key)
            } catch {
                guard active else { throw BackupError.signedOut }
                throw BackupError.rejected("Existing backup could not be verified")
            }
            return node
        }
        throw BackupError.signedOut
    }

    static func ticket(_ file: URL) -> URL { file.appendingPathExtension("id") }

    private func received(_ id: String, size: Int) async throws -> Int? {
        do {
            let reply = try Self.data(try await call(Self.drive + "uploads/\(id)/chunk?offset=0", method: "PUT", body: Data(), contentType: "application/octet-stream"))
            guard let received = (reply["received"] as? NSNumber)?.intValue, received <= size else { return nil }
            return received
        } catch BackupError.rejected {
            return nil
        } catch BackupError.failed {
            return nil
        }
    }

    private func sendMedia(folder: String, name: String, taken: Date, file: URL) async throws -> String {
        let mime = "application/octet-stream"
        let size = (try FileManager.default.attributesOfItem(atPath: file.path)[.size] as? NSNumber)?.intValue ?? 0
        let ticket = Self.ticket(file)
        let saved = (try? String(contentsOf: ticket, encoding: .utf8))?.split(separator: "\n").map(String.init) ?? []
        var id = saved.count == 2 && saved[1] == folder ? saved[0] : ""
        var offset = id.isEmpty ? nil : try await received(id, size: size)
        if offset == nil {
            let session = try Self.data(try await call(Self.drive + "uploads", json: [
                "parent_node": folder, "size": size, "filename": name, "mime": mime,
            ]))
            id = session["upload_id"] as? String ?? ""
            guard id.range(of: "^[A-Za-z0-9_-]{1,140}$", options: .regularExpression) != nil else { throw BackupError.failed("The site did not start the upload") }
            if session["mode"] as? String == "direct" {
                try await sendDirect(upload: session, name: name, mime: mime, file: file, size: size)
                offset = size
            } else if session["mode"] as? String == "chunked" {
                try Data("\(id)\n\(folder)".utf8).write(to: ticket, options: .atomic)
                offset = 0
            } else { throw BackupError.failed("Unknown upload mode") }
        }
        let path = Self.drive + "uploads/" + id
        if var offset, offset < size {
            let handle = try FileHandle(forReadingFrom: file)
            defer { try? handle.close() }
            while offset < size {
                try Task.checkCancellation()
                try handle.seek(toOffset: UInt64(offset))
                guard let chunk = try handle.read(upToCount: min(Self.chunkSize, size - offset)), !chunk.isEmpty else { throw BackupError.failed("Upload interrupted") }
                let reply = try Self.data(try await call(path + "/chunk?offset=\(offset)", method: "PUT", body: chunk, contentType: "application/octet-stream"))
                let received = (reply["received"] as? NSNumber)?.intValue ?? -1
                if chunk.isEmpty || received != offset + chunk.count || received > size { throw BackupError.failed("The site lost part of the upload") }
                offset = received
            }
        }
        let node = try Self.data(try await call(path + "/finish", json: [
            "parent_node": folder, "title": name, "content_modified": ISO8601DateFormatter().string(from: taken),
        ]))
        guard let result = node["name"] as? String, !result.isEmpty, node["title"] as? String == name, node["parent_node"] as? String == folder, node["size"] as? Int == size else { throw BackupError.failed("Upload did not return a file") }
        return result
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
        if Self.retryable(status) { throw BackupError.unavailable(status) }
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

    private static func message(_ data: Data) -> String? {
        let answer = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
        return ((answer?["errors"] as? [[String: Any]])?.first?["message"] as? String).flatMap { $0.isEmpty ? nil : $0 }
    }

    private func call(_ path: String, method: String = "POST", body: Data, contentType: String) async throws -> [String: Any] {
        let data = try await answer(path, method: method, body: body, contentType: contentType)
        return (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:]
    }

    private func answer(_ path: String, method: String = "POST", body: Data, contentType: String) async throws -> Data {
        try await ensureFresh()
        let token = store.accessToken
        var (status, data) = try await send(path, token: token, method: method, body: body, contentType: contentType)
        if status == 401 {
            try await refresh(token)
            (status, data) = try await send(path, token: store.accessToken, method: method, body: body, contentType: contentType)
        }
        if status == 409 { throw BackupError.conflict }
        if status == 413 { throw BackupError.storageFull(Self.message(data) ?? "Your storage is full") }
        if [400, 415, 417, 422].contains(status) { throw BackupError.rejected(Self.message(data) ?? "The site rejected an item (HTTP \(status))") }
        if Self.retryable(status) { throw BackupError.unavailable(status) }
        if !(200..<300).contains(status) { throw BackupError.failed("The site refused backup (HTTP \(status))") }
        return data
    }

    private func send(_ path: String, token: String, method: String, body: Data, contentType: String) async throws -> (Int, Data) {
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
        let token = store.accessToken
        if store.expiresAt.timeIntervalSinceNow < 60 { try await refresh(token) }
    }

    private func refresh(_ used: String) async throws {
        let current = refreshLock.withLock { () -> Task<Void, Error>? in
            if let refreshing { return refreshing }
            guard store.accessToken == used else { return nil }
            let task = Task {
                defer { refreshLock.withLock { refreshing = nil } }
                try await requestTokens()
            }
            refreshing = task
            return task
        }
        try await current?.value
    }

    private func requestTokens() async throws {
        let refreshToken = store.refreshToken
        guard active, let url = URL(string: site + "/api/method/frappe.integrations.oauth2.get_token") else { throw BackupError.signedOut }
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
        request.httpBody = Self.form(["grant_type": "refresh_token", "refresh_token": refreshToken, "client_id": store.clientId])
        let (data, response) = try await session.data(for: request)
        guard active else { throw BackupError.signedOut }
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        if Self.retryable(status) { throw BackupError.unavailable(status) }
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
