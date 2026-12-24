#if canImport(ActivityKit) && os(iOS)
import ActivityKit
import Foundation

public struct TransitAttributes: ActivityAttributes {
  /// The departures themselves. A number of minutes would stay on the lock screen as it was sent.
  public typealias ContentState = LiveDeparture

  public var city: String

  public init(city: String) {
    self.city = city
  }
}
#endif
