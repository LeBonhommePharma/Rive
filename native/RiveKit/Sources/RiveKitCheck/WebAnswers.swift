import Foundation
import RiveKit

/// What public/Transit/schedule.js answered, written down by scripts/swift-fixture.mjs.
/// Times are minutes since 1970.
struct WebAnswers: Decodable {
  struct Board: Decodable {
    struct Line: Decodable, Equatable {
      let route: String
      let headsign: String
      let departures: [Int]
      let tomorrow: Bool
    }

    let at: String
    let stop: String
    let served: Bool
    let lines: [Line]
  }

  struct Journeys: Decodable {
    /// A walk has minutes and meters, a ride the rest.
    struct Leg: Decodable, Equatable {
      var from: String
      var to: String
      var minutes: Int?
      var meters: Int?
      var route: String?
      var headsign: String?
      var depart: Int?
      var arrive: Int?
      var stops: [String]?
      var path: [[Double]]?
    }

    struct Found: Decodable, Equatable {
      let arrive: Int
      let legs: [Leg]
    }

    let at: String
    let from: String
    let to: String
    let found: [Found]
  }

  let boards: [Board]
  let journeys: [Journeys]
}

func date(_ text: String) -> Date { try! Date(text, strategy: Date.ISO8601FormatStyle(includingFractionalSeconds: true)) }

func openCity(_ folder: URL) throws -> TransitSchedule {
  let decoder = JSONDecoder()
  return try TransitSchedule(
    atlas: decoder.decode(TransitAtlas.self, from: Data(contentsOf: folder.appendingPathComponent("atlas.json"))),
    trips: decoder.decode(TransitTrips.self, from: Data(contentsOf: folder.appendingPathComponent("trips.json"))))
}

/// Asks the app the same questions. For the boards and for the journeys: what was compared, and
/// the first answer that is not the web's.
func differences(_ schedule: TransitSchedule, from file: URL) throws -> [(name: String, problem: String?)] {
  let web = try JSONDecoder().decode(WebAnswers.self, from: Data(contentsOf: file))
  func minute(_ date: Date) -> Int { Int(date.timeIntervalSince1970 / 60) }

  let board = web.boards.first { asked in
    let stop = schedule.stopsByID[asked.stop]!
    let lines = schedule.board(at: stop, after: date(asked.at)).map {
      WebAnswers.Board.Line(route: $0.route.id, headsign: $0.headsign, departures: $0.departures.map(minute), tomorrow: $0.isTomorrow)
    }
    return lines != asked.lines || schedule.isServed(stop) != asked.served
  }

  func answer(_ asked: WebAnswers.Journeys) -> [WebAnswers.Journeys.Found] {
    let drawn = asked.found.contains { $0.legs.contains { $0.path != nil } }
    return schedule.journeys(from: schedule.stopsByID[asked.from]!, to: schedule.stopsByID[asked.to]!, after: date(asked.at)).map { journey in
      WebAnswers.Journeys.Found(arrive: minute(journey.arrival), legs: journey.legs.map { leg in
        switch leg {
        case .walk(let walk): .init(from: walk.from.id, to: walk.to.id, minutes: walk.minutes, meters: walk.meters)
        case .ride(let ride):
          .init(from: ride.from.id, to: ride.to.id, route: ride.route.id, headsign: ride.headsign,
                depart: minute(ride.departure), arrive: minute(ride.arrival), stops: ride.stopIDs,
                path: drawn ? schedule.path(of: ride).map { [$0.lon, $0.lat] } : nil)
        }
      })
    }
  }
  let journey = web.journeys.first { answer($0) != $0.found }

  return [
    ("\(web.boards.count) boards as on the web", board.map { "\($0)" }),
    ("\(web.journeys.count) journeys as on the web", journey.map { "web: \($0)\n    app: \(answer($0))" }),
  ]
}
