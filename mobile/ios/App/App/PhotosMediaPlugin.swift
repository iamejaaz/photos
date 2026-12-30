import Foundation
import Capacitor
import CryptoKit
import Sodium

@objc(PhotosMediaPlugin)
public class PhotosMediaPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "PhotosMediaPlugin"
    public let jsName = "PhotosMedia"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "setSession", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "trim", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "clear", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "openVideo", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "readVideo", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "wakeVideo", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "closeVideo", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "closeVideos", returnType: CAPPluginReturnPromise),
    ]
    private var folder: URL { FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0].appendingPathComponent("media") }

    @objc func setSession(_ call: CAPPluginCall) {
        let origin = call.getString("origin") ?? "", token = call.getString("token") ?? ""
        DispatchQueue.main.async {
            PhotosMediaHandler.shared.setSession(origin: origin, token: token)
            call.resolve()
        }
    }

    @objc func clear(_ call: CAPPluginCall) {
        PhotosMediaHandler.shared.clear()
        call.resolve()
    }

    @objc func openVideo(_ call: CAPPluginCall) {
        let bytes = { (name: String) in [UInt8](Data(base64Encoded: call.getString(name) ?? "") ?? Data()) }
        var key = bytes("key")
        defer { Sodium().utils.zero(&key) }
        guard let path = call.getString("path"), let mime = call.getString("mime"), call.getInt("chunk") == PhotosVideoReader.chunk,
              let start = call.getInt("start"), let size = call.getInt("size") else { return call.reject("Cannot open video") }
        PhotosMediaHandler.shared.openVideo(path: path, mime: mime, key: key, header: bytes("header"), macs: bytes("macs"), start: start, size: size, kept: keptFolder(call), fresh: call.getObject("kept")?["fresh"] as? Bool ?? false) { id in
            guard let id else { return call.reject("Cannot open video") }
            call.resolve(["id": id, "url": "photos-media://video/" + id])
        }
    }

    private func keptFolder(_ call: CAPPluginCall) -> URL? {
        guard let kept = call.getObject("kept"), let key = kept["key"] as? String, let stamp = kept["stamp"] as? String else { return nil }
        let hash = SHA256.hash(data: Data((key + "|" + stamp).utf8)).map { String(format: "%02x", $0) }.joined()
        return folder.appendingPathComponent("video-" + hash)
    }

    @objc func readVideo(_ call: CAPPluginCall) {
        PhotosMediaHandler.shared.readVideo(call.getString("id") ?? "", from: call.getInt("from") ?? -1, to: call.getInt("to") ?? -1) { data in
            guard let data else { return call.reject("Cannot read video") }
            call.resolve(["data": data.base64EncodedString()])
        }
    }

    @objc func wakeVideo(_ call: CAPPluginCall) {
        PhotosMediaHandler.shared.wakeVideo(call.getString("id") ?? "")
        call.resolve()
    }

    @objc func closeVideo(_ call: CAPPluginCall) {
        PhotosMediaHandler.shared.closeVideo(call.getString("id") ?? "")
        call.resolve()
    }

    @objc func closeVideos(_ call: CAPPluginCall) {
        PhotosMediaHandler.shared.closeVideos()
        call.resolve()
    }

    @objc func trim(_ call: CAPPluginCall) {
        let budget = call.getDouble("budgetBytes").map { Int64(min($0, 9e18)) } ?? .max
        let fm = FileManager.default
        guard let folders = try? fm.contentsOfDirectory(at: folder, includingPropertiesForKeys: [.contentModificationDateKey]) else { return call.resolve() }
        var total = folders.reduce(Int64(0)) { $0 + size($1) }
        let modified = { (url: URL) in (try? url.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast }
        for url in folders.sorted(by: { modified($0) < modified($1) }) where total > budget {
            total -= size(url)
            try? fm.removeItem(at: url)
        }
        call.resolve()
    }

    private func size(_ url: URL) -> Int64 {
        let files = (try? FileManager.default.contentsOfDirectory(at: url, includingPropertiesForKeys: [.fileSizeKey])) ?? []
        return files.reduce(0) { $0 + Int64((try? $1.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0) }
    }
}
