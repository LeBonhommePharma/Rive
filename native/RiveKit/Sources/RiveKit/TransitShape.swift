import Foundation

public struct TransitPoint: Hashable, Sendable {
  public let lat: Double
  public let lon: Double
}

extension TransitSchedule {
  /// The part of a line's drawing that a ride covers.
  ///
  /// A bus passes some corners twice, so the nearest point to a stop can be on the way back. The
  /// ride's stops are matched to the drawing in order, all of them together, for the least total
  /// distance. A ride that leaves the drawn course (a short turn, a school variant) is drawn from
  /// stop to stop instead.
  public func path(of ride: TransitRide) -> [TransitPoint] {
    let straight = ride.stopIDs.compactMap { stopsByID[$0] }.map { TransitPoint(lat: $0.lat, lon: $0.lon) }
    guard straight.count > 1, let drawn = ride.route.dirs.first(where: { $0.id == ride.direction }),
      Self.follows(drawn.stops, ride.stopIDs) else { return straight }
    let line = Self.points(drawn.line)
    guard line.count > 1 else { return straight }
    let shrink = cos(straight[0].lat * .pi / 180)
    func gap(_ stop: TransitPoint, _ point: TransitPoint) -> Double {
      pow((point.lon - stop.lon) * shrink, 2) + pow(point.lat - stop.lat, 2)
    }
    // cost[v]: the least total distance with the stops so far matched up to point v.
    var cost = line.map { gap(straight[0], $0) }
    var came: [[Int]] = []
    for stop in straight.dropFirst() {
      var best = 0
      var back: [Int] = []
      var next: [Double] = []
      for v in line.indices {
        if cost[v] < cost[best] { best = v }
        next.append(cost[best] + gap(stop, line[v]))
        back.append(best)
      }
      cost = next
      came.append(back)
    }
    let last = cost.indices.min { cost[$0] < cost[$1] }!
    let first = came.reversed().reduce(last) { $1[$0] }
    return [straight[0]] + line[first...last] + [straight[straight.count - 1]]
  }

  /// Whether a ride calls at the drawn trip's stops, one after the other.
  private static func follows(_ course: [String], _ ride: [String]) -> Bool {
    course.indices.contains { course[$0...].starts(with: ride) }
  }

  /// An encoded polyline: https://developers.google.com/maps/documentation/utilities/polylinealgorithm
  static func points(_ encoded: String) -> [TransitPoint] {
    var points: [TransitPoint] = []
    var numbers: [Int] = [0, 0]
    var axis = 0
    var value = 0
    var shift = 0
    for byte in encoded.utf8 {
      let chunk = Int(byte) - 63
      value |= (chunk & 31) << shift
      shift += 5
      if chunk >= 32 { continue }
      numbers[axis] += value & 1 == 1 ? ~(value >> 1) : value >> 1
      if axis == 1 { points.append(TransitPoint(lat: Double(numbers[0]) / 1e5, lon: Double(numbers[1]) / 1e5)) }
      axis = 1 - axis
      value = 0
      shift = 0
    }
    return points
  }
}
