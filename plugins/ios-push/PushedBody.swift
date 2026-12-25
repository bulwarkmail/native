import Foundation

enum PushedBody {
  static let slots: UInt32 = 8
  static let maxBytes = 262_144
  static let valueBytes = 200_000

  static let properties = [
    "id", "threadId", "mailboxIds", "keywords", "size",
    "receivedAt", "from", "to", "cc", "subject", "preview", "hasAttachment", "sentAt",
    "bodyStructure", "textBody", "htmlBody", "bodyValues",
    "attachments", "blobId", "bcc", "replyTo",
    "messageId", "inReplyTo", "references", "headers",
  ]

  static func key(accountId: String, emailId: String) -> String {
    var hash: Int32 = 0
    for unit in "\(accountId)/\(emailId)".utf16 {
      hash = hash &* 31 &+ Int32(unit)
    }
    return "bulwark_pushed_body__\(UInt32(bitPattern: hash) % slots)"
  }

  static func envelope(owner: String, accountId: String, email: [String: Any]) -> Data? {
    let json: [String: Any] = ["owner": owner, "accountId": accountId, "email": email]
    guard let data = try? JSONSerialization.data(withJSONObject: json), data.count <= maxBytes else { return nil }
    return data
  }

  static func save(owner: String, accountId: String, email: [String: Any]) {
    guard let emailId = email["id"] as? String,
          let data = envelope(owner: owner, accountId: accountId, email: email) else { return }
    if !SharedKeychain.put(key(accountId: accountId, emailId: emailId), data: data) {
      pushLog.error("message copy not saved")
    }
  }

  static func remove(accountId: String, emailId: String) {
    SharedKeychain.remove(key(accountId: accountId, emailId: emailId))
  }
}
