import CoreGraphics
import Foundation
import Vision

/**
 * Reads handwriting on the device with Apple's text recognition (Vision): each
 * line of ink is drawn black on white and read like a photo of paper. Nothing
 * is downloaded and nothing leaves the device.
 *
 * No React in here: the file is also compiled on its own to be tested.
 */
struct InkTextReader {
  /** Height of the writing in the picture: Vision reads huge letters worse. */
  var lineHeight: CGFloat = 48
  /** Pen width in the picture. */
  var penWidth: CGFloat = 3.5
  private let margin: CGFloat = 32

  private static let maxSide: CGFloat = 4096
  /** A dot or a dash alone is not blown up to the height of a line. */
  private static let maxScale: CGFloat = 4

  // MARK: - Languages

  /** What this version of the system reads ("en-US", "ru-RU", ...): more with every iOS. */
  static let languages: [String] = {
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    return (try? request.supportedRecognitionLanguages()) ?? []
  }()

  /** The system's language for one of the app's tags ("ru", "zh-Hani-CN"), or nil. */
  static func language(for tag: String, among languages: [String] = languages) -> String? {
    if languages.contains(tag) { return tag }
    let known = ["zh-Hani-CN": "zh-Hans", "zh-Hani-TW": "zh-Hant", "zh-Hani-HK": "zh-Hant", "no": "nb-NO", "nn-NO": "nn-NO"]
    if let same = known[tag] { return languages.contains(same) ? same : nil }
    let parts = tag.split(separator: "-")
    // Another script of the language ("sr-Latn") is not the same reading.
    if parts.count > 1, parts[1].count == 4 { return nil }
    return languages.first { $0.split(separator: "-").first == parts.first }
  }

  // MARK: - Reading

  /** The text of one line of strokes, each a flat [x, y, t, ...]; "" when nothing is read. */
  func read(_ strokes: [[Double]], language: String) -> String {
    guard let image = draw(strokes) else { return "" }
    let text = read(image, language, corrects: true)
    // Written in none of the languages asked for: the system finds out which.
    // Not from the start: it then takes sums for Chinese.
    if text.isEmpty { return read(image, language, corrects: true, detects: true) }
    // Sums and numbers are not words to correct ("x = 5" came out as "× = 5").
    if text.range(of: "\\p{L}{3}", options: .regularExpression) == nil {
      let plain = read(image, language, corrects: false)
      return plain.isEmpty ? text : plain
    }
    return text
  }

  private func read(_ image: CGImage, _ language: String, corrects: Bool, detects: Bool = false) -> String {
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.recognitionLanguages = language.hasPrefix("en") ? [language] : [language, "en-US"]
    request.automaticallyDetectsLanguage = detects
    request.usesLanguageCorrection = corrects
    try? VNImageRequestHandler(cgImage: image).perform([request])
    return Self.text(of: request.results ?? [], rightToLeft: language.hasPrefix("ar"))
  }

  /** The pieces of the one line in reading order. */
  private static func text(of found: [VNRecognizedTextObservation], rightToLeft: Bool) -> String {
    found
      .sorted { rightToLeft ? $0.boundingBox.maxX > $1.boundingBox.maxX : $0.boundingBox.minX < $1.boundingBox.minX }
      .compactMap { $0.topCandidates(1).first?.string }
      .joined(separator: " ")
  }

  func draw(_ strokes: [[Double]]) -> CGImage? {
    var box = CGRect.null
    let lines: [[CGPoint]] = strokes.compactMap { flat in
      let points = stride(from: 0, to: flat.count - 2, by: 3).map { CGPoint(x: flat[$0], y: flat[$0 + 1]) }
      guard !points.isEmpty, points.allSatisfy({ $0.x.isFinite && $0.y.isFinite }) else { return nil }
      for point in points { box = box.union(CGRect(origin: point, size: .zero)) }
      return points
    }
    guard !lines.isEmpty, !box.isNull else { return nil }
    let scale = min(lineHeight / max(box.height, 1), (Self.maxSide - 2 * margin) / max(box.width, 1), Self.maxScale)
    let width = Int((box.width * scale + 2 * margin).rounded(.up))
    let height = Int((box.height * scale + 2 * margin).rounded(.up))
    guard let context = CGContext(
      data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
      space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.none.rawValue)
    else { return nil }
    context.setFillColor(gray: 1, alpha: 1)
    context.fill(CGRect(x: 0, y: 0, width: width, height: height))
    context.setStrokeColor(gray: 0, alpha: 1)
    context.setLineCap(.round)
    context.setLineJoin(.round)
    context.setLineWidth(penWidth)
    // The ink's y goes down, the picture's goes up.
    let place = { (point: CGPoint) in
      CGPoint(x: (point.x - box.minX) * scale + margin, y: CGFloat(height) - (point.y - box.minY) * scale - margin)
    }
    for points in lines {
      context.beginPath()
      context.move(to: place(points[0]))
      for (previous, next) in zip(points.dropFirst(), points.dropFirst(2)) {
        let from = place(previous)
        let to = place(next)
        context.addQuadCurve(to: CGPoint(x: (from.x + to.x) / 2, y: (from.y + to.y) / 2), control: from)
      }
      // A single sample is a dot: a line to itself with a round cap.
      context.addLine(to: place(points[points.count - 1]))
      context.strokePath()
    }
    return context.makeImage()
  }
}
