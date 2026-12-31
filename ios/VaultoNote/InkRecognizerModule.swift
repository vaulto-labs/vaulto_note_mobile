import Foundation

/**
 * Handwriting recognition for JS: the iOS side of InkRecognizer.kt, with the
 * same calls (modules/ink-input). The languages come with the system, so a
 * supported one is always ready and nothing is downloaded.
 */
@objc(InkRecognizer)
class InkRecognizerModule: NSObject {

  /** One line at a time: reading is heavy, and the app keeps drawing meanwhile. */
  private let queue = DispatchQueue(label: "com.vaultonote.inkrecognizer", qos: .userInitiated)

  @objc
  static func requiresMainQueueSetup() -> Bool {
    return false
  }

  /** Those of the given tags this version of the system can read. */
  @objc(inkLanguages:resolver:rejecter:)
  func inkLanguages(
    _ tags: [String],
    resolver resolve: @escaping RCTPromiseResolveBlock,
    rejecter reject: @escaping RCTPromiseRejectBlock
  ) {
    queue.async { resolve(tags.filter { InkTextReader.language(for: $0) != nil }) }
  }

  @objc(inkModelStatus:resolver:rejecter:)
  func inkModelStatus(
    _ tag: String,
    resolver resolve: @escaping RCTPromiseResolveBlock,
    rejecter reject: @escaping RCTPromiseRejectBlock
  ) {
    queue.async { resolve(InkTextReader.language(for: tag) == nil ? "unsupported" : "ready") }
  }

  @objc(downloadInkModel:resolver:rejecter:)
  func downloadInkModel(
    _ tag: String,
    resolver resolve: @escaping RCTPromiseResolveBlock,
    rejecter reject: @escaping RCTPromiseRejectBlock
  ) {
    queue.async { resolve(InkTextReader.language(for: tag) != nil) }
  }

  /** The text of each line, in order ("" where nothing was read). */
  @objc(recognizeInk:lines:resolver:rejecter:)
  func recognizeInk(
    _ tag: String,
    lines: [[String: Any]],
    resolver resolve: @escaping RCTPromiseResolveBlock,
    rejecter reject: @escaping RCTPromiseRejectBlock
  ) {
    queue.async {
      guard let language = InkTextReader.language(for: tag) else {
        resolve(lines.map { _ in "" })
        return
      }
      let reader = InkTextReader()
      resolve(lines.map { line in
        // Pictures and requests of a whole page would pile up otherwise.
        autoreleasepool { reader.read(line["strokes"] as? [[Double]] ?? [], language: language) }
      })
    }
  }
}
