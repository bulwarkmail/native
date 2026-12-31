import Foundation
import React
import dnssd

@objc(BulwarkDns)
class BulwarkDns: NSObject {
  @objc static func requiresMainQueueSetup() -> Bool { false }

  @objc func querySrv(_ name: String, timeoutMs: Double, resolver resolve: @escaping RCTPromiseResolveBlock,
                      rejecter reject: RCTPromiseRejectBlock) {
    RecordQuery(type: UInt16(kDNSServiceType_SRV), resolve: resolve).start(name, timeoutMs)
  }

  @objc func queryMx(_ name: String, timeoutMs: Double, resolver resolve: @escaping RCTPromiseResolveBlock,
                     rejecter reject: RCTPromiseRejectBlock) {
    RecordQuery(type: UInt16(kDNSServiceType_MX), resolve: resolve).start(name, timeoutMs)
  }
}

private final class RecordQuery {
  private let queue = DispatchQueue(label: "BulwarkDns")
  private let type: UInt16
  private var resolve: RCTPromiseResolveBlock?
  private var service: DNSServiceRef?
  private var records: [[String: Any]] = []

  init(type: UInt16, resolve: @escaping RCTPromiseResolveBlock) {
    self.type = type
    self.resolve = resolve
  }

  func start(_ name: String, _ ms: Double) {
    guard ms.isFinite, ms > 0 else { resolve?([]); return }
    let deadline = DispatchTime.now() + ms / 1000
    queue.async { [self] in
      // The deadline retains self until after the last possible callback.
      // Setup, callbacks and deallocation all run on this serial queue.
      queue.asyncAfter(deadline: deadline) { self.finish([]) }
      guard DispatchTime.now() < deadline else { finish([]); return }
      var ref: DNSServiceRef?
      let flags = DNSServiceFlags(kDNSServiceFlagsTimeout) | DNSServiceFlags(kDNSServiceFlagsReturnIntermediates)
      let fqdn = name.hasSuffix(".") ? name : name + "."
      let status = DNSServiceQueryRecord(&ref, flags, 0, fqdn, type, UInt16(kDNSServiceClass_IN),
        { _, flags, _, error, _, kind, cls, length, data, _, context in
          guard let context = context else { return }
          let query = Unmanaged<RecordQuery>.fromOpaque(context).takeUnretainedValue()
          guard error == kDNSServiceErr_NoError else { query.finish([]); return }
          // An intermediate CNAME: the record itself is still to come.
          guard kind == query.type else { return }
          if cls == UInt16(kDNSServiceClass_IN),
             flags & DNSServiceFlags(kDNSServiceFlagsAdd) != 0, let data = data,
             let record = query.decode(UnsafeRawBufferPointer(start: data, count: Int(length))) {
            query.records.append(record)
          }
          if flags & DNSServiceFlags(kDNSServiceFlagsMoreComing) == 0 {
            query.finish(query.records)
          }
        }, Unmanaged.passUnretained(self).toOpaque())
      guard status == kDNSServiceErr_NoError, let live = ref else { finish([]); return }
      service = live
      if DNSServiceSetDispatchQueue(live, queue) != kDNSServiceErr_NoError { finish([]) }
    }
  }

  private func finish(_ result: [[String: Any]]) {
    guard let completion = resolve else { return }
    resolve = nil
    if let live = service {
      DNSServiceRefDeallocate(live)
      service = nil
    }
    completion(result)
  }

  // DNS-SD supplies standalone RDATA. There is no packet for pointers to refer to.
  private func decode(_ bytes: UnsafeRawBufferPointer) -> [String: Any]? {
    let srv = type == UInt16(kDNSServiceType_SRV)
    var offset = srv ? 6 : 2
    guard bytes.count > offset, bytes.count - offset <= 255 else { return nil }
    func word(_ i: Int) -> Int { Int(bytes[i]) * 256 + Int(bytes[i + 1]) }
    var labels: [String] = []
    while offset < bytes.count {
      let size = Int(bytes[offset])
      offset += 1
      if size == 0 {
        guard offset == bytes.count else { return nil }
        let host = labels.isEmpty ? "." : labels.joined(separator: ".")
        if srv {
          return ["priority": word(0), "weight": word(2), "port": word(4), "target": host]
        }
        return ["preference": word(0), "exchange": host]
      }
      guard size <= 63, offset + size <= bytes.count,
            let label = String(bytes: bytes[offset..<(offset + size)], encoding: .ascii),
            !label.contains(".") else { return nil }
      labels.append(label)
      offset += size
    }
    return nil
  }
}
