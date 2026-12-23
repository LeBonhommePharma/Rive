import Foundation

/// trips.json: every trip an agency publishes. scripts/gtfs-trips.mjs describes the format.
/// A file that does not hold together is refused here, so the schedule can index it without looking twice.
public struct TransitTrips: Decodable, Sendable {
  public let v: Int
  /// The same as in the atlas it was made with.
  public let build: String
  let from: String
  /// [id, calendar]. Character i of a calendar is "1" when the service runs on `from` + i days.
  let services: [[String]]
  let agencies: [TransitAgencyDates]
  let stops: [String]
  let patterns: [TransitPattern]
  /// Lines and stops of a publication that is not in force today. The atlas does not hold them.
  let routes: [TransitRoute]?
  let stopsExtra: [TransitStop]?
}

/// First and last day with a trip on it, YYYYMMDD.
public struct TransitAgencyDates: Decodable, Sendable, Identifiable {
  public let id: String
  public let start: String
  public let end: String
}

/// Trips of one line and direction, with one destination, that serve the same stops in the same order.
struct TransitPattern: Decodable, Sendable {
  let routeID: String
  let direction: Int
  let headsign: String
  /// Positions in `TransitTrips.stops`.
  let stops: [Int]
  private let noBoarding: Set<Int>
  private let noAlighting: Set<Int>
  let runs: [TransitRun]
  let groups: [TransitTripGroup]
  /// Over every run, the least and the most minutes from setting out to leaving each stop.
  let minLeave: [Int]
  let maxLeave: [Int]

  private enum CodingKeys: String, CodingKey { case r, d, h, s, x, e, k, t }

  init(from decoder: Decoder) throws {
    let row = try decoder.container(keyedBy: CodingKeys.self)
    routeID = try row.decode(String.self, forKey: .r)
    direction = try row.decode(Int.self, forKey: .d)
    headsign = try row.decode(String.self, forKey: .h)
    stops = try row.decode([Int].self, forKey: .s)
    noBoarding = try row.decodeIfPresent(Set<Int>.self, forKey: .x) ?? []
    noAlighting = try row.decodeIfPresent(Set<Int>.self, forKey: .e) ?? []
    runs = try row.decode([String].self, forKey: .k).map(TransitRun.init)
    groups = try row.decode([TransitTripGroup].self, forKey: .t)
    let (stopCount, runList) = (stops.count, runs)
    guard stopCount > 1, !runs.isEmpty, runs.allSatisfy({ $0.leave.count == stopCount }),
      groups.allSatisfy({ $0.runs.allSatisfy(runList.indices.contains) })
    else { throw TransitDataError.invalidData }
    minLeave = (0..<stopCount).map { stop in runList.map { $0.leave[stop] }.min()! }
    maxLeave = (0..<stopCount).map { stop in runList.map { $0.leave[stop] }.max()! }
  }

  /// The last stop has a time too, but nothing leaves from there.
  func canBoard(at position: Int) -> Bool { position < stops.count - 1 && !noBoarding.contains(position) }
  func canAlight(at position: Int) -> Bool { !noAlighting.contains(position) }
}

/// Minutes after setting out at which a trip arrives at each stop, and leaves it.
struct TransitRun: Sendable {
  let arrive: [Int]
  let leave: [Int]

  init(_ text: String) throws {
    let parts = try text.split(separator: "|", omittingEmptySubsequences: false).map(Self.numbers)
    var minute = 0
    leave = parts[0].map { hop in
      minute += hop
      return minute
    }
    if parts.count == 1 {
      arrive = leave
    } else {
      guard parts.count == 2, parts[1].count == leave.count else { throw TransitDataError.invalidData }
      arrive = zip(leave, parts[1]).map { $0 - $1 }
    }
  }

  /// One base-36 digit each, or decimals with commas between them.
  private static func numbers(_ text: Substring) throws -> [Int] {
    let list: [Int] = text.contains(",")
      ? text.split(separator: ",", omittingEmptySubsequences: false).map { Int($0) ?? -1 }
      : text.utf8.map { byte in
        switch byte {
        case UInt8(ascii: "0")...UInt8(ascii: "9"): Int(byte) - 48
        case UInt8(ascii: "a")...UInt8(ascii: "z"): Int(byte) - 87
        default: -1
        }
      }
    guard list.allSatisfy({ $0 >= 0 }) else { throw TransitDataError.invalidData }
    return list
  }
}

/// The departures of a pattern on the days its services run.
struct TransitTripGroup: Decodable, Sendable {
  let services: [Int]
  /// Minutes into the service day at which each trip leaves its first stop, in order. 1440 and up is after midnight.
  let starts: [Int]
  /// One run for all the trips, or one for each.
  let runs: [Int]

  init(from decoder: Decoder) throws {
    var row = try decoder.unkeyedContainer()
    services = try row.decode([Int].self)
    starts = try row.decode([Int].self)
    if let run = try? row.decode(Int.self) { runs = [run] } else { runs = try row.decode([Int].self) }
    guard !starts.isEmpty, starts[0] >= 0, zip(starts, starts.dropFirst()).allSatisfy(<=),
      runs.count == 1 || runs.count == starts.count
    else { throw TransitDataError.invalidData }
  }

  func run(of trip: Int) -> Int { runs.count == 1 ? runs[0] : runs[trip] }
}
