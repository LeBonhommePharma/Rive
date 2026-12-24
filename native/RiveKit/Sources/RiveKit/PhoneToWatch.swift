import Foundation

#if canImport(WatchConnectivity) && (os(iOS) || os(watchOS))
import WatchConnectivity

/// iPhone is the brain. The Watch only displays this payload.
public final class PhoneToWatch: NSObject, WCSessionDelegate, @unchecked Sendable {
  public static let shared = PhoneToWatch()

  private let lock = NSLock()
  /// The last thing said, kept because the session refuses everything until it has finished activating.
  private var latest: [String: Any]?

  private override init() {
    super.init()
    guard WCSession.isSupported() else { return }
    WCSession.default.delegate = self
    WCSession.default.activate()
  }

  public func publish(_ live: LiveDeparture) {
    guard let data = try? JSONEncoder().encode(live) else { return }
    say(["live": data])
  }

  public func clear() { say(["end": true]) }

  private func say(_ payload: [String: Any]) {
    lock.withLock { latest = payload }
    deliver()
  }

  private func deliver() {
    guard WCSession.default.activationState == .activated, let payload = lock.withLock({ latest }) else { return }
    try? WCSession.default.updateApplicationContext(payload)
    if WCSession.default.isReachable {
      WCSession.default.sendMessage(payload, replyHandler: nil, errorHandler: nil)
    }
  }

  public func session(
    _ session: WCSession,
    activationDidCompleteWith activationState: WCSessionActivationState,
    error: Error?
  ) { deliver() }

  #if os(iOS)
  public func sessionDidBecomeInactive(_ session: WCSession) {}
  public func sessionDidDeactivate(_ session: WCSession) {
    session.activate()
  }
  #endif
}
#endif
