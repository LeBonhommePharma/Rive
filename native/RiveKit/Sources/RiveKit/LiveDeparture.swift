import Foundation

/// Payload the iPhone publishes. The Watch only renders it, often long after it was sent.
public struct LiveDeparture: Codable, Hashable, Sendable {
  public var stopName: String
  public var city: String
  public var routeShortName: String
  public var headsign: String
  public var colorHex: String
  /// Instants, not minutes of the day: a saved minute does not say which day it belongs to,
  /// and a bus that left yesterday would count down to today's.
  public var departs: [Date]
  public var updated: Date

  public init(
    stopName: String,
    city: String,
    routeShortName: String,
    headsign: String,
    colorHex: String,
    departs: [Date],
    updated: Date = Date()
  ) {
    self.stopName = stopName
    self.city = city
    self.routeShortName = routeShortName
    self.headsign = headsign
    self.colorHex = colorHex
    self.departs = departs
    self.updated = updated
  }

  /// Minutes until the next departure still to come, nil when all have left. Whole clock minutes on
  /// both sides, so that the count agrees with the times on screen.
  public func remainMinutes(at date: Date) -> Int? {
    departs.map { Self.minute($0) - Self.minute(date) }.filter { $0 >= 0 }.min()
  }

  /// The times still to come, as a clock in Québec shows them.
  public func clocks(at date: Date) -> [String] {
    departs.filter { Self.minute($0) >= Self.minute(date) }.sorted().map { wallClock($0, in: Self.timeZone) }
  }

  private static let timeZone = TimeZone(identifier: "America/Montreal") ?? .current

  private static func minute(_ date: Date) -> Int { Int((date.timeIntervalSince1970 / 60).rounded(.down)) }
}

/// "22:05", even on a phone set to twelve hours.
func wallClock(_ moment: Date, in timeZone: TimeZone) -> String {
  moment.formatted(Date.VerbatimFormatStyle(
    format: "\(hour: .twoDigits(clock: .twentyFourHour, hourCycle: .zeroBased)):\(minute: .twoDigits)",
    timeZone: timeZone, calendar: Calendar(identifier: .gregorian)))
}
