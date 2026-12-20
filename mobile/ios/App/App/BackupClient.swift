import Foundation

enum BackupError: LocalizedError {
    case signedOut
    case rejected(String)
    case failed(String)

    var errorDescription: String? {
        switch self {
        case .signedOut: return "Sign in to Frappe Photos again to keep backing up"
        case .rejected(let message), .failed(let message): return message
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

    var active: Bool { store.signedIn && store.enabled && store.site == site && store.user == user }

    init(store: BackupStore) {
        site = store.site
        user = store.user
        self.store = store
        let configuration = URLSessionConfiguration.default
        configuration.timeoutIntervalForRequest = 120
        configuration.httpCookieStorage = nil
        configuration.httpShouldSetCookies = false
        session = URLSession(configuration: configuration)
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

    func upload(folder: String, name: String, file: URL) async throws {
        let mime = "application/octet-stream"
        let size = (try FileManager.default.attributesOfItem(atPath: file.path)[.size] as? NSNumber)?.intValue ?? 0
        let session = try Self.data(try await call(Self.drive + "uploads", json: [
            "parent_node": folder, "size": size, "filename": name, "mime": mime,
        ]))
        guard let id = session["upload_id"] as? String, !id.isEmpty else { throw BackupError.failed("The site did not start the upload") }
        let path = Self.drive + "uploads/" + (id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? id)
        if session["mode"] as? String == "direct" {
            try await sendDirect(upload: session, name: name, mime: mime, file: file, size: size)
        } else {
            let handle = try FileHandle(forReadingFrom: file)
            defer { try? handle.close() }
            var offset = 0
            while offset < size {
                try handle.seek(toOffset: UInt64(offset))
                let chunk = handle.readData(ofLength: min(Self.chunkSize, size - offset))
                let reply = try Self.data(try await call(path + "/chunk?offset=\(offset)", method: "PUT", body: chunk, contentType: "application/octet-stream"))
                let received = (reply["received"] as? NSNumber)?.intValue ?? -1
                if received <= offset || received > size { throw BackupError.failed("The site lost part of the upload") }
                offset = received
            }
        }
        let node = try Self.data(try await call(path + "/finish", json: ["parent_node": folder, "title": name]))
        guard let result = node["name"] as? String, !result.isEmpty else { throw BackupError.failed("Upload did not return a file") }
    }

    private func sendDirect(upload: [String: Any], name: String, mime: String, file: URL, size: Int) async throws {
        guard let target = upload["url"] as? String, let url = URL(string: target) else { throw BackupError.failed("The site did not start the upload") }
        let boundary = "photos" + UUID().uuidString.replacingOccurrences(of: "-", with: "")
        let fields = upload["fields"] as? [String: Any] ?? [:]
        var head = Data()
        for (key, value) in fields {
            head.append(Data("--\(boundary)\r\nContent-Disposition: form-data; name=\"\(key)\"\r\n\r\n\(value)\r\n".utf8))
        }
        let safe = name.replacingOccurrences(of: "\"", with: "")
        let type = mime.isEmpty ? "application/octet-stream" : mime
        head.append(Data("--\(boundary)\r\nContent-Disposition: form-data; name=\"file\"; filename=\"\(safe)\"\r\nContent-Type: \(type)\r\n\r\n".utf8))
        let body = FileManager.default.temporaryDirectory.appendingPathComponent("photos-upload-\(UUID().uuidString)")
        FileManager.default.createFile(atPath: body.path, contents: nil)
        defer { try? FileManager.default.removeItem(at: body) }
        let output = try FileHandle(forWritingTo: body)
        let input = try FileHandle(forReadingFrom: file)
        do {
            defer { try? output.close(); try? input.close() }
            output.write(head)
            var offset = 0
            while offset < size {
                let chunk = input.readData(ofLength: min(Self.chunkSize, size - offset))
                if chunk.isEmpty { break }
                output.write(chunk)
                offset += chunk.count
            }
            output.write(Data("\r\n--\(boundary)--\r\n".utf8))
        }
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("multipart/form-data; boundary=\(boundary)", forHTTPHeaderField: "Content-Type")
        let (_, response) = try await session.upload(for: request, fromFile: body)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        if status < 200 || status >= 300 { throw BackupError.failed("Storage refused the file") }
    }

    private static func data(_ response: [String: Any]) throws -> [String: Any] {
        guard let data = response["data"] as? [String: Any] else { throw BackupError.failed("The site sent an unexpected answer") }
        return data
    }

    static func revoke(site: String, clientId: String, refreshToken: String) {
        guard let url = URL(string: site + "/api/method/frappe.integrations.oauth2.revoke_token") else { return }
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
        request.httpBody = form(["token": refreshToken, "token_type_hint": "refresh_token", "client_id": clientId])
        URLSession.shared.dataTask(with: request).resume()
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
        if [400, 413, 415, 417].contains(status) { throw BackupError.rejected(Self.serverMessage(data, status: status)) }
        if status >= 400 { throw BackupError.failed(Self.serverMessage(data, status: status)) }
        return (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:]
    }

    private func send(_ path: String, method: String, body: Data, contentType: String) async throws -> (Int, Data) {
        let token = store.accessToken
        guard active, let url = URL(string: site + path) else { throw BackupError.signedOut }
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.setValue(contentType, forHTTPHeaderField: "Content-Type")
        let (data, response) = try await session.upload(for: request, from: body)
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
        guard status < 400, let access = json["access_token"] as? String else {
            store.signOut()
            throw BackupError.signedOut
        }
        let expires = (json["expires_in"] as? NSNumber)?.doubleValue ?? 3600
        store.saveTokens(accessToken: access, refreshToken: json["refresh_token"] as? String ?? store.refreshToken, expiresIn: expires)
    }

    private static func form(_ values: [String: String]) -> Data {
        var allowed = CharacterSet.alphanumerics
        allowed.insert(charactersIn: "-._~")
        return values.map { "\($0.key)=\($0.value.addingPercentEncoding(withAllowedCharacters: allowed) ?? "")" }
            .joined(separator: "&").data(using: .utf8)!
    }

    private static func firstError(_ data: Data) -> [String: Any]? {
        let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:]
        return (json["errors"] as? [Any])?.first as? [String: Any]
    }

    private static func serverMessage(_ data: Data, status: Int) -> String {
        if let text = firstError(data)?["message"] as? String, !text.isEmpty { return text }
        let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:]
        if let messages = json["_server_messages"] as? String,
           let list = (try? JSONSerialization.jsonObject(with: Data(messages.utf8))) as? [String],
           let first = list.first,
           let message = (try? JSONSerialization.jsonObject(with: Data(first.utf8))) as? [String: Any],
           let text = message["message"] as? String {
            return text
        }
        return json["exception"] as? String ?? "The site answered \(status)"
    }
}
