import Foundation
import os
import UserNotifications

/// Turns the relay's content-blind push ("New message" plus ids) into a real
/// notification: sender, subject and preview, fetched over JMAP on this
/// device with the account's own credentials. Nothing about the message ever
/// passes through the relay or Apple.
///
/// What the app shares through the keychain group (src/lib/ios-push-shared.ts):
///   bulwark_push_account__<JMAP account id>  {credentialsKey, apiUrl, label,
///                                            subscriptionId, deviceClientId,
///                                            subscriptionExpires, withoutContent}
///   bulwark_push_settings                    {badge, activeAccountId, strings{...}}
///   <credentialsKey>                         the account's stored credentials
/// If anything is missing or the server can't be reached, the relay's
/// placeholder text is shown, so the user still learns there is new mail.
final class NotificationService: UNNotificationServiceExtension {
  private var contentHandler: ((UNNotificationContent) -> Void)?
  private var placeholder: UNNotificationContent?
  /// As the relay sent it, for an account that signed out meanwhile.
  private var relayed: UNMutableNotificationContent?
  private var work: Task<Void, Never>?

  override func didReceive(
    _ request: UNNotificationRequest,
    withContentHandler contentHandler: @escaping (UNNotificationContent) -> Void
  ) {
    self.contentHandler = contentHandler
    guard let content = request.content.mutableCopy() as? UNMutableNotificationContent else {
      contentHandler(request.content)
      return
    }
    // The webmail's default new-mail sound. The app bundles the file
    // (expo-notifications in app.config.js); iOS looks it up in the app's
    // bundle, so the placeholder plays it too.
    content.sound = UNNotificationSound(named: UNNotificationSoundName("involved_notification.wav"))
    placeholder = content
    relayed = content.mutableCopy() as? UNMutableNotificationContent
    let push = request.content.userInfo["body"] as? [String: Any]
    work = Task { [weak self] in
      let enriched = await NotificationService.enrich(content, push: push, identifier: request.identifier) { ready in
        self?.placeholder = ready
      }
      // A timeout from here on shows what was fetched.
      self?.placeholder = enriched
      // Keep the account's subscription alive (PushRenewal.swift). Does
      // nothing until it is less than six days from expiring, so this costs
      // a request or two about once a day. After the fetch, not beside it:
      // both may refresh the same OAuth token.
      if let accountId = push?["accountId"] as? String, !accountId.isEmpty {
        await PushRenewal.renewIfDue(jmapAccountId: accountId)
      }
      self?.finish(enriched)
    }
  }

  override func serviceExtensionTimeWillExpire() {
    work?.cancel()
    finish(placeholder)
  }

  /// Every way to deliver ends here, and here it is checked whether the
  /// account is still signed in: the lookup and the renewal take time.
  private func finish(_ content: UNNotificationContent?) {
    guard let handler = contentHandler, let content else { return }
    contentHandler = nil
    if let relayed, NotificationService.isSignedOut(content) {
      pushLog.info("the account was signed out meanwhile")
      relayed.sound = content.sound
      if #available(iOS 15.0, *) {
        relayed.interruptionLevel = content.interruptionLevel
      }
      handler(relayed)
      return
    }
    handler(content)
  }

  /// Whether the login enrich named in the notification has no shared entry
  /// any more. The app removes that when the account is signed out.
  static func isSignedOut(_ content: UNNotificationContent) -> Bool {
    guard let body = content.userInfo["body"] as? [String: Any],
          let login = body["login"] as? String,
          let accountId = body["accountId"] as? String else { return false }
    let account = SharedKeychain.readJSON("bulwark_push_account__\(sanitize(accountId))")
    return account?["credentialsKey"] as? String != login
  }

  static func sanitize(_ id: String) -> String {
    SharedKeychain.keyPart(id)
  }

  static func enrich(_ content: UNMutableNotificationContent, push: [String: Any]?, identifier: String, ready: (UNNotificationContent) -> Void) async -> UNMutableNotificationContent {
    // First of all: quiet hours hold for every notification, also for one
    // that shows no message.
    let settings = SharedKeychain.readJSON("bulwark_push_settings") ?? [:]
    if isQuietNow(settings) {
      content.sound = nil
      if #available(iOS 15.0, *) {
        content.interruptionLevel = .passive
      }
    }
    guard let push, let accountId = push["accountId"] as? String, !accountId.isEmpty else {
      pushLog.error("push without an account id")
      return content
    }
    pushLog.info("push for account \(accountId, privacy: .public), group \(SharedKeychain.group ?? "none", privacy: .public)")
    guard let account = SharedKeychain.readJSON("bulwark_push_account__\(sanitize(accountId))"),
          let credentialsKey = account["credentialsKey"] as? String,
          let apiString = account["apiUrl"] as? String,
          let apiUrl = URL(string: apiString) else {
      pushLog.error("no shared account entry for \(accountId, privacy: .public)")
      return content
    }
    // Found by the account id alone, which a group account of another login
    // can share: the relay's label (the username) has to be this entry's.
    if let label = push["accountLabel"] as? String, !label.isEmpty,
       let owner = account["label"] as? String, owner.lowercased() != label.lowercased() {
      pushLog.error("push label does not fit the shared account for \(accountId, privacy: .public)")
      return content
    }
    // Names the login the notification is of, which the JMAP account id
    // doesn't when two servers use the same one: the app takes the
    // notifications of a login that is signed out away by it
    // (src/lib/mail-notifications.ts). It also reads userInfo.body when the
    // notification is tapped.
    var body = push
    body["login"] = credentialsKey
    content.userInfo["body"] = body
    // The login's organisation wants notifications that say only that there
    // is new mail (organisation.devices.pushWithoutContent; the app sets the
    // flag from its policy). The relay's placeholder stays, nothing is
    // fetched and no message id is added. This account's notifications
    // still showing from before the rule came on are taken away, so one
    // stays per account.
    if account["withoutContent"] as? Bool == true {
      pushLog.info("notification without content for \(accountId, privacy: .public)")
      content.threadIdentifier = accountId
      await removeDelivered(threadIdentifier: accountId)
      return content
    }
    let emailIds = push["emailIds"] as? [String] ?? []
    let strings = settings["strings"] as? [String: String] ?? [:]
    let appLocked = UserDefaults.standard.bool(forKey: "bulwark_app_lock_enabled") || (settings["appLockEnabled"] as? Bool == true)
    if appLocked {
      pushLog.info("app lock active; keeping placeholder for \(accountId, privacy: .public)")
      content.threadIdentifier = accountId
      return content
    }
    let showCodes = settings["showVerificationCodes"] as? Bool ?? true

    content.threadIdentifier = accountId

    do {
      let authorization = try await Jmap.authorization(credentialsKey: credentialsKey)
      let lookUp = emailIds.isEmpty && NewMail.mayCarryMail(push)
      let result = lookUp
        ? try await Jmap.fetchNewestUnread(apiUrl: apiUrl, accountId: accountId, authorization: authorization, limit: NewMail.queryLimit)
        : try await Jmap.fetch(apiUrl: apiUrl, accountId: accountId, emailIds: emailIds, authorization: authorization)
      let claim = NewMail.claimed(result.emails, key: "\(credentialsKey)/\(accountId)", lookUp: lookUp, now: Date())
      let shown = claim.shown
      pushLog.info("fetched \(result.emails.count, privacy: .public) of \(emailIds.count, privacy: .public) messages, \(shown.count, privacy: .public) new, lookup \(lookUp, privacy: .public)")

      // The server's second push for a message an earlier one has just shown
      // (#261). iOS shows every push, so this one takes that notification's
      // place without ringing or a banner.
      if let repeated = claim.repeated {
        content.sound = nil
        if #available(iOS 15.0, *) {
          content.interruptionLevel = .passive
        }
        await removeDelivered(emailId: repeated.id, accountId: accountId, except: identifier)
      }

      // Badge: like the app, the active account's inbox unread count. A push
      // for another account leaves the badge as it is.
      if settings["badge"] as? Bool == true,
         settings["activeAccountId"] as? String == accountId,
         let unread = result.inboxUnread {
        content.badge = NSNumber(value: unread)
      }

      if let first = shown.first ?? claim.repeated {
        content.title = first.sender
        content.subtitle = first.subject.isEmpty ? (strings["noSubject"] ?? "(no subject)") : first.subject
        let more = shown.count > 1
          ? (strings["more"] ?? "and {count} more").replacingOccurrences(of: "{count}", with: String(shown.count - 1))
          : ""
        content.body = lines(first.preview, more)
        body["emailId"] = first.id
        body["threadId"] = first.threadId
        if !first.subject.isEmpty { body["subject"] = first.subject }
        if !first.senderName.isEmpty { body["senderName"] = first.senderName }
        if !first.senderEmail.isEmpty { body["senderEmail"] = first.senderEmail }
        if !first.preview.isEmpty { body["preview"] = first.preview }
        if let receivedAtISO = first.receivedAtISO { body["receivedAt"] = receivedAtISO }
        content.categoryIdentifier = "BULWARK_MAIL"
        let fresh = showCodes && VerificationCode.isFresh(receivedAt: first.receivedAt)
        let shownCode = fresh ? VerificationCode.forNotification(subject: first.subject, preview: first.preview, receivedAt: first.receivedAt) : nil
        if let shownCode {
          body["verificationCode"] = shownCode
          content.categoryIdentifier = "BULWARK_MAIL_CODE"
        }
        var opened = content.userInfo
        opened["body"] = body
        content.userInfo = opened
        if let complete = content.copy() as? UNNotificationContent { ready(complete) }

        if let message = try? await Jmap.fetchMessage(apiUrl: apiUrl, accountId: accountId, emailId: first.id, authorization: authorization) {
          PushedBody.save(owner: credentialsKey, accountId: accountId, email: message)
          if isSignedOut(content) { PushedBody.remove(accountId: accountId, emailId: first.id) }
          let bodyText = fresh && shownCode == nil ? VerificationCode.extractBodyText(from: message) : ""
          if !bodyText.isEmpty,
             let code = VerificationCode.forNotificationWithBody(subject: first.subject, preview: first.preview, bodyText: bodyText, receivedAt: first.receivedAt) {
            body["verificationCode"] = code
            content.categoryIdentifier = "BULWARK_MAIL_CODE"
            if !first.subject.contains(code) && !first.preview.contains(code) {
              content.body = lines(first.preview, "Code: \(code)", more)
            }
          }
        }
      }
    } catch {
      // Keep the placeholder.
      pushLog.error("fetch failed: \(String(describing: error), privacy: .public)")
    }
    var userInfo = content.userInfo
    userInfo["body"] = body
    content.userInfo = userInfo
    return content
  }

  private static func lines(_ parts: String...) -> String {
    parts.filter { !$0.isEmpty }.joined(separator: "\n")
  }

  /// Silences notifications while Do Not Disturb or local quiet hours are active.
  static func isQuietNow(_ settings: [String: Any], now: Date = Date()) -> Bool {
    if settings["doNotDisturb"] as? Bool == true { return true }
    guard settings["quietHoursEnabled"] as? Bool == true,
          let start = parseMinutes(settings["quietHoursStart"] as? String ?? "22:00"),
          let end = parseMinutes(settings["quietHoursEnd"] as? String ?? "07:00"),
          start != end else { return false }
    let comps = Calendar.current.dateComponents([.hour, .minute], from: now)
    let current = (comps.hour ?? 0) * 60 + (comps.minute ?? 0)
    return start < end ? (current >= start && current < end) : (current >= start || current < end)
  }

  private static func parseMinutes(_ hhmm: String) -> Int? {
    let parts = hhmm.trimmingCharacters(in: .whitespaces).split(separator: ":")
    guard parts.count == 2,
          let h = Int(parts[0]), let m = Int(parts[1]),
          (0...23).contains(h), (0...59).contains(m) else { return nil }
    return h * 60 + m
  }

  /// Removes the delivered notifications that show one message. Not the one
  /// with this push's own identifier (the relay's apns-collapse-id): iOS
  /// replaces that itself, and removing it could take the new one along.
  static func removeDelivered(emailId: String, accountId: String, except identifier: String) async {
    let center = UNUserNotificationCenter.current()
    let ids = await center.deliveredNotifications()
      .filter {
        let body = $0.request.content.userInfo["body"] as? [String: Any]
        return $0.request.identifier != identifier && body?["emailId"] as? String == emailId && body?["accountId"] as? String == accountId
      }
      .map { $0.request.identifier }
    if !ids.isEmpty {
      center.removeDeliveredNotifications(withIdentifiers: ids)
    }
  }

  /// Removes the delivered notifications of one thread (an account's mail).
  static func removeDelivered(threadIdentifier: String) async {
    let center = UNUserNotificationCenter.current()
    let delivered = await center.deliveredNotifications()
    let ids = delivered
      .filter { $0.request.content.threadIdentifier == threadIdentifier }
      .map { $0.request.identifier }
    if !ids.isEmpty {
      center.removeDeliveredNotifications(withIdentifiers: ids)
    }
  }
}
