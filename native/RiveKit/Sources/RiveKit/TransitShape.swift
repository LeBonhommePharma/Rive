import Foundation

public struct TransitPoint: Hashable, Sendable {
  public let lat: Double
  public let lon: Double
}

extension TransitSchedule {
  /// The part of a line's drawing that a ride covers.
  ///
  /// A bus passes some corners twice, so the nearest point to a stop can be on the way back. All
  /// the stops of the course are matched to the drawing in order, together, for the least total
  /// distance, and the ride is cut out of that. A ride that leaves the drawn course (a short turn,
  /// a school variant) is drawn from stop to stop instead.
  public func path(of ride: TransitRide) -> [TransitPoint] {
    let straight = points(of: ride.stopIDs)
    guard straight.count > 1, let drawn = ride.route.dirs.first(where: { $0.id == ride.direction }),
      let board = Self.position(on: drawn.stops, of: ride.stopIDs) else { return straight }
    let course = points(of: drawn.stops)
    let line = Self.points(drawn.line)
    guard course.count == drawn.stops.count, line.count > 1 else { return straight }
    let shrink = cos(course[0].lat * .pi / 180)
    func gap(_ stop: TransitPoint, _ point: TransitPoint) -> Double {
      pow((point.lon - stop.lon) * shrink, 2) + pow(point.lat - stop.lat, 2)
    }
    // cost[v]: the least total distance with the stops so far matched up to point v.
    var cost = line.map { gap(course[0], $0) }
    var came: [[Int]] = []
    for stop in course.dropFirst() {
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
    // The point of the drawing where each stop of the course is, from the last stop to the first.
    var matched = [cost.indices.min { cost[$0] < cost[$1] }!]
    for back in came.reversed() { matched.append(back[matched[matched.count - 1]]) }
    matched.reverse()
    let alight = board + ride.stopIDs.count - 1
    // The stop itself is added where the drawing starts or ends beside it, not where it is already a point of it.
    func beside(_ position: Int) -> [TransitPoint] {
      gap(course[position], line[matched[position]]) > pow(Self.step, 2) ? [course[position]] : []
    }
    return beside(board) + line[matched[board]...matched[alight]] + beside(alight)
  }

  /// Encoded polylines count in 1e-5 of a degree.
  private static let step = 1e-5

  private func points(of stopIDs: [String]) -> [TransitPoint] {
    stopIDs.compactMap { stopsByID[$0] }.map { TransitPoint(lat: $0.lat, lon: $0.lon) }
  }

  /// Where on the course a ride boards, if it calls at the course's stops one after the other.
  private static func position(on course: [String], of ride: [String]) -> Int? {
    course.indices.first { course[$0...].starts(with: ride) }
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
