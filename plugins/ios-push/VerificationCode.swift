import Foundation

/// Swift port of VerificationCode.kt / src/lib/verification-code.ts for the iOS
/// Notification Service Extension. Keeps the same keywords, exclusions, scoring,
/// 24-hour freshness check, and HTML stripping bounds.
enum VerificationCode {
  private static let maxAfter = 120
  private static let maxBefore = 60
  private static let maxSubject = 1_000
  private static let maxBodyText = 50_000
  private static let maxBodyHTML = 200_000
  private static let gluedContext = 40
  static let maxAgeSeconds: TimeInterval = 24 * 60 * 60

  private static let notACodePrefixes: Set<String> = [
    "en", "de", "uni", "x", "vs", "op", "byte", "bar", "post", "zip", "qr", "geo", "short", "pseudo",
    "hash", "leet", "trans", "re", "source", "quell", "programm", "program", "status", "error",
    "fehler", "dress", "color", "colour", "farb", "html", "css", "embed", "tracking", "sendungs",
    "referral", "empfehlungs", "sort", "swift", "tax", "ean", "produkt", "product", "artikel",
    "promo", "coupon", "discount", "voucher", "gift", "gutschein", "rabatt", "aktions", "geschenk",
    "bonus", "vorteils", "area", "country", "länder", "laender", "landes", "claude", "studio",
  ]

  private static let codeWordEndings = [
    "code", "codes", "codice", "codici", "código", "códigos", "codigo", "codigos", "cod", "kod",
    "kodu", "kodem", "kodunuz", "kód", "kódot", "kódu", "kode", "koden", "koodi", "koodia", "kood",
    "kods", "kodas", "код", "кода", "коду", "кодом", "κωδικός", "κωδικό", "קוד", "رمز", "کد",
  ]

  private static let codeWordsExact: Set<String> = ["passcode", "einmalkennwort", "einmalpasswort"]

  private static let uppercaseCodeWords = regex("^(?:PIN|OTP|(?:m|sms|push|chip|photo|i|e)?TAN)$")
  private static let cjkCodeWords = regex("コード|認証番号|確認番号|验证码|驗證碼|校验码|动态码|인증\\s?번호|인증\\s?코드|코드")
  private static let oneTimePassword = regex("\\b(?:one[- ]time|single[- ]use|temporary) pass(?:word|code)\\b", .caseInsensitive)
  private static let wordRegex = regex("[\\p{L}\\p{M}]+(?:-[\\p{L}\\p{M}]+)*")
  private static let labelsShortNumber = regex("^\\s*[:=]?\\s*\\d{1,3}(?![\\p{L}\\p{N}]|[.,]\\d|[ -]\\d)")
  private static let ofNext = regex("^\\s+of\\s", .caseInsensitive)

  private static let candidateRegex = regex([
    "(?<![\\p{L}\\p{N}])[A-Za-z0-9]{2,8}(?:-[A-Za-z0-9]{2,8}){1,3}(?![\\p{L}\\p{N}])",
    "(?<!\\d)\\d{3,4}[ -]\\d{3,4}(?!\\d)",
    "(?<![\\p{L}\\p{N}])\\d(?: \\d){3,9}(?![\\p{L}\\p{N}])",
    "(?<![\\p{L}\\p{N}])[A-Za-z0-9]{4,10}(?![\\p{L}\\p{N}])",
  ].joined(separator: "|"))
  private static let gluedDigitsRegex = regex("(?<=\\p{L})\\d{4,10}(?!\\d)|(?<!\\d)\\d{4,10}(?=\\p{L})")
  private static let gluedTokenRegex = regex("^\\p{L}*\\d+\\p{L}*$")
  private static let yearRegex = regex("^(?:19|20)\\d\\d$")
  private static let numberWithUnit = regex("^\\d+[a-z]{1,3}$", .caseInsensitive)
  private static let promoCode = regex("^[A-Z]{4,}\\d{1,4}$")
  private static let promoWords = regex("%|(?<!\\p{L})(?:off|rabatt|spar\\p{L}*|save|discount|coupon|gutschein\\p{L}*|voucher|sale|angebot\\p{L}*)(?!\\p{L})", .caseInsensitive)
  // Text before a code ends with \z: ICU's $ also matches before a final line
  // break, which JavaScript's doesn't, and the code may start the next line.
  private static let labelledAsOther = regex("(?:(?:\\p{L}*(?:nummer|number)|(?<!\\p{L})(?:nr|no|id|line|zeile|version|tel|telefon|phone|fax|mobil|plz))\\.?:?|(?<!\\p{L})(?:order|bestellung|account|konto|invoice|rechnung|ticket|case|page|seite|room|zimmer|commit|issue|pr|build|run|job|step|port)|ending in|endet auf|endend auf|ends with)[ #]*\\z", .caseInsensitive)
  private static let lowercaseHex = regex("^[0-9a-f-]+$")
  private static let linkedBy = regex("(?::|=|(?<!\\p{L})(?:is|lautet|ist|est|es|è|é|är|er|jest|je))\\s*\\z", .caseInsensitive)
  private static let groupedDigits = regex("^\\d{3,4}-\\d{3,4}$")
  private static let beforeInNumber = regex("\\d[.,:/-]\\z")
  private static let afterInNumber = regex("^[.,:/-]\\d")
  private static let beforeIssueOrPhone = regex("[#+]\\z")
  private static let beforeDigitGroup = regex("(?:\\d|\\))[ /-]?\\z")
  private static let afterDigitGroup = regex("^[ /-]?\\d")
  private static let beforeAmount = regex("[€$£]\\s?\\z")
  private static let afterAmount = regex("^\\s?(?:[€$£%]|eur\\b|usd\\b|chf\\b)", .caseInsensitive)
  private static let isoTimestamp = regex("^\\d{4}-\\d\\d-\\d\\dT\\d", .caseInsensitive)
  private static let ownLineBefore = regex("(?:^|\\n)[\\t ]*\\z")
  private static let ownLineAfter = regex("^[\\t ]*(?:\\n|$)")

  private static let invisible = regex("[\\x{00ad}\\x{200b}-\\x{200f}\\x{2060}\\x{feff}\\x{034f}]")
  private static let links = regex("https?://\\S+|www\\.\\S+", .caseInsensitive)
  private static let addresses = regex("(?<!\\S)\\S*@\\S+")
  private static let horizontalSpaces = regex("[^\\S\\n]+")
  private static let lineBreaks = regex(" ?\\n\\s*")
  private static let cutOff = regex("(?<![\\p{L}\\p{N}-])[\\p{L}\\p{N}-]*(?:\\.\\.\\.|…)\\s*\\z")

  private static let htmlLooksLikeMarkup = regex("^\\s*<(?:!doctype|html|style|table|div|head|body)\\b", .caseInsensitive)
  private static let htmlComment = regex("<!--[\\s\\S]*?(?:-->|$)")
  private static let htmlStripElements = regex("<(style|script|title|head)\\b[^<>]*>[\\s\\S]*?(?:</\\1\\s*>|$)", .caseInsensitive)
  private static let htmlBr = regex("<br\\b[^<>]*>", .caseInsensitive)
  private static let htmlBlock = regex("</?(?:p|div|tr|li|ul|ol|h[1-6]|table|tbody|thead|blockquote|pre|section|article|header|footer|center|hr)\\b[^<>]*>", .caseInsensitive)
  private static let htmlCell = regex("</?t[dh]\\b[^<>]*>", .caseInsensitive)
  private static let htmlTag = regex("<[^<>]*>")
  private static let htmlEntity = regex("&(#x[0-9a-f]+|#\\d+|[a-z][a-z0-9]*);", .caseInsensitive)

  private static let namedEntities: [String: String] = [
    "nbsp": " ", "ensp": " ", "emsp": " ", "thinsp": " ",
    "shy": "", "zwnj": "", "zwj": "", "lrm": "", "rlm": "",
    "mdash": "", "ndash": "", "hellip": "",
    "amp": "&", "lt": "<", "gt": ">", "quot": "\"", "apos": "'",
    "aacute": "á", "acirc": "â", "aelig": "æ", "agrave": "à", "aring": "å", "atilde": "ã", "auml": "ä",
    "ccedil": "ç", "eacute": "é", "ecirc": "ê", "egrave": "è", "euml": "ë",
    "iacute": "í", "icirc": "î", "igrave": "ì", "iuml": "ï", "ntilde": "ñ",
    "oacute": "ó", "ocirc": "ô", "oelig": "œ", "ograve": "ò", "oslash": "ø", "otilde": "õ", "ouml": "ö",
    "scaron": "š", "szlig": "ß", "uacute": "ú", "ucirc": "û", "ugrave": "ù", "uuml": "ü", "yacute": "ý", "yuml": "ÿ",
  ]

  private struct Span { let start: Int; let end: Int }
  private struct Candidate { let code: String; let score: Double }

  private static func regex(_ pattern: String, _ options: NSRegularExpression.Options = []) -> NSRegularExpression {
    try! NSRegularExpression(pattern: pattern, options: options)
  }

  private static func matches(_ re: NSRegularExpression, _ s: String) -> Bool {
    let range = NSRange(s.startIndex..<s.endIndex, in: s)
    return re.firstMatch(in: s, options: [], range: range) != nil
  }

  private static func fullMatch(_ re: NSRegularExpression, _ s: String) -> Bool {
    let range = NSRange(s.startIndex..<s.endIndex, in: s)
    guard let m = re.firstMatch(in: s, options: [], range: range) else { return false }
    return m.range.location == 0 && m.range.length == range.length
  }

  private static func replace(_ re: NSRegularExpression, in s: String, with template: String) -> String {
    let range = NSRange(s.startIndex..<s.endIndex, in: s)
    return re.stringByReplacingMatches(in: s, options: [], range: range, withTemplate: template)
  }

  private static func substring(_ ns: NSString, start: Int, end: Int) -> String {
    let s = max(0, min(ns.length, start))
    let e = max(s, min(ns.length, end))
    return ns.substring(with: NSRange(location: s, length: e - s))
  }

  private static func isCodeWordPart(_ part: String, previous: String?) -> Bool {
    if fullMatch(uppercaseCodeWords, part) { return true }
    let lower = part.lowercased()
    if codeWordsExact.contains(lower) { return true }
    for ending in codeWordEndings where lower.hasSuffix(ending) {
      let prefix = String(lower.dropLast(ending.count))
      let qualifier = prefix.isEmpty ? previous?.lowercased() : prefix
      return qualifier == nil || qualifier!.isEmpty || !notACodePrefixes.contains(qualifier!)
    }
    return false
  }

  private static func findCodeWords(_ text: String) -> [Span] {
    var spans: [Span] = []
    let ns = text as NSString
    let fullRange = NSRange(location: 0, length: ns.length)
    var previousWord: String?
    for m in wordRegex.matches(in: text, options: [], range: fullRange) {
      let word = ns.substring(with: m.range)
      let parts = word.split(separator: "-", omittingEmptySubsequences: false).map(String.init)
      let hit = parts.enumerated().contains { idx, part in
        isCodeWordPart(part, previous: idx > 0 ? parts[idx - 1] : previousWord)
      }
      let end = m.range.location + m.range.length
      let next = substring(ns, start: end, end: end + 12)
      if hit && !matches(ofNext, next) && !matches(labelsShortNumber, next) {
        spans.append(Span(start: m.range.location, end: end))
      }
      previousWord = parts.last
    }
    for re in [cjkCodeWords, oneTimePassword] {
      for m in re.matches(in: text, options: [], range: fullRange) {
        spans.append(Span(start: m.range.location, end: m.range.location + m.range.length))
      }
    }
    return spans
  }

  private static func isScalarAlnum(_ unit: unichar) -> Bool {
    guard let sc = UnicodeScalar(unit) else { return false }
    return CharacterSet.alphanumerics.contains(sc)
  }

  private static func isScalarLetter(_ unit: unichar) -> Bool {
    guard let sc = UnicodeScalar(unit) else { return false }
    return CharacterSet.letters.contains(sc)
  }

  private static func gluedToWords(_ ns: NSString, from: Int, to: Int) -> Bool {
    var start = from
    var end = to
    let floorIdx = max(0, start - gluedContext)
    let ceilIdx = min(ns.length, end + gluedContext)
    while start > floorIdx && isScalarAlnum(ns.character(at: start - 1)) { start -= 1 }
    while end < ceilIdx && isScalarAlnum(ns.character(at: end)) { end += 1 }
    if (start > 0 && isScalarAlnum(ns.character(at: start - 1))) || (end < ns.length && isScalarAlnum(ns.character(at: end))) {
      return false
    }
    return fullMatch(gluedTokenRegex, substring(ns, start: start, end: end))
  }

  private static func contextWindow(_ ns: NSString, from: Int, to: Int) -> String {
    var start = max(0, from)
    var end = min(ns.length, to)
    while start > 0 && start < end && isScalarLetter(ns.character(at: start - 1)) && isScalarLetter(ns.character(at: start)) { start += 1 }
    while end < ns.length && end > start && isScalarLetter(ns.character(at: end)) && isScalarLetter(ns.character(at: end - 1)) { end -= 1 }
    return start < end ? substring(ns, start: start, end: end) : ""
  }

  private static func scoreCandidate(_ ns: NSString, raw: String, start: Int, end: Int, keywords: [Span]) -> Candidate? {
    let letters = raw.filter { ("A"..."Z").contains($0) || ("a"..."z").contains($0) }
    let digits = raw.filter { ("0"..."9").contains($0) }
    let before = contextWindow(ns, from: start - 40, to: start)
    let after = substring(ns, start: end, end: end + 8)

    if digits.isEmpty { return nil }
    if !letters.isEmpty && letters != letters.uppercased() && letters != letters.lowercased() { return nil }

    var code = raw
    if letters.isEmpty {
      code = String(digits)
      if raw.contains("-") && !matches(groupedDigits, raw) { return nil }
      if digits.count < 4 || digits.count > 10 { return nil }
      if matches(beforeInNumber, before) || matches(afterInNumber, after) { return nil }
      if matches(beforeIssueOrPhone, before) || matches(beforeDigitGroup, before) || matches(afterDigitGroup, after) { return nil }
      if matches(beforeAmount, before) || matches(afterAmount, after) { return nil }
    } else if matches(numberWithUnit, raw) || matches(promoCode, raw) || matches(isoTimestamp, raw) {
      return nil
    }
    if matches(labelledAsOther, before) { return nil }
    if matches(promoWords, contextWindow(ns, from: start - 60, to: end + 40)) { return nil }

    var best = Double.infinity
    var bestAfter = Double.infinity
    for kw in keywords {
      if kw.start < end && kw.end > start { return nil }
      if kw.end <= start && start - kw.end <= maxAfter {
        let d = Double(start - kw.end)
        bestAfter = min(bestAfter, d)
        best = min(best, d)
      }
      if kw.start >= end && kw.start - end <= maxBefore {
        best = min(best, Double(kw.start - end) * 1.5)
      }
    }
    if best == .infinity { return nil }

    if !letters.isEmpty && letters == letters.lowercased() {
      if bestAfter > 40 { return nil }
      if matches(lowercaseHex, raw) && bestAfter > 2 { return nil }
    }

    let linked = matches(linkedBy, before)
    let ownLine = matches(ownLineBefore, before) && matches(ownLineAfter, after)
    if letters.isEmpty && matches(yearRegex, String(digits)) && !linked && !ownLine { return nil }

    var score = best
    if linked { score -= 15 }
    if ownLine { score -= 15 }
    return Candidate(code: code, score: score)
  }

  private static func normalize(_ text: String) -> String {
    var out = replace(invisible, in: text, with: "")
    out = replace(links, in: out, with: " ")
    out = replace(addresses, in: out, with: " ")
    out = replace(horizontalSpaces, in: out, with: " ")
    out = replace(lineBreaks, in: out, with: "\n")
    out = replace(cutOff, in: out, with: "")
    return out.trimmingCharacters(in: .whitespacesAndNewlines)
  }

  private static func bestCandidate(_ rawText: String) -> Candidate? {
    let text = normalize(rawText)
    if text.isEmpty { return nil }
    let keywords = findCodeWords(text)
    if keywords.isEmpty { return nil }
    let ns = text as NSString
    let fullRange = NSRange(location: 0, length: ns.length)
    var best: Candidate?
    for re in [candidateRegex, gluedDigitsRegex] {
      let isGlued = re === gluedDigitsRegex
      for m in re.matches(in: text, options: [], range: fullRange) {
        let start = m.range.location
        let end = start + m.range.length
        if isGlued && !gluedToWords(ns, from: start, to: end) { continue }
        guard let c = scoreCandidate(ns, raw: ns.substring(with: m.range), start: start, end: end, keywords: keywords) else { continue }
        if best == nil || c.score < best!.score { best = c }
      }
    }
    return best
  }

  static func decodeEntities(_ text: String) -> String {
    let ns = text as NSString
    let matches = htmlEntity.matches(in: text, options: [], range: NSRange(location: 0, length: ns.length))
    if matches.isEmpty { return text }
    var out = ""
    var cursor = 0
    for m in matches {
      out += ns.substring(with: NSRange(location: cursor, length: m.range.location - cursor))
      let ref = ns.substring(with: m.range(at: 1))
      if ref.hasPrefix("#") {
        let parsed: UInt32? = ref.dropFirst().hasPrefix("x") || ref.dropFirst().hasPrefix("X")
          ? UInt32(ref.dropFirst(2), radix: 16)
          : UInt32(ref.dropFirst(), radix: 10)
        if let cp = parsed, let scalar = UnicodeScalar(cp), cp > 0 && cp <= 0x10ffff {
          out.append(Character(scalar))
        }
      } else {
        out += namedEntities[ref.lowercased()] ?? ns.substring(with: m.range)
      }
      cursor = m.range.location + m.range.length
    }
    out += ns.substring(from: cursor)
    return out
  }

  static func stripHtml(_ html: String) -> String {
    var markup = String(html.prefix(maxBodyHTML))
    markup = replace(htmlComment, in: markup, with: " ")
    markup = replace(htmlStripElements, in: markup, with: " ")
    markup = replace(htmlBr, in: markup, with: "\n")
    markup = replace(htmlBlock, in: markup, with: "\n")
    markup = replace(htmlCell, in: markup, with: " ")
    markup = replace(htmlTag, in: markup, with: "")
    var text = decodeEntities(markup)
    text = replace(horizontalSpaces, in: text, with: " ")
    text = replace(lineBreaks, in: text, with: "\n")
    text = text.trimmingCharacters(in: .whitespacesAndNewlines)
    return String(text.prefix(maxBodyText))
  }

  static func extractBodyText(from email: [String: Any]) -> String {
    guard let bodyValues = email["bodyValues"] as? [String: [String: Any]] else { return "" }
    let textBody = email["textBody"] as? [[String: Any]] ?? []
    let htmlBody = email["htmlBody"] as? [[String: Any]] ?? []

    var htmlValue: String?
    var htmlPartIds = Set<String>()
    for part in htmlBody {
      guard let partId = part["partId"] as? String, !partId.isEmpty,
            let value = bodyValues[partId]?["value"] as? String,
            !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { continue }
      htmlPartIds.insert(partId)
      if htmlValue == nil {
        let type = (part["type"] as? String ?? "").split(separator: ";").first.map {
          $0.trimmingCharacters(in: .whitespaces).lowercased()
        } ?? ""
        if type.isEmpty || type == "text/html" {
          htmlValue = value
        }
      }
    }

    var plainValue: String?
    for part in textBody {
      guard let partId = part["partId"] as? String, !partId.isEmpty, !htmlPartIds.contains(partId),
            let value = bodyValues[partId]?["value"] as? String,
            !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { continue }
      let type = (part["type"] as? String ?? "").split(separator: ";").first.map {
        $0.trimmingCharacters(in: .whitespaces).lowercased()
      } ?? ""
      if type == "text/plain" && !matches(htmlLooksLikeMarkup, value) {
        plainValue = value
        break
      }
      if plainValue == nil && !matches(htmlLooksLikeMarkup, value) {
        plainValue = value
      } else if htmlValue == nil && matches(htmlLooksLikeMarkup, value) {
        htmlValue = value
      }
    }

    if let html = htmlValue {
      let htmlText = stripHtml(html)
      if (plainValue ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || find(subject: nil, text: htmlText) != nil {
        return htmlText
      }
    }
    if let plain = plainValue {
      return String(plain.prefix(maxBodyText))
    }
    return ""
  }

  static func find(subject: String?, text: String?) -> String? {
    bestCandidate(String((subject ?? "").prefix(maxSubject)))?.code
      ?? bestCandidate(String((text ?? "").prefix(maxBodyText)))?.code
  }

  static func isFresh(receivedAt: Date?, now: Date = Date()) -> Bool {
    guard let receivedAt else { return false }
    let age = now.timeIntervalSince(receivedAt)
    return age >= -5 * 60 && age <= maxAgeSeconds
  }

  static func forNotification(subject: String?, preview: String?, receivedAt: Date?, now: Date = Date()) -> String? {
    guard isFresh(receivedAt: receivedAt, now: now) else { return nil }
    return find(subject: subject, text: preview)
  }

  static func forNotificationWithBody(
    subject: String?,
    preview: String?,
    bodyText: String?,
    receivedAt: Date?,
    now: Date = Date()
  ) -> String? {
    guard isFresh(receivedAt: receivedAt, now: now) else { return nil }
    if let hit = find(subject: subject, text: preview) { return hit }
    guard let bodyText, !bodyText.isEmpty else { return nil }
    return find(subject: subject, text: bodyText)
  }
}
