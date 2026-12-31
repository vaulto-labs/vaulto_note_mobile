import Foundation

// Test driver for ios/VaultoNote/AudioFileGcm.swift (tests/audioFileGcm.test.cjs):
// one operation per line of stdin (tab-separated), one JSON result per line.
@main
struct AudioFileGcmCli {
  static func main() throws {
    while let line = readLine() {
      let args = line.components(separatedBy: "\t")
      let src = URL(fileURLWithPath: args[1]), dst = URL(fileURLWithPath: args[2])
      let key = { (hex: String) throws -> Data in try AudioFileGcm.key(hex: hex) }
      let optional = { (hex: String) throws -> Data? in hex.isEmpty ? nil : try key(hex) }
      do {
        let r: AudioFileGcm.Result
        switch args[0] {
        case "encrypt": r = try AudioFileGcm.encryptFile(src, dst, key: key(args[3]), prefix: args[4])
        case "decrypt": r = try AudioFileGcm.decryptFile(src, dst, key: key(args[3]))
        case "upload": r = try AudioFileGcm.toUpload(src, dst, localKey: key(args[3]), masterKey: optional(args[4]))
        case "download": r = try AudioFileGcm.fromDownload(src, dst, masterKey: optional(args[3]), localKey: key(args[4]), prefix: args[5])
        case "reencrypt": r = try AudioFileGcm.reencryptFile(src, dst, oldKey: key(args[3]), newKey: key(args[4]), prefix: args[5])
        default: fatalError(args[0])
        }
        print("{\"sha256\":\"\(r.sha256)\",\"size\":\(r.size),\"head\":\"\(r.head)\"}")
      } catch AudioFileGcm.Failure.unsupported {
        print("{\"error\":\"unsupported\"}")
      } catch AudioFileGcm.Failure.badTag {
        print("{\"error\":\"tag\"}")
      } catch AudioFileGcm.Failure.notEncrypted {
        print("{\"error\":\"not_e2ee\"}")
      } catch AudioFileGcm.Failure.failed(let message) {
        FileHandle.standardError.write(Data(message.utf8))
        exit(1)
      }
    }
  }
}
