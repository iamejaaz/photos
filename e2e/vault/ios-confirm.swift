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

    func invalidateAndCancel() {}
    func data(for request: URLRequest) async throws -> (Data, URLResponse) { fatalError() }
    func upload(for request: URLRequest, fromFile file: URL) async throws -> (Data, URLResponse) { fatalError() }

    func response(_ request: URLRequest, _ code: Int) -> HTTPURLResponse {
        precondition(request.value(forHTTPHeaderField: "Authorization") == "Bearer fixture")
        return HTTPURLResponse(url: request.url!, statusCode: code, httpVersion: nil, headerFields: nil)!
    }

    func upload(for request: URLRequest, from body: Data) async throws -> (Data, URLResponse) {
        if request.url!.path.hasSuffix("/uploads") {
            if !loseAck { return (Data(), response(request, 409)) }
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
        let data = try Data(contentsOf: URL(fileURLWithPath: CommandLine.arguments[1]))
        let cases = try JSONSerialization.jsonObject(with: data) as! [[String: Any]]
        for (index, row) in cases.enumerated() {
            let preview = try JSONSerialization.data(withJSONObject: row["metadata"]!)
            precondition(VaultPhoto.validPreview(preview, size: 1) == (row["valid"] as! Bool), "Case \(index)")
        }
        let store = BackupStore()
        let client = BackupClient(store: store)
        let fixture = store.fixture
        let source = URL(fileURLWithPath: "photo.png")
        let target = URL(fileURLWithPath: "backup.penc")
        let key = store.vaultKey!
        var bytes = Data(base64Encoded: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=")!
        bytes.append(Data(repeating: 7, count: 4194304))
        try bytes.write(to: source)
        fixture.title = try VaultPhoto.title(VaultPhoto.digest(source), key)
        try VaultPhoto.encrypt(source, to: target, name: "photo.png", mime: "image/png", date: Date(),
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
        let wrapped = try AES.GCM.SealedBox(combined: original.subdata(in: 72..<132))
        let raw = try AES.GCM.open(wrapped, using: key, authenticating: Data(("PHE2:key:" + id).utf8))
        let aad = Data("PHE2:chunk:\(id):1:\(size)".utf8)
        let changed = try AES.GCM.seal(Data(repeating: 9, count: size - 4194304), using: SymmetricKey(data: raw), authenticating: aad).combined!
        fixture.bytes = Data(original.dropLast(changed.count)) + changed
        try await check(upload: nil, valid: false)
        fixture.bytes = original
        let cancelled = Task {
            withUnsafeCurrentTask { $0?.cancel() }
            try await check(upload: nil, valid: false)
        }
        try await cancelled.value
        fixture.changeAccount = { store.generation = UUID() }
        try await check(upload: nil, valid: false)
        print("PASS iOS duplicate and conflict verification, interruption, tamper, truncation, ambiguity, cancellation and account change")
    }
}
