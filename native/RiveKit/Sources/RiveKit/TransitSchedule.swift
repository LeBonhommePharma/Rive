import Foundation

/// One line at a stop, toward one destination.
public struct TransitBoardLine: Identifiable, Hashable, Sendable {
  public let route: TransitRoute
  public let headsign: String
  /// The next ones, in order.
  public let departures: [Date]
  /// The line ran today and has run out: `departures` holds its first one tomorrow.
  public let isTomorrow: Bool
  public var id: String { "\(route.id)|\(headsign)" }
}

/// One city's lines, stops and trips: what leaves this stop, and how do I get there (TransitJourney.swift).
///
/// The twin of public/Transit/schedule.js, and `RiveKitCheck` holds the two to the same answers.
/// Times in here are whole minutes since 1970, and days are days since 1970 on the city's calendar.
public struct TransitSchedule: Sendable {
  public let atlas: TransitAtlas
  public let agencies: [TransitAgencyDates]
  public let stops: [TransitStop]
  public let stopsByID: [String: TransitStop]
  public let routesByID: [String: TransitRoute]
  public let timeZone: TimeZone

  let patterns: [TransitPattern]
  /// The stops that trips serve. Patterns and `calls` name a stop by its place in this list.
  let places: [TransitStop]
  private let placeNumbers: [String: Int]
  /// For each place, the patterns that call there and at which of their positions.
  let calls: [[(pattern: Int, position: Int)]]
  let rules: TransferRules
  let grid: StopGrid

  private let firstDay: Int
  private let serviceDays: [[UInt8]]
  /// How many days back a trip can still be on the road.
  private let spill: Int
  private let searchTerms: [String: String]
  /// The routes that a rider can take.
  private let taken: Set<String>

  /// Refuses an atlas and trips that were not published together, or that name what neither holds.
  public init(atlas: TransitAtlas, trips: TransitTrips) throws {
    guard atlas.meta.build == trips.build else { throw TransitDataError.mismatched }
    stops = atlas.stops + (trips.stopsExtra ?? [])
    let routes = atlas.routes + (trips.routes ?? [])
    stopsByID = Dictionary(stops.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
    routesByID = Dictionary(routes.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
    places = trips.stops.compactMap { [stopsByID] in stopsByID[$0] }
    placeNumbers = Dictionary(trips.stops.enumerated().map { ($1, $0) }, uniquingKeysWith: { first, _ in first })
    guard trips.v == 1, let zone = TimeZone(identifier: atlas.meta.timezone), let first = Self.day(stamp: trips.from),
      atlas.meta.center.count == 2, !trips.patterns.isEmpty,
      stopsByID.count == stops.count, routesByID.count == routes.count,
      places.count == trips.stops.count, placeNumbers.count == trips.stops.count,
      stops.allSatisfy({ abs($0.lat) <= 90 && abs($0.lon) <= 180 }),
      trips.services.allSatisfy({ $0.count == 2 }),
      trips.patterns.allSatisfy({ [routesByID] pattern in
        routesByID[pattern.routeID] != nil && pattern.stops.allSatisfy(trips.stops.indices.contains)
          && pattern.groups.allSatisfy { $0.services.allSatisfy(trips.services.indices.contains) }
      })
    else { throw TransitDataError.invalidData }

    self.atlas = atlas
    timeZone = zone
    agencies = trips.agencies
    patterns = trips.patterns
    taken = Set(trips.patterns.filter(\.takesRiders).map(\.routeID))
    firstDay = first
    serviceDays = trips.services.map { Array($0[1].utf8) }
    let lastStart = trips.patterns.flatMap(\.groups).compactMap(\.starts.last).max() ?? 0
    spill = (lastStart + 1439) / 1440
    var calls = [[(pattern: Int, position: Int)]](repeating: [], count: trips.stops.count)
    for (number, pattern) in trips.patterns.enumerated() {
      for (position, stop) in pattern.stops.enumerated() { calls[stop].append((number, position)) }
    }
    self.calls = calls
    rules = TransferRules(atlas.transfers ?? [])
    grid = StopGrid(places)
    searchTerms = Dictionary(stops.map { stop in
      (stop.id, Self.fold(([stop.name, stop.code ?? ""] + (stop.aliases ?? [])).joined(separator: " ")))
    }, uniquingKeysWith: { first, _ in first })
  }

  // MARK: Stops

  static func fold(_ text: String) -> String {
    text.folding(options: [.diacriticInsensitive, .caseInsensitive], locale: Locale(identifier: "fr_CA"))
  }

  public func search(_ text: String, limit: Int = 60) -> [TransitStop] {
    let words = Self.fold(text).split(whereSeparator: \.isWhitespace).map(String.init)
    guard !words.isEmpty else { return [] }
    let asked = words.joined(separator: " ")
    // The stop whose number was typed, then stations, then the rest by name.
    func rank(_ stop: TransitStop) -> Int { Self.fold(stop.code ?? "") == asked ? 0 : stop.kind == 1 ? 1 : 2 }
    let found = stops.filter { stop in words.allSatisfy(searchTerms[stop.id]!.contains) }
    let ranks = Dictionary(uniqueKeysWithValues: found.map { ($0.id, rank($0)) })
    let sorted = found.sorted { a, b in
      if ranks[a.id]! != ranks[b.id]! { return ranks[a.id]! < ranks[b.id]! }
      return a.name.localizedStandardCompare(b.name) == .orderedAscending
    }
    return Array(sorted.prefix(limit))
  }

  /// The lines a rider can take at a stop, each once. An agency can publish one line as several routes,
  /// and its buses on their way to and from the garage as lines too, where nobody may get on.
  public func lineNames(at stop: TransitStop) -> [String] {
    var seen = Set<String>()
    return stop.routes.filter(taken.contains).compactMap { routesByID[$0]?.shortName }.filter { seen.insert($0).inserted }
  }

  /// Whether any trip calls at a stop.
  public func isServed(_ stop: TransitStop) -> Bool { !numbers(of: stop).isEmpty }

  /// A stop, its platforms and its station, as places.
  func numbers(of stop: TransitStop) -> [Int] { stop.platformIDs.compactMap { placeNumbers[$0] } }

  func number(of id: String) -> Int? { placeNumbers[id] }

  // MARK: Clock

  /// The service days on the road around a moment, and tomorrow's.
  struct Clock {
    let now: Int
    let today: Int
    let passes: [(day: Int, origin: Int, services: Set<Int>)]
  }

  /// The minute under way counts whole: a 10:00 departure is still there at 10:00:59.
  func clock(at moment: Date) -> Clock {
    let today = day(of: moment)
    return Clock(now: Int((moment.timeIntervalSince1970 / 60).rounded(.down)), today: today,
                 passes: (-spill...1).map { (today + $0, origin(of: today + $0), services(on: today + $0)) })
  }

  /// The day a calendar on the wall shows at a moment.
  func day(of moment: Date) -> Int {
    let local = moment.timeIntervalSince1970 + Double(timeZone.secondsFromGMT(for: moment))
    return Int((local / 86_400).rounded(.down))
  }

  static func day(stamp: String) -> Int? {
    guard stamp.count == 8, let number = Int(stamp) else { return nil }
    let parts = DateComponents(year: number / 10_000, month: number / 100 % 100, day: number % 100)
    return utc.date(from: parts).map { Int($0.timeIntervalSince1970 / 86_400) }
  }

  private static let utc: Calendar = {
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = .gmt
    return calendar
  }()

  /// The minute from which the GTFS times of a day are counted: its noon, minus twelve hours.
  /// That is midnight, except on the two days a year the clocks change.
  func origin(of day: Int) -> Int {
    let noon = Double(day * 86_400 + 43_200)
    func offset(_ time: Double) -> Double { Double(timeZone.secondsFromGMT(for: Date(timeIntervalSince1970: time))) }
    // The offset that counts is the one at noon here, not at noon in Greenwich.
    return Int(noon - offset(noon - offset(noon))) / 60 - 720
  }

  func services(on day: Int) -> Set<Int> {
    let at = day - firstDay
    return Set(serviceDays.indices.filter { serviceDays[$0].indices.contains(at) && serviceDays[$0][at] == UInt8(ascii: "1") })
  }

  func date(_ minute: Int) -> Date { Date(timeIntervalSince1970: Double(minute * 60)) }

  // MARK: Board

  /// Every line still to leave a stop, each with its next times, soonest line first.
  ///
  /// Trips are read, not times: a bus that ends here does not leave here, and one that only
  /// lets riders off is no use to someone waiting.
  ///
  /// A board reaches 24 hours ahead: past that, a clock time stands for two departures. Tomorrow's
  /// first is only told of a line that ran today and has run out.
  public func board(at stop: TransitStop, after moment: Date, perLine: Int = 6) -> [TransitBoardLine] {
    struct Line {
      let route: TransitRoute
      let headsign: String
      var minutes = Set<Int>()
      var ranToday = false
      var tomorrow: Int?
    }
    let clock = clock(at: moment)
    var lines: [Line] = []
    var indexes: [String: Int] = [:]
    for (number, position) in numbers(of: stop).flatMap({ calls[$0] }) {
      let pattern = patterns[number]
      guard pattern.canBoard(at: position), let route = routesByID[pattern.routeID] else { continue }
      let headsign = pattern.headsign.isEmpty ? route.longName : pattern.headsign
      let key = "\(route.id)|\(headsign)"
      let index = indexes[key, default: lines.count]
      if index == lines.count {
        indexes[key] = index
        lines.append(Line(route: route, headsign: headsign))
      }
      for group in pattern.groups {
        for pass in clock.passes where !pass.services.isDisjoint(with: group.services) {
          if pass.day == clock.today { lines[index].ranToday = true }
          for (trip, start) in group.starts.enumerated() {
            let leave = pass.origin + start + pattern.runs[group.run(of: trip)].leave[position]
            if leave < clock.now { continue }
            if pass.day <= clock.today, leave < clock.now + 1440 {
              lines[index].minutes.insert(leave)
            } else {
              lines[index].tomorrow = min(lines[index].tomorrow ?? leave, leave)
            }
          }
        }
      }
    }
    return lines.compactMap { line -> TransitBoardLine? in
      if !line.minutes.isEmpty {
        let next = line.minutes.sorted().prefix(perLine)
        return TransitBoardLine(route: line.route, headsign: line.headsign, departures: next.map(date), isTomorrow: false)
      }
      guard line.ranToday, let tomorrow = line.tomorrow else { return nil }
      return TransitBoardLine(route: line.route, headsign: line.headsign, departures: [date(tomorrow)], isTomorrow: true)
    }.sorted {
      if $0.departures[0] != $1.departures[0] { return $0.departures[0] < $1.departures[0] }
      return $0.route.shortName.compare($1.route.shortName, locale: Locale(identifier: "fr_CA")) == .orderedAscending
    }
  }

  // MARK: Words

  /// Which agencies have published nothing for the day of `moment`, among those that serve
  /// `stop` when one is given. An empty board then does not mean that no bus runs.
  public func missingSchedules(on moment: Date, at stop: TransitStop? = nil) -> [String] {
    let asked = day(of: moment)
    let here = stop.map { stop in
      Set(numbers(of: stop).flatMap { calls[$0] }.compactMap { routesByID[patterns[$0.pattern].routeID]?.agencyId })
    }
    return agencies.filter { here?.contains($0.id) ?? true }.compactMap { agency in
      guard let start = Self.day(stamp: agency.start), let end = Self.day(stamp: agency.end) else { return nil }
      if asked > end { return "\(agency.id) n’a publié aucun horaire après le \(Self.longDate(end))." }
      if asked < start { return "\(agency.id) n’a publié aucun horaire avant le \(Self.longDate(start))." }
      return nil
    }
  }

  /// A YYYYMMDD as "6 mars 2027".
  public static func longDate(stamp: String) -> String { day(stamp: stamp).map { longDate($0) } ?? stamp }

  private static func longDate(_ day: Int) -> String {
    Date(timeIntervalSince1970: Double(day) * 86_400).formatted(french(.gmt).day().month(.wide).year())
  }

  /// The words are French and the calendar is the agencies', whatever the phone is set to.
  private static func french(_ timeZone: TimeZone) -> Date.FormatStyle {
    Date.FormatStyle(locale: Locale(identifier: "fr_CA"), calendar: Calendar(identifier: .gregorian), timeZone: timeZone)
  }

  /// The day of a departure, when it is not the one the rider asked about. "Demain" is the day
  /// after the one it is now, whatever day was asked about.
  public func dayLabel(_ departure: Date, asked: Date, now: Date) -> String? {
    let day = day(of: departure)
    if day == self.day(of: asked) { return nil }
    switch day - self.day(of: now) {
    case 0: return "Aujourd’hui"
    case 1: return "Demain"
    default:
      return departure.formatted(Self.french(timeZone).weekday(.abbreviated).day().month(.abbreviated))
    }
  }

  /// The time on a clock here, as "22:05".
  public func clockText(_ moment: Date) -> String { wallClock(moment, in: timeZone) }
}
