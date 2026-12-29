import Clibsodium
import Foundation

final class PhotosVideoReader {
    typealias Load = (_ range: Range<Int>, _ total: Int, _ done: @escaping (Data?) -> Void) -> () -> Void
    typealias Done = (Data?) -> Void

    static let chunk = 4 << 20
    private static let stride = chunk + 17
    private static let ahead = 2
    private static let keep = 8
    private static let prefix = 8

    private final class Slot {
        var bytes: [UInt8] = []
        var waiting: [Int: (range: Range<Int>, done: Done)] = [:]
        var cancel = {}
    }

    let size: Int
    private let start: Int
    private let last: Int
    private let macs: [UInt8]
    private let load: Load
    private var initial = crypto_secretstream_xchacha20poly1305_state()
    private var chain: [UInt8]
    private var slots: [Int: Slot] = [:]
    private var used: [Int] = []
    private var wanted: Set<Int>
    private var copying: Set<Int> = []
    private var parked: [Int: () -> Void] = [:]
    private var tickets = 0
    private var asleep = true
    private var closed = false

    init?(key: [UInt8], header: [UInt8], macs: [UInt8], start: Int, size: Int, load: @escaping Load) {
        guard key.count == 32, header.count == 24, start > 0, start < 1 << 53, size > 0, size < 1 << 53 else { return nil }
        last = (size - 1) / Self.chunk
        guard macs.count == (last + 1) * Self.prefix,
              crypto_secretstream_xchacha20poly1305_init_pull(&initial, header, key) == 0 else { return nil }
        chain = Array(header.suffix(Self.prefix)) + macs.dropLast(Self.prefix)
        for at in Self.prefix..<max(chain.count, Self.prefix) { chain[at] ^= chain[at - Self.prefix] }
        wanted = [0, last]
        self.macs = macs
        self.start = start
        self.size = size
        self.load = load
    }

    deinit { close() }

    func open(_ done: @escaping (Bool) -> Void) {
        var left = 2
        for index in [0, last] {
            _ = read(index * Self.chunk..<index * Self.chunk + 1) { piece in
                if piece == nil { self.close() }
                left -= 1
                if left == 0 { done(!self.closed) }
            }
        }
    }

    func read(_ range: Range<Int>, playing: Bool = false, done: @escaping Done) -> Int {
        tickets += 1
        let ticket = tickets, index = range.lowerBound / Self.chunk
        guard !closed, range.lowerBound >= 0, !range.isEmpty, range.upperBound <= size else {
            done(nil)
            return ticket
        }
        if playing, asleep, index != 0, index != last {
            parked[ticket] = { self.serve(ticket, index, range, playing: true, done: done) }
        } else {
            serve(ticket, index, range, playing: playing, done: done)
        }
        return ticket
    }

    func copy(from position: Int = 0, _ write: @escaping (Data) -> Bool, done: @escaping (Bool) -> Void) {
        guard !closed, position < size else {
            copying = []
            return done(!closed)
        }
        let index = position / Self.chunk
        copying = Set(index...min(index + Self.ahead, last))
        copying.sorted().forEach { _ = slot($0) }
        _ = read(position..<min(position + Self.chunk, size)) { piece in
            guard let piece, write(piece) else {
                self.copying = []
                return done(false)
            }
            self.copy(from: position + piece.count, write, done: done)
        }
    }

    func cancel(_ ticket: Int) {
        parked[ticket] = nil
        slots.values.forEach { $0.waiting[ticket] = nil }
        prune()
    }

    func wake() {
        asleep = false
        release()
    }

    func close() {
        guard !closed else { return }
        closed = true
        let waiting = slots.values.flatMap { $0.waiting.values }
        slots.keys.forEach(drop)
        sodium_memzero(&initial, MemoryLayout.size(ofValue: initial))
        release()
        waiting.forEach { $0.done(nil) }
    }

    private func release() {
        let ready = parked.sorted { $0.key < $1.key }
        parked = [:]
        ready.forEach { $0.value() }
    }

    private func serve(_ ticket: Int, _ index: Int, _ range: Range<Int>, playing: Bool, done: @escaping Done) {
        guard !closed else { return done(nil) }
        let slot = self.slot(index)
        let ready = slot.bytes.isEmpty ? nil : piece(slot, index, range)
        if ready == nil { slot.waiting[ticket] = (range, done) }
        if playing, index < last {
            let next = asleep ? [] : Array(index + 1...min(index + Self.ahead, last))
            wanted = Set([index, last] + next)
            next.forEach { _ = self.slot($0) }
        }
        prune()
        if let ready { done(ready) }
    }

    private func piece(_ slot: Slot, _ index: Int, _ range: Range<Int>) -> Data {
        let offset = index * Self.chunk
        return Data(slot.bytes[range.lowerBound - offset..<min(range.upperBound - offset, slot.bytes.count)])
    }

    private func slot(_ index: Int) -> Slot {
        used.removeAll { $0 == index }
        used.append(index)
        if let slot = slots[index] { return slot }
        let slot = Slot()
        slots[index] = slot
        let total = start + size + (last + 1) * (Self.stride - Self.chunk)
        let from = start + index * Self.stride
        let range = from..<min(from + Self.stride, total)
        slot.cancel = load(range, total) { [weak self] data in self?.finish(slot, index, data, count: range.count) }
        return slot
    }

    private func finish(_ slot: Slot, _ index: Int, _ data: Data?, count: Int) {
        guard slots[index] === slot else { return }
        if let data, data.count == count { slot.bytes = decrypt(data, index) }
        let answers = slot.waiting.values.map { ($0.done, slot.bytes.isEmpty ? nil : piece(slot, index, $0.range)) }
        slot.waiting = [:]
        slot.cancel = {}
        if slot.bytes.isEmpty { drop(index) }
        prune()
        answers.forEach { done, piece in done(piece) }
    }

    private func decrypt(_ data: Data, _ index: Int) -> [UInt8] {
        let part = index * Self.prefix..<(index + 1) * Self.prefix
        guard data.suffix(16).prefix(Self.prefix).elementsEqual(macs[part]) else { return [] }
        var state = initial
        defer { sodium_memzero(&state, MemoryLayout.size(ofValue: state)) }
        withUnsafeMutableBytes(of: &state.nonce) { nonce in
            nonce.storeBytes(of: UInt32(index + 1).littleEndian, as: UInt32.self)
            nonce[4...].copyBytes(from: chain[part])
        }
        var tag: UInt8 = 0
        var bytes = [UInt8](repeating: 0, count: data.count - 17)
        let opened = data.withUnsafeBytes {
            crypto_secretstream_xchacha20poly1305_pull(&state, &bytes, nil, &tag, $0.bindMemory(to: UInt8.self).baseAddress, UInt64(data.count), nil, 0) == 0
        }
        let expected = index == last ? crypto_secretstream_xchacha20poly1305_tag_final() : crypto_secretstream_xchacha20poly1305_tag_message()
        if opened, tag == expected { return bytes }
        sodium_memzero(&bytes, bytes.count)
        return []
    }

    private func prune() {
        for index in used {
            guard let slot = slots[index], slot.waiting.isEmpty else { continue }
            if slot.bytes.isEmpty ? !wanted.contains(index) && !copying.contains(index) : slots.count > Self.keep { drop(index) }
        }
    }

    private func drop(_ index: Int) {
        guard let slot = slots.removeValue(forKey: index) else { return }
        used.removeAll { $0 == index }
        slot.cancel()
        slot.cancel = {}
        sodium_memzero(&slot.bytes, slot.bytes.count)
        slot.bytes = []
    }
}

final class PhotosVideoDownload: NSObject, URLSessionDataDelegate {
    private let session: URLSession
    private let queue: DispatchQueue
    private let range: Range<Int>
    private let total: Int
    private let request: () -> URLRequest?
    private let done: (Data?) -> Void
    private var task: URLSessionDataTask?
    private var data = Data()
    private var retries = 2
    private var stopped = false

    init(session: URLSession, queue: DispatchQueue, range: Range<Int>, total: Int, request: @escaping () -> URLRequest?, done: @escaping (Data?) -> Void) {
        self.session = session
        self.queue = queue
        self.range = range
        self.total = total
        self.request = request
        self.done = done
    }

    func start() {
        guard !stopped else { return }
        guard var request = request() else { return queue.async { self.done(nil) } }
        request.setValue("bytes=\(range.lowerBound)-\(range.upperBound - 1)", forHTTPHeaderField: "Range")
        data = Data(capacity: range.count)
        let task = session.dataTask(with: request)
        task.delegate = self
        self.task = task
        task.resume()
    }

    func cancel() {
        stopped = true
        task?.cancel()
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse, completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
        let http = response as? HTTPURLResponse
        let exact = http?.statusCode == 206 && http?.value(forHTTPHeaderField: "Content-Range") == "bytes \(range.lowerBound)-\(range.upperBound - 1)/\(total)"
        completionHandler(exact ? .allow : .cancel)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive piece: Data) {
        guard data.count + piece.count <= range.count else { return cancel() }
        data.append(piece)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        self.task = nil
        if let error = error as? URLError, error.code != .cancelled, !stopped, retries > 0 {
            retries -= 1
            return queue.asyncAfter(deadline: .now() + 1) { self.start() }
        }
        done(error == nil && data.count == range.count ? data : nil)
        data = Data()
    }
}
