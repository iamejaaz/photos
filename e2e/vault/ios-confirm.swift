final class BackupStore {
    let accountLock = NSRecursiveLock()
    let site = "https://photos.example.com"
    let user = "fixture@example.com"
    var generation = UUID()
    let vaultKey: SymmetricKey? = SymmetricKey(size: .bits256)
    let signedIn = true, enabled = true
    let accessToken = "fixture", refreshToken = "unused", clientId = "unused"
    let expiresAt = Date.distantFuture
    let fixture = FixtureSession()

    func signOut() { fatalError() }
    func saveTokens(accessToken: String, refreshToken: String, expiresIn: Double) { fatalError() }
}

final class FixtureSession {
    var bytes = Data()
    var title = ""
    var status = 200
    var matches = 1
    var reads = 0
    var changeAccount: (() -> Void)?
    var loseAck = false
    var source = Data()
    var verified = 0

    func invalidateAndCancel() {}
    func data(for request: URLRequest) async throws -> (Data, URLResponse) { fatalError() }
    func upload(for request: URLRequest, fromFile file: URL) async throws -> (Data, URLResponse) { fatalError() }

    func response(_ request: URLRequest, _ code: Int) -> HTTPURLResponse {
        precondition(request.value(forHTTPHeaderField: "Authorization") == "Bearer fixture")
        return HTTPURLResponse(url: request.url!, statusCode: code, httpVersion: nil, headerFields: nil)!
    }

    func upload(for request: URLRequest, from body: Data) async throws -> (Data, URLResponse) {
        if !source.isEmpty {
            let route = request.url!.lastPathComponent
            func reply(_ message: Any) throws -> (Data, URLResponse) {
                (try JSONSerialization.data(withJSONObject: ["message": message]), response(request, 200))
            }
            if route == "photos.api.legacy.pending" {
                let row: [String: Any] = ["name": "src", "blob": "version", "mime": "image/png", "title": "photo.png",
                                         "size": source.count, "taken": "2025-01-01 00:00:00.000", "parent_node": "photos"]
                return try reply([row])
            }
            if route == "photos.api.vault.missing" { return try reply(bytes.isEmpty ? [title] : []) }
            if route == "chunk" { bytes = body }
            if route == "photos.api.legacy.finish" || route == "photos.api.legacy.verified" {
                let query = try JSONSerialization.jsonObject(with: body) as! [String: String]
                precondition(query["user"] == "fixture@example.com" && query["node"] == "src" &&
                             query["blob"] == "version" && query["title"] == title)
                if route.hasSuffix("finish") {
                    precondition(query["upload_id"] == "id")
                    if loseAck { throw URLError(.networkConnectionLost) }
                    return try reply(["name": "node", "parent_node": "photos", "title": title, "size": bytes.count])
                }
                precondition(query["copy"] == "node")
                verified += 1
                return try reply(true)
            }
        }
        if request.url!.path.hasSuffix("/uploads") {
            if source.isEmpty && !loseAck { return (Data(), response(request, 409)) }
            let session = ["data": ["mode": "chunked", "upload_id": "id"]]
            return (try JSONSerialization.data(withJSONObject: session), response(request, 200))
        }
        if request.url!.path.hasSuffix("/id/chunk") {
            precondition(body == bytes)
            let ack = ["data": ["received": body.count]]
            return (try JSONSerialization.data(withJSONObject: ack), response(request, 200))
        }
        if request.url!.path.hasSuffix("/id/finish") {
            throw URLError(.networkConnectionLost)
        }
        precondition(request.url!.path.hasSuffix("vault.library"))
        let query = try JSONSerialization.jsonObject(with: body) as! [String: String]
        precondition(query == ["title": title])
        let rows = Array(repeating: ["name": "node", "title": title], count: matches)
        return (try JSONSerialization.data(withJSONObject: ["message": rows]), response(request, 200))
    }

    func download(for request: URLRequest, delegate: URLSessionTaskDelegate) async throws -> (URL, URLResponse) {
        if request.url!.path.hasSuffix("legacy.original") {
            precondition(request.httpMethod == "POST")
            let file = URL(fileURLWithPath: UUID().uuidString)
            try source.write(to: file)
            return (file, response(request, status))
        }
        precondition(request.url!.absoluteString == "https://photos.example.com/api/method/photos.api.vault.original?node=node")
        let path = URL(fileURLWithPath: UUID().uuidString)
        reads += 1
        try bytes.write(to: path)
        changeAccount?()
        return (path, response(request, status))
    }
}

@main struct TestConfirmation {
    static func main() async throws {
        // A stalled media request must release the backup even without a callback.
        let (events, signal) = AsyncStream.makeStream(of: String.self)
        let blocked = Task<Void, Error> {
            try await VaultPhoto.request { _ in
                signal.yield("started")
                return { signal.yield("cancelled"); signal.finish() }
            }
        }
        var event = events.makeAsyncIterator()
        let first = await event.next()
        precondition(first == "started")
        blocked.cancel()
        do { try await blocked.value; fatalError("Cancelled export succeeded") }
        catch is CancellationError {}
        let last = await event.next()
        precondition(last == "cancelled")

        let data = try Data(contentsOf: URL(fileURLWithPath: CommandLine.arguments[1]))
        let cases = try JSONSerialization.jsonObject(with: data) as! [[String: Any]]
        for (index, row) in cases.enumerated() {
            let preview = try JSONSerialization.data(withJSONObject: row["metadata"]!)
            precondition(VaultPhoto.validPreview(preview, size: 1) == (row["valid"] as! Bool), "Case \(index)")
        }
        let store = BackupStore()
        for wifiOnly in [true, false] {
            let session = PhotosTransport.makeSession(wifiOnly: wifiOnly)
            precondition(session.configuration.allowsCellularAccess == !wifiOnly)
            precondition(session.configuration.allowsExpensiveNetworkAccess == !wifiOnly)
            session.invalidateAndCancel()
        }
        let client = BackupClient(store: store, wifiOnly: true)
        let fixture = store.fixture
        let source = URL(fileURLWithPath: "photo.png")
        let target = URL(fileURLWithPath: "backup.penc")
        let key = store.vaultKey!
        var bytes = Data(base64Encoded: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=")!
        bytes.append(Data(repeating: 7, count: 4194304))
        try bytes.write(to: source)
        fixture.title = try VaultPhoto.title(VaultPhoto.digest(source), key)
        try await VaultPhoto.encrypt(source, to: target, name: "photo.png", mime: "image/png", date: Date(),
            title: fixture.title, key: key, width: 1, height: 1, duration: 0)
        let original = try Data(contentsOf: target)
        let size = bytes.count
        func check(upload: URL?, valid: Bool) async throws {
            do {
                try await client.confirm(folder: "photos", name: fixture.title, size: size, upload: upload)
                try client.ifActive { precondition(valid, "Unverified backup reached completion") }
            } catch {
                if valid { throw error }
            }
        }
        fixture.bytes = original
        fixture.status = 403
        do {
            try await client.confirm(folder: "photos", name: fixture.title, size: size, upload: nil)
            fatalError("Denied duplicate reached completion")
        } catch BackupError.rejected(let reason) {
            precondition(reason.contains("hidden"))
        }
        fixture.status = 200
        try await check(upload: nil, valid: true)
        fixture.loseAck = true
        try await check(upload: target, valid: false)
        fixture.loseAck = false
        for upload in [nil, target] as [URL?] {
            fixture.bytes = original
            let count = fixture.reads
            try await check(upload: upload, valid: true)
            precondition(fixture.reads == count + 1)
            for index in [0, 8, 75, 150, original.count - 1, original.count - 256] {
                fixture.bytes = original
                fixture.bytes[index] ^= 1
                try await check(upload: upload, valid: false)
            }
            fixture.bytes = Data(original.dropLast())
            try await check(upload: upload, valid: false)
            fixture.bytes = original + Data([1])
            try await check(upload: upload, valid: false)
            fixture.bytes = original
            for n in [0, 2] {
                fixture.matches = n
                try await check(upload: upload, valid: false)
            }
            fixture.matches = 1
        }
        let id = String(fixture.title.dropLast(5))
        let sodium = Sodium()
        let raw = sodium.aead.xchacha20poly1305ietf.decrypt(
            nonceAndAuthenticatedCipherText: Array(original[72..<144]), secretKey: key.withUnsafeBytes { Array($0) },
            additionalData: Array(("PHS1:key:" + id).utf8))!
        let length = original[4..<8].reduce(0) { $0 * 256 + Int($1) }
        // Authenticated packets must still have the right final tag and content digest.
        for invalidTag in [true, false] {
            let writer = sodium.secretStream.xchacha20poly1305.initPush(secretKey: raw)!
            fixture.bytes = original.prefix(8 + length)
            fixture.bytes.append(contentsOf: writer.header())
            fixture.bytes.append(contentsOf: writer.push(message: Array(bytes.prefix(4194304)))!)
            var tail = Array(bytes.dropFirst(4194304))
            if !invalidTag { tail[0] ^= 1 }
            fixture.bytes.append(contentsOf: writer.push(message: tail, tag: invalidTag ? .MESSAGE : .FINAL)!)
            try await check(upload: nil, valid: false)
        }
        fixture.bytes = original
        let cancelled = Task {
            withUnsafeCurrentTask { $0?.cancel() }
            try await check(upload: nil, valid: false)
        }
        try await cancelled.value
        fixture.source = bytes
        let row = try await client.pending(after: "")[0]
        let staging = source.deletingLastPathComponent()
        fixture.bytes = Data()
        fixture.loseAck = true
        do {
            try await client.copy(row, staging: staging)
            fatalError("Marked interrupted copy")
        } catch is URLError {}
        precondition(fixture.verified == 0 && !fixture.bytes.isEmpty)
        fixture.loseAck = false
        try await client.copy(row, staging: staging)
        precondition(fixture.verified == 1)
        fixture.bytes[150] ^= 1
        do {
            try await client.copy(row, staging: staging)
            fatalError("Marked tampered copy")
        } catch BackupError.rejected {}
        precondition(fixture.verified == 1)
        fixture.bytes = Data()
        try await client.copy(row, staging: staging)
        precondition(fixture.verified == 2)
        print("PASS iOS legacy copy, interrupted finish, verified resume and tamper rejection")
        fixture.changeAccount = { store.generation = UUID() }
        try await check(upload: nil, valid: false)
        print("PASS iOS duplicate and conflict verification, interruption, tamper, truncation, ambiguity, cancellation and account change")
    }
}
