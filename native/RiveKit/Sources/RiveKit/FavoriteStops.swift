import Foundation

extension TransitSchedule {
  /// A stop of the last publication in this one. STTR numbers its stops afresh each season; the
  /// code is what is printed on the pole.
  public func again(_ id: String, pole: String?) -> TransitStop? {
    if let stop = stopsByID[id] { return stop }
    guard let pole else { return nil }
    return stops.first { $0.pole == pole }
  }
}

/// The stops a rider keeps, in every city.
public struct FavoriteStops: Equatable, Sendable {
  /// "city|stop id", and the stop's pole, empty when it has no code.
  public private(set) var poles: [String: String]

  public init(poles: [String: String] = [:]) { self.poles = poles }

  public func contains(_ stop: TransitStop, in city: String) -> Bool { poles["\(city)|\(stop.id)"] != nil }

  public mutating func toggle(_ stop: TransitStop, in city: String) {
    let key = "\(city)|\(stop.id)"
    poles[key] = poles[key] == nil ? stop.pole ?? "" : nil
  }

  /// Follows the city's stops to the numbers they have in a new publication.
  public mutating func renumber(_ city: String, by schedule: TransitSchedule) {
    for (key, pole) in poles where key.hasPrefix("\(city)|") {
      guard let stop = schedule.again(String(key.dropFirst(city.count + 1)), pole: pole.isEmpty ? nil : pole) else { continue }
      poles[key] = nil
      poles["\(city)|\(stop.id)"] = stop.pole ?? ""
    }
  }
}
