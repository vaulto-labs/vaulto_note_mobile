import Foundation
import React

/**
 * Audio files opened in Vaulto from another app ("Open in", "Copy to Vaulto
 * Note"): the iOS side of ShareIntentModule.kt, with the same calls. iOS puts
 * its own copy into Documents/Inbox; it moves to the cache's `shared` folder
 * and waits there until JS takes it (services/shareIntake).
 */
final class SharedFileStore {
  static let shared = SharedFileStore()

  private let lock = NSLock()
  /** Not taken by JS yet, oldest first. */
  private var pending: [[String: Any]] = []
  /** Copies made by this process: never leftovers of an earlier one. */
  private var produced = Set<String>()
  private var orphansTaken = false
  var onReceived: (() -> Void)?

  private let files = FileManager.default

  private var folder: URL? {
    files.urls(for: .cachesDirectory, in: .userDomainMask).first?.appendingPathComponent("shared", isDirectory: true)
  }

  private var inbox: URL? {
    files.urls(for: .documentDirectory, in: .userDomainMask).first?.appendingPathComponent("Inbox", isDirectory: true)
  }

  func receive(_ url: URL, from sourceApp: String?) {
    // Our own "Send audio recording" may offer Vaulto too: that file is never a new recording.
    if let sourceApp, sourceApp == Bundle.main.bundleIdentifier {
      removeFromInbox(url)
      return
    }
    // At once: the Inbox copy must not pass for a leftover while it is being moved.
    lock.lock()
    produced.insert(url.lastPathComponent)
    lock.unlock()
    // A large file must not hold up the first screen.
    DispatchQueue.global(qos: .userInitiated).async {
      let payload: [String: Any]
      do {
        let copy = try self.takeIn(url)
        payload = ["kind": "audio", "path": copy.absoluteString, "mimeType": Self.mimeType(copy.pathExtension), "name": url.lastPathComponent]
      } catch let error as ReadError {
        payload = ["kind": "error", "reason": error.rawValue]
      } catch {
        payload = ["kind": "error", "reason": ReadError.unreadable.rawValue]
      }
      self.lock.lock()
      self.pending.append(payload)
      self.lock.unlock()
      self.onReceived?()
    }
  }

  func take() -> [String: Any]? {
    lock.lock()
    defer { lock.unlock() }
    return pending.isEmpty ? nil : pending.removeFirst()
  }

  /** What an earlier run received and JS never took: once per process. */
  func takeOrphans() -> [[String: Any]] {
    lock.lock()
    defer { lock.unlock() }
    guard !orphansTaken else { return [] }
    orphansTaken = true
    let left = [folder, inbox].compactMap { $0 }.flatMap {
      (try? files.contentsOfDirectory(at: $0, includingPropertiesForKeys: [.contentModificationDateKey])) ?? []
    }
    return left.filter { !produced.contains($0.lastPathComponent) }.map { url in
      let modified = (try? url.resourceValues(forKeys: [.contentModificationDateKey]))?.contentModificationDate
      return ["path": url.absoluteString, "modifiedMs": (modified?.timeIntervalSince1970 ?? 0) * 1000]
    }
  }

  private enum ReadError: String, Error { case unreadable, empty }

  private func takeIn(_ url: URL) throws -> URL {
    guard let folder else { throw ReadError.unreadable }
    let scoped = url.startAccessingSecurityScopedResource()
    defer { if scoped { url.stopAccessingSecurityScopedResource() } }
    let size = (try? url.resourceValues(forKeys: [.fileSizeKey]))?.fileSize
    guard let size, let handle = try? FileHandle(forReadingFrom: url) else { throw ReadError.unreadable }
    guard size > 0 else {
      removeFromInbox(url)
      throw ReadError.empty
    }
    let head = (try? handle.read(upToCount: 16)) ?? Data()
    try? handle.close()

    let hinted = url.pathExtension.lowercased()
    let named = hinted.range(of: "^[a-z0-9]{1,5}$", options: .regularExpression) != nil ? hinted : "m4a"
    let name = "shared_\(Int(Date().timeIntervalSince1970 * 1000))_\(UUID().uuidString.prefix(6)).\(Self.savedExtension(named, head))"
    lock.lock()
    produced.insert(name)
    lock.unlock()
    let target = folder.appendingPathComponent(name)
    try files.createDirectory(at: folder, withIntermediateDirectories: true)
    if isInInbox(url) {
      try files.moveItem(at: url, to: target)
    } else {
      try files.copyItem(at: url, to: target)
    }
    // Moved with its old date it would look like a stale leftover.
    try? files.setAttributes([.modificationDate: Date()], ofItemAtPath: target.path)
    return target
  }

  private func isInInbox(_ url: URL) -> Bool {
    guard let inbox else { return false }
    return url.deletingLastPathComponent().resolvingSymlinksInPath().path == inbox.resolvingSymlinksInPath().path
  }

  private func removeFromInbox(_ url: URL) {
    if isInInbox(url) { try? files.removeItem(at: url) }
  }

  /** Speech services pick the decoder by the extension, so it has to be the real one (as in ShareIntentModule.kt). */
  static func savedExtension(_ hinted: String, _ head: Data) -> String {
    let bytes = [UInt8](head)
    func has(_ text: String, at offset: Int = 0) -> Bool {
      bytes.count >= offset + text.utf8.count && Array(bytes[offset..<(offset + text.utf8.count)]) == Array(text.utf8)
    }
    let actual: String?
    if has("RIFF"), has("WAVE", at: 8) {
      actual = "wav"
    } else if has("ftyp", at: 4) {
      return ["mp4", "m4b", "3gp", "mov"].contains(hinted) ? hinted : "m4a"
    } else if has("OggS") {
      actual = "ogg"
    } else if has("fLaC") {
      actual = "flac"
    } else if bytes.starts(with: [0x1A, 0x45, 0xDF, 0xA3]) {
      actual = "webm"
    } else if has("ID3") || (bytes.count >= 2 && bytes[0] == 0xFF && bytes[1] & 0xE0 == 0xE0 && bytes[1] & 0x06 != 0) {
      actual = "mp3"
    } else {
      actual = nil
    }
    return actual ?? hinted
  }

  private static func mimeType(_ ext: String) -> String {
    let known = ["wav": "audio/wav", "mp3": "audio/mpeg", "ogg": "audio/ogg", "flac": "audio/flac", "webm": "audio/webm",
                 "aac": "audio/aac", "amr": "audio/amr", "3gp": "audio/3gpp"]
    return known[ext] ?? "audio/mp4"
  }
}

@objc(VaultoShareIntent)
class ShareIntentModule: RCTEventEmitter {

  private static let event = "VaultoShareReceived"

  override static func requiresMainQueueSetup() -> Bool {
    return false
  }

  override func supportedEvents() -> [String]! {
    return [Self.event]
  }

  // A file that came while nobody listened stays in the queue: JS asks on start.
  override func startObserving() {
    SharedFileStore.shared.onReceived = { [weak self] in self?.sendEvent(withName: Self.event, body: nil) }
  }

  override func stopObserving() {
    SharedFileStore.shared.onReceived = nil
  }

  @objc(takePendingShare:rejecter:)
  func takePendingShare(_ resolve: @escaping RCTPromiseResolveBlock, rejecter reject: @escaping RCTPromiseRejectBlock) {
    resolve(SharedFileStore.shared.take())
  }

  @objc(takeOrphanedShares:rejecter:)
  func takeOrphanedShares(_ resolve: @escaping RCTPromiseResolveBlock, rejecter reject: @escaping RCTPromiseRejectBlock) {
    resolve(SharedFileStore.shared.takeOrphans())
  }
}
