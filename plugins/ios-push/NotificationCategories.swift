import Foundation
import UserNotifications

/// Registers notification categories for mail actions on iOS, including the
/// Copy code button for sign-in emails.
enum NotificationCategories {
  static let mailCategory = "BULWARK_MAIL"
  static let mailCodeCategory = "BULWARK_MAIL_CODE"
  static let copyCodeAction = "COPY_CODE"
  static let archiveAction = "ARCHIVE"
  static let markReadAction = "MARK_READ"
  static let deleteAction = "DELETE"
  static let replyAction = "REPLY"

  static func register() {
    let settings = SharedKeychain.readJSON("bulwark_push_settings") ?? [:]
    let strings = settings["strings"] as? [String: String] ?? [:]

    let copyCode = UNNotificationAction(
      identifier: copyCodeAction,
      title: strings["copyCode"] ?? "Copy code",
      options: [.authenticationRequired]
    )
    let archive = UNNotificationAction(
      identifier: archiveAction,
      title: strings["archive"] ?? "Archive",
      options: []
    )
    let markRead = UNNotificationAction(
      identifier: markReadAction,
      title: strings["markRead"] ?? "Mark as read",
      options: []
    )
    let delete = UNNotificationAction(
      identifier: deleteAction,
      title: strings["delete"] ?? "Delete",
      options: [.destructive, .authenticationRequired]
    )
    let reply = UNNotificationAction(
      identifier: replyAction,
      title: strings["reply"] ?? "Reply",
      options: [.foreground]
    )

    let mail = UNNotificationCategory(
      identifier: mailCategory,
      actions: [archive, markRead, delete, reply],
      intentIdentifiers: [],
      options: []
    )
    let mailCode = UNNotificationCategory(
      identifier: mailCodeCategory,
      actions: [copyCode, archive, delete],
      intentIdentifiers: [],
      options: []
    )
    UNUserNotificationCenter.current().setNotificationCategories([mail, mailCode])
  }
}
