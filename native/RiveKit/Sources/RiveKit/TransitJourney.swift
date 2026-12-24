import Foundation

/// A ride on one vehicle. Both times are those of that very trip.
public struct TransitRide: Hashable, Sendable {
  public let route: TransitRoute
  public let headsign: String
  public let direction: Int
  public let from: TransitStop
  public let to: TransitStop
  public let departure: Date
  public let arrival: Date
  public let stopIDs: [String]
  /// Where the ride boards on the drawn course of its direction, unless it leaves that course.
  let onCourse: Int?
}

/// On foot to a stop, from one, or between two. Between two rides it is the change itself: `from`
/// and `to` can be the same stop, and `minutes` is what the agency says it takes, if that is more.
public struct TransitWalk: Hashable, Sendable {
  public let from: TransitStop
  public let to: TransitStop
  public let meters: Int
  public let minutes: Int
}

public enum TransitLeg: Hashable, Sendable {
  case walk(TransitWalk)
  case ride(TransitRide)
}

public struct TransitJourney: Identifiable, Hashable, Sendable {
  public let id: String
  public let legs: [TransitLeg]
  /// When to set out, on foot if that comes first, to be at the stop as the first vehicle leaves.
  public let departure: Date
  public let arrival: Date

  public var rides: [TransitRide] {
    legs.compactMap { if case .ride(let ride) = $0 { ride } else { nil } }
  }
  public var minutes: Int { Int(arrival.timeIntervalSince(departure) / 60) }
}

extension TransitSchedule {
  /// Twenty minutes on foot in one go: to the first stop, between two rides, or from the last.
  fileprivate static let mostMeters = 1500.0
  fileprivate static let mostRides = 3

  /// Ways to go by bus, metro or ferry, soonest arrival first.
  ///
  /// After the best of all, the search runs again without the line it set out on, so that the
  /// rider sees the other line at the corner too. An option that takes more than twice as long
  /// as the best one is no option.
  public func journeys(from origin: TransitStop, to destination: TransitStop, after moment: Date, options: Int = 4) -> [TransitJourney] {
    guard Set(origin.platformIDs).isDisjoint(with: destination.platformIDs) else { return [] }
    let search = JourneySearch(self, from: origin, to: destination, at: clock(at: moment))
    let now = search.clock.now
    var found: [JourneySearch.Found] = []
    var banned = Set<Line>()
    var latest = Int.max
    for _ in 0..<options {
      let more = search.run(without: banned, before: latest)
      if more.isEmpty || Task.isCancelled { break }
      found += more
      let best = found.map(\.arrive).min()! - now
      latest = now + max(2 * best, best + 30)
      for journey in more { banned.insert(line(of: journey.rides[0].pattern)) }
    }
    var seen = Set<String>()
    return found.filter { $0.arrive <= latest }
      .map { (journey: describe($0, from: origin, to: destination), found: $0) }
      .sorted { a, b in
        if a.found.arrive != b.found.arrive { return a.found.arrive < b.found.arrive }
        if a.found.rides.count != b.found.rides.count { return a.found.rides.count < b.found.rides.count }
        return a.found.meters.rounded() < b.found.meters.rounded()
      }
      .map(\.journey).filter { seen.insert($0.id).inserted }
  }

  /// The way there on foot alone, when it is short enough to be one.
  public func walk(from origin: TransitStop, to destination: TransitStop) -> TransitWalk? {
    let meters = origin.distance(latitude: destination.lat, longitude: destination.lon)
    guard meters <= Self.mostMeters else { return nil }
    return TransitWalk(from: origin, to: destination, meters: Int(meters.rounded()), minutes: minutesOnFoot(meters))
  }

  /// A line as riders know it. Agencies split one over several routes, by season or by variant.
  fileprivate struct Line: Hashable {
    let agency: String
    let name: String
  }

  fileprivate func line(of pattern: Int) -> Line {
    let route = routesByID[patterns[pattern].routeID]!
    return Line(agency: route.agencyId, name: route.shortName)
  }

  /// The places within reach on foot, in metres. At the stop itself there is no walk.
  fileprivate func onFoot(from stop: TransitStop) -> OrderedTable<Double> {
    var reach = OrderedTable<Double>()
    for (place, meters) in grid.near(stop, within: Self.mostMeters) { reach[place] = meters }
    for place in numbers(of: stop) { reach[place] = 0 }
    return reach
  }

  /// A course can pass two stops twice, and only the whole trip tells which time this is.
  private func placeOnCourse(of ride: JourneySearch.Ride) -> Int? {
    let pattern = patterns[ride.pattern]
    guard let drawn = routesByID[pattern.routeID]?.dirs.first(where: { $0.id == pattern.direction }) else { return nil }
    let calls = pattern.stops.map { places[$0].id }
    if let whole = Self.position(on: drawn.stops, of: calls) { return whole + ride.board }
    return Self.position(on: drawn.stops, of: Array(calls[ride.board...ride.alight]))
  }

  private func describe(_ found: JourneySearch.Found, from origin: TransitStop, to destination: TransitStop) -> TransitJourney {
    var legs: [TransitLeg] = []
    func walk(_ meters: Double, _ minutes: Int, _ from: TransitStop, _ to: TransitStop) {
      legs.append(.walk(TransitWalk(from: from, to: to, meters: Int(meters.rounded()), minutes: minutes)))
    }
    let rides = found.rides.map { ride in
      let pattern = patterns[ride.pattern]
      let route = routesByID[pattern.routeID]!
      let course = pattern.stops[ride.board...ride.alight].map { places[$0] }
      return TransitRide(route: route, headsign: pattern.headsign.isEmpty ? route.longName : pattern.headsign,
        direction: pattern.direction, from: course[0], to: course[course.count - 1],
        departure: date(ride.start + pattern.runs[ride.run].leave[ride.board]), arrival: date(ride.arrive),
        stopIDs: course.map(\.id), onCourse: placeOnCourse(of: ride))
    }
    let access = minutesOnFoot(found.access)
    if access > 0 { walk(found.access, access, origin, rides[0].from) }
    for (index, ride) in rides.enumerated() {
      if index > 0 { walk(found.changes[index - 1].meters, found.changes[index - 1].minutes, rides[index - 1].to, ride.from) }
      legs.append(.ride(ride))
    }
    let egress = minutesOnFoot(found.egress)
    if egress > 0 { walk(found.egress, egress, rides[rides.count - 1].to, destination) }
    return TransitJourney(
      id: rides.map { "\($0.route.id):\($0.from.id):\($0.to.id):\(Int($0.departure.timeIntervalSince1970))" }.joined(separator: "|"),
      legs: legs, departure: rides[0].departure.addingTimeInterval(Double(-60 * access)), arrival: date(found.arrive))
  }
}

/// A table of places that is read back in the order it was filled. A Swift dictionary shuffles
/// itself at every launch: of two buses that arrive together, it would show one today and the
/// other tomorrow.
private struct OrderedTable<Value> {
  private(set) var keys: [Int] = []
  private var values: [Int: Value] = [:]

  subscript(key: Int) -> Value? {
    get { values[key] }
    set {
      if values.updateValue(newValue!, forKey: key) == nil { keys.append(key) }
    }
  }
}

/// Round by round: where can the rider be with one ride, with two, with three. Each round boards
/// real trips from where the round before could be ready, so an arrival is the minute that very
/// bus arrives, and a connection is one it makes.
private final class JourneySearch {
  struct Ride {
    let pattern: Int
    let board: Int
    let alight: Int
    let start: Int
    let run: Int
    let arrive: Int
  }

  struct Change {
    let from: Int
    let to: Int
    let meters: Double
    let minutes: Int
  }

  struct Found {
    let rides: [Ride]
    /// From each ride to the next.
    let changes: [Change]
    let access: Double
    let egress: Double
    let arrive: Int

    var meters: Double { minutesOnFoot(access) > 0 ? access + rest : rest }
    private var rest: Double { changes.reduce(minutesOnFoot(egress) > 0 ? egress : 0) { $0 + $1.meters } }
  }

  private struct Trip {
    let start: Int
    let run: Int
  }

  let clock: TransitSchedule.Clock
  private let schedule: TransitSchedule
  private let access: OrderedTable<Double>
  private let egress: OrderedTable<Double>
  private var knownLineups: [Int: [[Trip]]] = [:]
  private var knownChanges: [Int: [Change]] = [:]

  init(_ schedule: TransitSchedule, from origin: TransitStop, to destination: TransitStop, at clock: TransitSchedule.Clock) {
    self.schedule = schedule
    self.clock = clock
    access = schedule.onFoot(from: origin)
    egress = schedule.onFoot(from: destination)
  }

  func run(without banned: Set<TransitSchedule.Line>, before latest: Int) -> [Found] {
    guard !access.keys.isEmpty, !egress.keys.isEmpty else { return [] }
    var bestReady = [Int](repeating: .max, count: schedule.places.count)
    var bestArrive = bestReady
    var bestEnd = latest
    var ready = OrderedTable<Int>()
    for stop in access.keys {
      ready[stop] = clock.now + minutesOnFoot(access[stop]!)
      bestReady[stop] = ready[stop]!
    }
    var rides: [OrderedTable<Ride>] = []
    var changes: [OrderedTable<Change>] = []
    var found: [Found] = []

    for round in 1...TransitSchedule.mostRides {
      if Task.isCancelled { return [] }
      func walked(to stop: Int) -> Double { changes.last.map { $0[stop]!.meters } ?? access[stop]! }
      // Each pattern to look along, from the first of its stops where the rider can be.
      var queue = OrderedTable<Int>()
      for stop in ready.keys {
        for (pattern, position) in schedule.calls[stop] where position < queue[pattern] ?? .max { queue[pattern] = position }
      }
      var ride = OrderedTable<Ride>()
      var end: (stop: Int, arrive: Int)?
      for number in queue.keys where !banned.contains(schedule.line(of: number)) {
        let pattern = schedule.patterns[number]
        for trips in lineups(of: number) {
          var aboard: (trip: Int, from: Int)?
          for position in queue[number]!..<pattern.stops.count {
            let stop = pattern.stops[position]
            if let aboard, pattern.canAlight(at: position) {
              let trip = trips[aboard.trip]
              let minute = trip.start + pattern.runs[trip.run].arrive[position]
              if minute < bestArrive[stop], minute < bestEnd {
                bestArrive[stop] = minute
                ride[stop] = Ride(pattern: number, board: aboard.from, alight: position, start: trip.start, run: trip.run, arrive: minute)
                if let meters = egress[stop] {
                  let total = minute + minutesOnFoot(meters)
                  // As soon by either stop: the one with less to walk.
                  if total < bestEnd || (total == bestEnd && end.map { meters < egress[$0.stop]! } ?? false) {
                    bestEnd = total
                    end = (stop, total)
                  }
                }
              }
            }
            guard pattern.canBoard(at: position), let from = ready[stop] else { continue }
            if let aboard {
              let trip = trips[aboard.trip]
              if from > trip.start + pattern.runs[trip.run].leave[position] { continue }
            }
            guard let caught = catchTrip(trips, of: pattern, at: position, ready: from) else { continue }
            // Of the stops where the same bus can be caught, the one the rider walks least to.
            if let aboard, aboard.trip == caught, walked(to: stop) >= walked(to: pattern.stops[aboard.from]) { continue }
            aboard = (caught, position)
          }
        }
      }
      rides.append(ride)
      if let end { found.append(trace(rides, changes, to: end.stop, arrive: end.arrive)) }
      // Nobody changes after the last ride they may take.
      if round == TransitSchedule.mostRides { break }

      var next = OrderedTable<Int>()
      var change = OrderedTable<Change>()
      for stop in ride.keys {
        for walk in changesFrom(stop) {
          let minute = ride[stop]!.arrive + walk.minutes
          if minute >= bestReady[walk.to] || minute >= bestEnd { continue }
          bestReady[walk.to] = minute
          next[walk.to] = minute
          change[walk.to] = walk
        }
      }
      if next.keys.isEmpty { break }
      ready = next
      changes.append(change)
    }
    return found
  }

  /// Back from the last stop to the first, ride by ride.
  private func trace(_ rides: [OrderedTable<Ride>], _ changes: [OrderedTable<Change>], to last: Int, arrive: Int) -> Found {
    var taken: [Ride] = []
    var made: [Change] = []
    var stop = last
    for round in rides.indices.reversed() {
      let ride = rides[round][stop]!
      taken.insert(ride, at: 0)
      stop = schedule.patterns[ride.pattern].stops[ride.board]
      if round > 0 {
        let change = changes[round - 1][stop]!
        made.insert(change, at: 0)
        stop = change.from
      }
    }
    return Found(rides: taken, changes: made, access: access[stop]!, egress: egress[last]!, arrive: arrive)
  }

  /// Where a rider who steps off at a stop can go and wait, and how long that takes.
  private func changesFrom(_ stop: Int) -> [Change] {
    if let known = knownChanges[stop] { return known }
    let here = schedule.places[stop]
    var near = OrderedTable<Double>()
    for (place, meters) in schedule.grid.near(here, within: TransitSchedule.mostMeters) { near[place] = meters }
    for id in here.platformIDs.flatMap({ schedule.rules.partners[$0] ?? [] }) {
      guard let place = schedule.number(of: id), near[place] == nil else { continue }
      near[place] = here.distance(latitude: schedule.places[place].lat, longitude: schedule.places[place].lon)
    }
    near[stop] = 0
    let list = near.keys.compactMap { place in
      schedule.rules.minutes(from: here, to: schedule.places[place], meters: near[place]!)
        .map { Change(from: stop, to: place, meters: near[place]!, minutes: $0) }
    }
    knownChanges[stop] = list
    return list
  }

  /// The trips of a pattern on the road or still to come, as lists in which no bus overtakes
  /// another: at every stop, the next one in the list is the next to come. One list is nearly
  /// always enough. An express that serves the same stops as a slower bus, and passes it on the
  /// way, makes a second.
  private func lineups(of number: Int) -> [[Trip]] {
    if let known = knownLineups[number] { return known }
    let pattern = schedule.patterns[number]
    let longest = pattern.runs.map { $0.leave[$0.leave.count - 1] }.max()!
    var trips: [Trip] = []
    for group in pattern.groups {
      for pass in clock.passes where !pass.services.isDisjoint(with: group.services) {
        for (trip, start) in group.starts.enumerated() where pass.origin + start + longest >= clock.now {
          trips.append(Trip(start: pass.origin + start, run: group.run(of: trip)))
        }
      }
    }
    trips.sort { $0.start < $1.start }
    var lists: [[Trip]] = []
    for trip in trips {
      if let list = lists.firstIndex(where: { staysBehind(trip, $0[$0.count - 1], on: pattern) }) {
        lists[list].append(trip)
      } else {
        lists.append([trip])
      }
    }
    knownLineups[number] = lists
    return lists
  }

  /// Whether a trip is never ahead of the one before it, at any stop.
  private func staysBehind(_ trip: Trip, _ before: Trip, on pattern: TransitPattern) -> Bool {
    let gap = trip.start - before.start
    if trip.run == before.run { return gap >= 0 }
    let (run, other) = (pattern.runs[trip.run], pattern.runs[before.run])
    return run.leave.indices.allSatisfy { gap + run.leave[$0] >= other.leave[$0] && gap + run.arrive[$0] >= other.arrive[$0] }
  }

  /// The first trip of a lineup to leave a stop at or after `ready`, by its place in the list.
  private func catchTrip(_ trips: [Trip], of pattern: TransitPattern, at position: Int, ready: Int) -> Int? {
    var low = 0
    var high = trips.count
    while low < high {
      let middle = (low + high) / 2
      let leave = trips[middle].start + pattern.runs[trips[middle].run].leave[position]
      if leave < ready { low = middle + 1 } else { high = middle }
    }
    return low < trips.count ? low : nil
  }
}
