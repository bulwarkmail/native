import Foundation

/// The little JMAP the extension needs: who sent the new messages and what
/// they are about, plus the inbox's unread count for the badge.
struct PushedEmail {
  let id: String
  let threadId: String
  let sender: String
  let subject: String
  let preview: String
  let receivedAt: Date?
}

struct JmapFetchResult {
  let emails: [PushedEmail]
  let inboxUnread: Int?
}

enum JmapError: Error {
  case noCredentials
  /// The access token needs a refresh the caller didn't allow.
  case needsRefresh
  case http(Int)
  case badResponse
  /// A /set call listed the record under notUpdated (or not under updated).
  case notUpdated(String)
}

/// Credentials as the app stores them (src/api/jmap-client.ts StoredCredentials).
struct StoredCredentials {
  var json: [String: Any]

  var username: String { json["username"] as? String ?? "" }
  var password: String { json["password"] as? String ?? "" }
  var accessToken: String? { json["accessToken"] as? String }
  var refreshToken: String? { json["refreshToken"] as? String }
  var tokenEndpoint: String? { json["tokenEndpoint"] as? String }
  var clientId: String? { json["clientId"] as? String }
  /// Milliseconds since 1970, like Date.now() in the app.
  var expiresAt: Double? { (json["expiresAt"] as? NSNumber)?.doubleValue }
}

enum Jmap {
  static let session: URLSession = {
    let config = URLSessionConfiguration.ephemeral
    config.timeoutIntervalForRequest = 12
    config.timeoutIntervalForResource = 20
    return URLSession(configuration: config)
  }()

  /// The Authorization header for these credentials, refreshing an OAuth
  /// access token that is about to expire. A refreshed bundle is written back
  /// to the shared keychain item so the app picks it up (and doesn't refresh
  /// again with a refresh token the server has already replaced).
  ///
  /// `allowRefresh: false` throws instead of refreshing: the app's foreground
  /// renewal leaves that to the app's own code, which runs then too and would
  /// race it for the same refresh token.
  static func authorization(credentialsKey: String, allowRefresh: Bool = true) async throws -> String {
    guard let json = SharedKeychain.readJSON(credentialsKey) else { throw JmapError.noCredentials }
    var creds = StoredCredentials(json: json)
    if let token = creds.accessToken {
      let nowMs = Date().timeIntervalSince1970 * 1000
      if !allowRefresh, let expiresAt = creds.expiresAt, expiresAt - nowMs < 60_000 {
        throw JmapError.needsRefresh
      }
      if let expiresAt = creds.expiresAt, expiresAt - nowMs < 60_000,
         let refresh = creds.refreshToken, let endpoint = creds.tokenEndpoint, let clientId = creds.clientId,
         let url = URL(string: endpoint) {
        if let fresh = try? await refreshToken(url: url, refreshToken: refresh, clientId: clientId) {
          creds.json["accessToken"] = fresh.accessToken
          if let newRefresh = fresh.refreshToken { creds.json["refreshToken"] = newRefresh }
          if let expiresIn = fresh.expiresIn { creds.json["expiresAt"] = nowMs + expiresIn * 1000 }
          SharedKeychain.update(credentialsKey, json: creds.json)
          return "Bearer \(fresh.accessToken)"
        }
      }
      return "Bearer \(token)"
    }
    let basic = Data("\(creds.username):\(creds.password)".utf8).base64EncodedString()
    return "Basic \(basic)"
  }

  struct FreshTokens {
    let accessToken: String
    let refreshToken: String?
    let expiresIn: Double?
  }

  private static let formAllowed = CharacterSet(
    charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~"
  )

  private static func formEncode(_ value: String) -> String {
    value.addingPercentEncoding(withAllowedCharacters: formAllowed) ?? value
  }

  static func refreshTokenRequest(url: URL, refreshToken: String, clientId: String) -> URLRequest {
    var request = URLRequest(url: url)
    request.httpMethod = "POST"
    request.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
    request.setValue("application/json", forHTTPHeaderField: "Accept")
    let fields = [
      ("grant_type", "refresh_token"),
      ("refresh_token", refreshToken),
      ("client_id", clientId),
    ]
    let body = fields.map { "\(formEncode($0.0))=\(formEncode($0.1))" }.joined(separator: "&")
    request.httpBody = Data(body.utf8)
    return request
  }

  static func refreshToken(url: URL, refreshToken: String, clientId: String) async throws -> FreshTokens {
    let request = refreshTokenRequest(url: url, refreshToken: refreshToken, clientId: clientId)
    let (data, response) = try await session.data(for: request)
    guard let http = response as? HTTPURLResponse else { throw JmapError.badResponse }
    guard http.statusCode == 200 else { throw JmapError.http(http.statusCode) }
    guard let body = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
          let access = body["access_token"] as? String else { throw JmapError.badResponse }
    return FreshTokens(
      accessToken: access,
      refreshToken: body["refresh_token"] as? String,
      expiresIn: (body["expires_in"] as? NSNumber)?.doubleValue
    )
  }

  /// One JMAP request; the method responses as the server sent them.
  static func call(apiUrl: URL, authorization: String, using: [String], methodCalls: [[Any]]) async throws -> [[Any]] {
    var request = URLRequest(url: apiUrl)
    request.httpMethod = "POST"
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    request.setValue("application/json", forHTTPHeaderField: "Accept")
    request.setValue(authorization, forHTTPHeaderField: "Authorization")
    let body: [String: Any] = ["using": using, "methodCalls": methodCalls]
    request.httpBody = try JSONSerialization.data(withJSONObject: body)
    let (data, response) = try await session.data(for: request)
    guard let http = response as? HTTPURLResponse else { throw JmapError.badResponse }
    guard http.statusCode == 200 else { throw JmapError.http(http.statusCode) }
    guard let root = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
          let responses = root["methodResponses"] as? [[Any]] else { throw JmapError.badResponse }
    return responses
  }

  struct ListedPushSubscription {
    let id: String
    let deviceClientId: String?
    let expires: String?
  }

  static let pushSubscriptionProperties = ["id", "deviceClientId", "expires"]

  /// Subscription `id` as the PushSubscription/get answer `callId` lists it.
  static func listedPushSubscription(_ responses: [[Any]], callId: String, id: String) -> ListedPushSubscription? {
    for response in responses where response.count >= 3 {
      guard response[0] as? String == "PushSubscription/get", response[2] as? String == callId,
            let args = response[1] as? [String: Any],
            let list = args["list"] as? [[String: Any]] else { continue }
      for item in list where item["id"] as? String == id {
        return ListedPushSubscription(
          id: id,
          deviceClientId: item["deviceClientId"] as? String,
          expires: item["expires"] as? String
        )
      }
    }
    return nil
  }

  static func pushSubscription(apiUrl: URL, id: String, authorization: String) async throws -> ListedPushSubscription? {
    let methodCalls: [[Any]] = [
      ["PushSubscription/get", ["ids": [id], "properties": pushSubscriptionProperties], "0"],
    ]
    let responses = try await call(apiUrl: apiUrl, authorization: authorization, using: ["urn:ietf:params:jmap:core"], methodCalls: methodCalls)
    return listedPushSubscription(responses, callId: "0", id: id)
  }

  /// Asks for a later expiry and reads back the one the server settled on:
  /// servers clamp it, and the update's answer doesn't say.
  static func extendPushSubscription(apiUrl: URL, id: String, expires: String, authorization: String) async throws -> ListedPushSubscription? {
    let methodCalls: [[Any]] = [
      ["PushSubscription/set", ["update": [id: ["expires": expires]]], "0"],
      ["PushSubscription/get", ["ids": [id], "properties": pushSubscriptionProperties], "1"],
    ]
    let responses = try await call(apiUrl: apiUrl, authorization: authorization, using: ["urn:ietf:params:jmap:core"], methodCalls: methodCalls)
    if let refused = notUpdated(responses, method: "PushSubscription/set", callId: "0", id: id) {
      throw JmapError.notUpdated(refused)
    }
    return listedPushSubscription(responses, callId: "1", id: id)
  }

  /// Why the /set answer `callId` didn't update `id`, or nil when it did.
  /// A method error or an answer without `id` under updated counts as refused.
  static func notUpdated(_ responses: [[Any]], method: String, callId: String, id: String) -> String? {
    for response in responses where response.count >= 3 && response[2] as? String == callId {
      guard response[0] as? String == method, let args = response[1] as? [String: Any] else {
        let args = response[1] as? [String: Any]
        return (args?["type"] as? String) ?? "error"
      }
      if let refused = (args["notUpdated"] as? [String: Any])?[id] {
        let error = refused as? [String: Any]
        return (error?["description"] as? String) ?? (error?["type"] as? String) ?? "notUpdated"
      }
      if let updated = args["updated"] as? [String: Any], updated.keys.contains(id) { return nil }
      return "not in updated"
    }
    return "no answer"
  }

  static let emailProperties = ["threadId", "from", "subject", "preview", "receivedAt"]
  static let mailUsing = ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"]

  static func fetch(apiUrl: URL, accountId: String, emailIds: [String], authorization: String) async throws -> JmapFetchResult {
    let methodCalls: [[Any]] = [
      ["Email/get", [
        "accountId": accountId,
        "ids": Array(emailIds.prefix(5)),
        "properties": emailProperties,
      ], "0"],
      ["Mailbox/query", ["accountId": accountId, "filter": ["role": "inbox"]], "1"],
      ["Mailbox/get", [
        "accountId": accountId,
        "#ids": ["resultOf": "1", "name": "Mailbox/query", "path": "/ids"],
        "properties": ["unreadEmails"],
      ], "2"],
    ]
    let responses = try await call(apiUrl: apiUrl, authorization: authorization, using: mailUsing, methodCalls: methodCalls)
    var inboxUnread: Int?
    for response in responses where response.count >= 2 && response[0] as? String == "Mailbox/get" {
      let list = (response[1] as? [String: Any])?["list"] as? [[String: Any]]
      inboxUnread = (list?.first?["unreadEmails"] as? NSNumber)?.intValue
    }
    return JmapFetchResult(emails: emails(in: responses, order: emailIds), inboxUnread: inboxUnread)
  }

  static func fetchNewestUnread(apiUrl: URL, accountId: String, authorization: String, limit: Int) async throws -> JmapFetchResult {
    let mailboxes = try await call(apiUrl: apiUrl, authorization: authorization, using: mailUsing, methodCalls: [
      ["Mailbox/get", ["accountId": accountId, "ids": NSNull(), "properties": ["id", "role", "unreadEmails"]], "0"],
    ])
    guard let inbox = inbox(in: mailboxes) else { return JmapFetchResult(emails: [], inboxUnread: nil) }
    let responses = try await call(apiUrl: apiUrl, authorization: authorization, using: mailUsing, methodCalls: [
      ["Email/query", [
        "accountId": accountId,
        "filter": ["inMailbox": inbox.id, "notKeyword": "$seen"],
        "sort": [["property": "receivedAt", "isAscending": false]],
        "limit": limit,
      ], "0"],
      ["Email/get", [
        "accountId": accountId,
        "#ids": ["resultOf": "0", "name": "Email/query", "path": "/ids"],
        "properties": emailProperties,
      ], "1"],
    ])
    return JmapFetchResult(emails: emails(in: responses, order: queryIds(in: responses)), inboxUnread: inbox.unread)
  }

  /// Bounded Email/get body fetch used when subject and preview have no code.
  static func fetchBodyText(apiUrl: URL, accountId: String, emailId: String, authorization: String) async throws -> String {
    let responses = try await call(apiUrl: apiUrl, authorization: authorization, using: mailUsing, methodCalls: [
      ["Email/get", [
        "accountId": accountId,
        "ids": [emailId],
        "properties": ["id", "textBody", "htmlBody", "bodyValues"],
        "fetchTextBodyValues": true,
        "fetchHTMLBodyValues": true,
        "maxBodyValueBytes": 65_536,
      ], "b0"],
    ])
    for response in responses where response.count >= 3 && response[0] as? String == "Email/get" && response[2] as? String == "b0" {
      let list = (response[1] as? [String: Any])?["list"] as? [[String: Any]]
      if let first = list?.first {
        return VerificationCode.extractBodyText(from: first)
      }
    }
    return ""
  }

  static func inbox(in responses: [[Any]]) -> (id: String, unread: Int?)? {
    for response in responses where response.count >= 2 && response[0] as? String == "Mailbox/get" {
      let list = (response[1] as? [String: Any])?["list"] as? [[String: Any]] ?? []
      for mailbox in list where mailbox["role"] as? String == "inbox" {
        guard let id = mailbox["id"] as? String else { continue }
        return (id, (mailbox["unreadEmails"] as? NSNumber)?.intValue)
      }
    }
    return nil
  }

  static func queryIds(in responses: [[Any]]) -> [String] {
    for response in responses where response.count >= 2 && response[0] as? String == "Email/query" {
      return (response[1] as? [String: Any])?["ids"] as? [String] ?? []
    }
    return []
  }

  /// A name or subject without directional formatting characters, as the app
  /// shows it (src/lib/bidi.ts).
  private static func shownText(_ text: String) -> String {
    let controls: Set<UInt32> = [
      0x200E, 0x200F, 0x202A, 0x202B, 0x202C, 0x202D, 0x202E, 0x2066, 0x2067, 0x2068, 0x2069,
    ]
    var shown = String.UnicodeScalarView()
    shown.append(contentsOf: text.unicodeScalars.filter { !controls.contains($0.value) })
    return String(shown).trimmingCharacters(in: .whitespacesAndNewlines)
  }

  static func emails(in responses: [[Any]], order: [String]) -> [PushedEmail] {
    for response in responses where response.count >= 2 && response[0] as? String == "Email/get" {
      let list = (response[1] as? [String: Any])?["list"] as? [[String: Any]] ?? []
      let byId = Dictionary(list.compactMap { item -> (String, [String: Any])? in
        guard let id = item["id"] as? String else { return nil }
        return (id, item)
      }, uniquingKeysWith: { first, _ in first })
      return order.compactMap { id in
        guard let item = byId[id] else { return nil }
        let from = (item["from"] as? [[String: Any]])?.first
        let name = (from?["name"] as? String).map(shownText).flatMap { $0.isEmpty ? nil : $0 }
        return PushedEmail(
          id: id,
          threadId: item["threadId"] as? String ?? "",
          sender: name ?? (from?["email"] as? String) ?? "",
          subject: shownText(item["subject"] as? String ?? ""),
          preview: item["preview"] as? String ?? "",
          receivedAt: PushRenewal.parseDate(item["receivedAt"] as? String)
        )
      }
    }
    return []
  }
}
