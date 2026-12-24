#if canImport(ActivityKit)
import ActivityKit
import Foundation
import RiveKit

/// Starts an iPhone Live Activity. watchOS mirrors it; PhoneToWatch also pushes a pulse.
enum LiveDeparturePusher {
  /// Stale once the last departure is gone: there is nothing left to count down to.
  private static func content(_ live: LiveDeparture) -> ActivityContent<LiveDeparture> {
    ActivityContent(state: live, staleDate: live.departs.max()?.addingTimeInterval(60))
  }

  static func start(_ live: LiveDeparture) throws {
    PhoneToWatch.shared.publish(live)
    guard Activity<TransitAttributes>.activities.isEmpty else {
      Task {
        for activity in Activity<TransitAttributes>.activities { await activity.update(content(live)) }
      }
      return
    }
    _ = try Activity<TransitAttributes>.request(attributes: TransitAttributes(city: live.city), content: content(live), pushType: nil)
  }

  static func end() async {
    PhoneToWatch.shared.clear()
    for activity in Activity<TransitAttributes>.activities {
      await activity.end(nil, dismissalPolicy: .immediate)
    }
  }

  /// A command from src/lib/live-pulse.ts. Its `departs` are instants, in milliseconds since 1970.
  static func apply(command: [String: Any]) {
    let live = LiveDeparture(
      stopName: command["stop"] as? String ?? "",
      city: command["city"] as? String ?? "quebec",
      routeShortName: command["route"] as? String ?? "",
      headsign: command["headsign"] as? String ?? "",
      colorHex: command["color"] as? String ?? "#0071e3",
      departs: (command["departs"] as? [Double] ?? []).map { Date(timeIntervalSince1970: $0 / 1000) }
    )
    guard command["action"] as? String != "end", !live.routeShortName.isEmpty, live.remainMinutes(at: Date()) != nil else {
      Task { await end() }
      return
    }
    try? start(live)
  }
}
#endif
