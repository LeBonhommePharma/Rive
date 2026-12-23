import Foundation

let atStopMeters = 40.0
private let metersPerMinute = 75.0

/// Closer than `atStopMeters`, the rider is at the stop.
func minutesOnFoot(_ meters: Double) -> Int {
  meters > atStopMeters ? max(1, Int((meters / metersPerMinute).rounded())) : 0
}

/// Stops by the square they stand in, to find those around a point.
struct StopGrid: Sendable {
  private struct Cell: Hashable { let x: Int; let y: Int }

  private static let size = 0.01 // degrees: about 1.1 km north to south, 0.8 km east to west
  private let stops: [TransitStop]
  private var cells: [Cell: [Int]] = [:]

  init(_ stops: [TransitStop]) {
    self.stops = stops
    for (number, stop) in stops.enumerated() {
      cells[Cell(x: Self.index(stop.lon), y: Self.index(stop.lat)), default: []].append(number)
    }
  }

  private static func index(_ degrees: Double) -> Int { Int((degrees / size).rounded(.down)) }

  func near(_ point: TransitStop, within radius: Double) -> [(stop: Int, meters: Double)] {
    let dLat = radius / 111_000
    let dLon = dLat / cos(point.lat * .pi / 180)
    var near: [(stop: Int, meters: Double)] = []
    for y in Self.index(point.lat - dLat)...Self.index(point.lat + dLat) {
      for x in Self.index(point.lon - dLon)...Self.index(point.lon + dLon) {
        for number in cells[Cell(x: x, y: y)] ?? [] {
          let meters = point.distance(latitude: stops[number].lat, longitude: stops[number].lon)
          if meters <= radius { near.append((number, meters)) }
        }
      }
    }
    return near
  }
}

/// transfers.txt: how long the agency says a change takes, and which it says cannot be made.
struct TransferRules: Sendable {
  private struct Change: Hashable { let from: String; let to: String }

  /// Off one vehicle and onto the next, at the least.
  private static let shortest = 2
  private var minimum: [Change: Int] = [:]
  private var forbidden: Set<Change> = []
  private var named: Set<String> = []
  /// The stops an agency offers a change to, however far they are.
  private(set) var partners: [String: [String]] = [:]

  init(_ rows: [TransitTransfer]) {
    for row in rows {
      let change = Change(from: row.from, to: row.to)
      named.formUnion([row.from, row.to])
      if row.type == 3 {
        forbidden.insert(change)
        continue
      }
      // Rounded up: 90 s is two minutes of a rider's day, not one.
      if row.sec > 0 { minimum[change] = max(minimum[change] ?? 0, (row.sec + 59) / 60) }
      if row.from != row.to { partners[row.from, default: []].append(row.to) }
    }
  }

  /// Minutes from stepping off at one stop to being ready to board at another, or nil when the
  /// agency says the change cannot be made.
  func minutes(from: TransitStop, to: TransitStop, meters: Double) -> Int? {
    var least = Self.shortest
    for x in from.platformIDs where named.contains(x) {
      for y in to.platformIDs where named.contains(y) {
        let change = Change(from: x, to: y)
        if forbidden.contains(change) { return nil }
        least = max(least, minimum[change] ?? 0)
      }
    }
    return max(least, minutesOnFoot(meters))
  }
}
