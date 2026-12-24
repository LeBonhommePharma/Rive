import Foundation
import XCTest
@testable import RiveKit

/// The rules of a board and of a journey, each on the small city of scripts/swift-fixture.mjs.
/// `RiveKitCheck` compares every answer on that city, and on the shipped ones, with the web page's.
final class TransitScheduleTests: XCTestCase {
  private let schedule = try! Fixture.schedule()

  private func date(_ value: String) -> Date { ISO8601DateFormatter().date(from: value)! }
  private func stop(_ id: String) -> TransitStop { schedule.stopsByID[id]! }
  private func times(_ line: TransitBoardLine?) -> [String] { line?.departures.map(schedule.clockText) ?? [] }

  private func line(_ route: String, _ headsign: String? = nil, at id: String, _ moment: String) -> TransitBoardLine? {
    schedule.board(at: stop(id), after: date(moment)).first { $0.route.id == route && (headsign == nil || $0.headsign == headsign) }
  }

  func testAStopIsKnownAgainByTheCodeOnItsPole() {
    XCTAssertEqual(schedule.again("w1", pole: stop("w2").pole)?.id, "w1", "a number it still has")
    XCTAssertEqual(schedule.again("autumn:w1", pole: "AAA|W1")?.id, "w1")
    XCTAssertNil(schedule.again("autumn:w1", pole: "BBB|W1"), "another agency's pole")
    XCTAssertNil(schedule.again("autumn:w1", pole: nil))
  }

  func testFavoritesFollowTheirStopsIntoANewSeason() {
    var kept = FavoriteStops(poles: ["ville|autumn:w1": "AAA|W1", "ville|w2": "", "ville|gone": "AAA|gone", "ailleurs|w1": ""])
    kept.renumber("ville", by: schedule)
    XCTAssertEqual(kept.poles, ["ville|w1": "AAA|W1", "ville|w2": "AAA|W2", "ville|gone": "AAA|gone", "ailleurs|w1": ""])
    XCTAssertTrue(kept.contains(stop("w1"), in: "ville"))
    kept.toggle(stop("w1"), in: "ville")
    XCTAssertFalse(kept.contains(stop("w1"), in: "ville"))
    kept.toggle(stop("w1"), in: "ville")
    XCTAssertEqual(kept.poles["ville|w1"], "AAA|W1")
  }

  func testABusToTheGarageIsNotALine() {
    XCTAssertTrue(stop("w1").routes.contains("HLP"), "the agency lists it")
    XCTAssertEqual(schedule.lineNames(at: stop("w1")), ["1", "1x", "N", "Ns"])
  }

  func testEveryLineIsOnTheBoardHoweverManyThereAre() {
    let lines = schedule.board(at: stop("hub"), after: date("2026-10-14T18:58:00Z")).filter { $0.headsign.hasPrefix("Scolaire") }
    XCTAssertEqual(lines.count, 45)
  }

  func testEachDestinationOfADirectionHasItsLine() {
    XCTAssertEqual(times(line("1", "Est", at: "w1", "2026-10-14T13:59:00Z")).prefix(2), ["10:00", "10:30"])
    XCTAssertEqual(times(line("1", "Centre", at: "w1", "2026-10-14T13:59:00Z")).prefix(2), ["10:15", "11:15"])
  }

  func testAStationShowsAllItsPlatforms() {
    let lines = schedule.board(at: stop("hub"), after: date("2026-10-14T14:00:00Z")).map(\.route.id)
    XCTAssertTrue(Set(["1", "2", "3"]).isSubset(of: lines))
  }

  func testADepartureStaysForItsWholeMinute() {
    XCTAssertEqual(times(line("1", "Est", at: "w1", "2026-10-14T14:00:59Z")).first, "10:00")
    XCTAssertEqual(times(line("1", "Est", at: "w1", "2026-10-14T14:01:00Z")).first, "10:30")
  }

  func testNothingLeavesWhereNobodyMayBoard() {
    XCTAssertNil(line("1", at: "e2", "2026-10-14T14:00:00Z"), "the last stop of the line")
    XCTAssertNil(line("1x", at: "hub-a", "2026-10-14T10:30:00Z"), "a stop only to get off")
    XCTAssertNotNil(line("1x", at: "w1", "2026-10-14T10:30:00Z"))
  }

  func testTomorrowIsToldOfALineThatRanOutToday() {
    let monday = line("2", at: "hub-b", "2026-10-13T02:40:00Z")
    XCTAssertEqual(monday?.isTomorrow, true)
    XCTAssertEqual(monday?.departures, [date("2026-10-13T10:05:00Z")])
    XCTAssertNil(line("2", at: "hub-b", "2026-10-17T02:40:00Z"), "Friday night: it does not run on Saturday")
    XCTAssertNil(line("2", at: "hub-b", "2026-10-12T02:40:00Z"), "Sunday night: it did not run that day")
  }

  func testHolidayRunsOnSundayService() {
    XCTAssertNil(line("2", at: "hub-b", "2026-12-25T17:00:00Z"))
    XCTAssertEqual(times(line("1", "Est", at: "w1", "2026-12-25T17:00:00Z")).first, "12:00")
  }

  func testAfterMidnightIsStillLastNightsService() {
    XCTAssertEqual(line("N", at: "w1", "2026-10-15T04:20:00Z")?.departures.first, date("2026-10-15T04:30:00Z"))
    // The first evening of the calendar has no evening before it.
    XCTAssertEqual(line("N", at: "w1", "2026-10-01T04:20:00Z")?.departures.first, date("2026-10-01T05:30:00Z"))
  }

  func testABoardEndsBeforeTheSameTimeTomorrow() {
    XCTAssertEqual(times(line("N", at: "w1", "2026-10-19T04:30:00Z")), ["00:30", "01:30", "02:30", "03:30", "23:55"])
    XCTAssertEqual(times(line("N", at: "w1", "2026-10-19T04:31:00Z")), ["01:30", "02:30", "03:30", "23:55", "00:30"])
    let weeknight = line("Ns", at: "w1", "2026-10-19T04:30:00Z")
    XCTAssertEqual(weeknight?.isTomorrow, true, "today's one is at 25:00")
    XCTAssertEqual(weeknight?.departures, [date("2026-10-20T05:00:00Z")])
  }

  func testADayCountsFromNoonMinusTwelveHoursWhenTheClocksChange() {
    func origin(_ stamp: String) -> Date { schedule.date(schedule.origin(of: TransitSchedule.day(stamp: stamp)!)) }
    XCTAssertEqual(origin("20270313"), date("2027-03-13T05:00:00Z"))
    XCTAssertEqual(origin("20270314"), date("2027-03-14T04:00:00Z"))
    XCTAssertEqual(origin("20270315"), date("2027-03-15T04:00:00Z"))
    XCTAssertEqual(origin("20261101"), date("2026-11-01T05:00:00Z"))
    XCTAssertEqual(origin("20261102"), date("2026-11-02T05:00:00Z"))
  }

  func testAChangeTakesWhatTheAgencySays() throws {
    let journey = try XCTUnwrap(schedule.journeys(from: stop("w1"), to: stop("n2"), after: date("2026-10-14T13:59:00Z")).first)
    guard journey.legs.count == 3, case .walk(let change) = journey.legs[1] else { return XCTFail("\(journey.legs)") }
    XCTAssertEqual([change.from.id, change.to.id], ["hub-a", "hub-b"])
    XCTAssertEqual(change.minutes, 5, "270 seconds")
    XCTAssertGreaterThanOrEqual(journey.rides[1].departure.timeIntervalSince(journey.rides[0].arrival), 270)
  }

  func testAChangeCanBeAQuarterOfAnHourOnFoot() throws {
    let journey = try XCTUnwrap(schedule.journeys(from: stop("hub"), to: stop("r2"), after: date("2026-10-14T13:59:00Z")).first)
    guard journey.legs.count == 3, case .walk(let change) = journey.legs[1] else { return XCTFail("\(journey.legs)") }
    XCTAssertEqual([change.from.id, change.to.id], ["s2", "r1"])
    XCTAssertEqual(change.minutes, 15)
  }

  func testTheBusThatOvertakesIsTaken() throws {
    func ride(_ from: String, _ to: String, _ moment: String) throws -> [String] {
      let journey = try XCTUnwrap(schedule.journeys(from: stop(from), to: stop(to), after: date(moment)).first)
      return [journey.rides[0].departure, journey.rides[0].arrival].map(schedule.clockText)
    }
    XCTAssertEqual(try ride("q1", "q3", "2026-10-14T13:59:00Z"), ["10:05", "10:20"], "the 10:00 arrives at 10:40")
    XCTAssertEqual(try ride("q1", "q2", "2026-10-14T18:58:00Z"), ["15:05", "15:13"], "the 15:00 arrives at 15:20")
    XCTAssertEqual(try ride("q1", "q3", "2026-10-14T18:58:00Z"), ["15:00", "15:40"], "the 15:05 waits at q2")
  }

  func testAChangeTheAgencyRulesOutIsNeverMade() {
    for hour in 10..<22 {
      for journey in schedule.journeys(from: stop("w1"), to: stop("s2"), after: date("2026-10-14T\(hour):00:00Z")) {
        for (ride, next) in zip(journey.rides, journey.rides.dropFirst()) {
          XCTAssertFalse(ride.to.id == "hub-a" && next.from.id == "hub-c")
        }
      }
    }
  }

  func testTheWalkComesBeforeTheFirstBus() throws {
    let journey = try XCTUnwrap(schedule.journeys(from: stop("hub-a"), to: stop("s1"), after: date("2026-10-14T13:59:00Z")).first)
    XCTAssertEqual(journey.departure, journey.rides[0].departure.addingTimeInterval(-60))
    XCTAssertGreaterThanOrEqual(journey.departure, date("2026-10-14T13:59:00Z"))
  }

  func testALoopIsDrawnFromWhereTheBusIsThen() throws {
    let journeys = schedule.journeys(from: stop("w1"), to: stop("s2"), after: date("2026-10-14T13:59:00Z"))
    let loop = try XCTUnwrap(journeys.first?.rides.first { $0.route.id == "L" })
    XCTAssertEqual(loop.stopIDs, ["w2", "hub-a", "s1"])
    let path = schedule.path(of: loop)
    XCTAssertFalse(path.contains { $0.lat > 46.801 }, "it has been to n1 already")
    XCTAssertEqual(path.first, TransitPoint(lat: 46.8, lon: -71.23), "the stop, ten metres from the drawing")
    XCTAssertEqual(path.last, TransitPoint(lat: 46.77, lon: -71.2), "the drawing, which reaches the stop")
  }

  func testARideIsDrawnByTheRoadTheBusTakesThatTime() throws {
    func top(_ moment: String) throws -> Double {
      let journey = try XCTUnwrap(schedule.journeys(from: stop("x1"), to: stop("x2"), after: date(moment)).first)
      return try XCTUnwrap(schedule.path(of: journey.rides[0]).map(\.lat).max())
    }
    XCTAssertEqual(try top("2026-10-14T13:59:00Z"), 46.71, "out by the north")
    XCTAssertEqual(try top("2026-10-14T14:10:00Z"), 46.7, "and again by the south")
  }

  func testNoJourneyFromAStationToItself() {
    XCTAssertTrue(schedule.journeys(from: stop("hub"), to: stop("hub-b"), after: date("2026-10-14T14:00:00Z")).isEmpty)
  }

  func testSearchIgnoresAccentsAndPutsTheStopNumberFirst() {
    XCTAssertEqual(schedule.search("ARRET lonely").map(\.id), ["lonely"])
    XCTAssertEqual(schedule.search(" n2 ").map(\.id), ["n2", "n2-far"])
    XCTAssertTrue(schedule.search("   ").isEmpty)
    XCTAssertTrue(schedule.search("does not exist").isEmpty)
  }

  func testRunsInBothSpellings() throws {
    XCTAssertEqual(try TransitRun("02z").leave, [0, 2, 37])
    XCTAssertEqual(try TransitRun("0,40,3").leave, [0, 40, 43])
    XCTAssertEqual(try TransitRun("023|010").arrive, [0, 1, 5])
    for text in ["0-3", "0,,3", "02|1", "02|01|1"] { XCTAssertThrowsError(try TransitRun(text), text) }
  }

  func testFilesThatDoNotFitTogetherAreRefused() throws {
    func open(_ change: (inout [String: Any]) -> Void) throws { _ = try Fixture.schedule(changingTrips: change) }
    XCTAssertNoThrow(try open { _ in })
    XCTAssertThrowsError(try open { $0["build"] = "autre" }) { XCTAssertEqual($0 as? TransitDataError, .mismatched) }
    XCTAssertThrowsError(try open { $0["v"] = 2 })
    XCTAssertThrowsError(try open { $0["services"] = [["week", "1"]] }, "trips of services that are not there")
    XCTAssertThrowsError(try open { $0["stops"] = ["w1", "w2"] }, "patterns through stops that are not there")
    XCTAssertThrowsError(try open { $0["routes"] = [] }, "a line that is nowhere")
  }
}

/// native/RiveKit/Fixtures, as it is or with something changed.
enum Fixture {
  static let folder = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
    .deletingLastPathComponent().appendingPathComponent("Fixtures")

  static func data(_ name: String, _ change: (inout [String: Any]) -> Void = { _ in }) throws -> Data {
    var file = try JSONSerialization.jsonObject(with: Data(contentsOf: folder.appendingPathComponent(name))) as! [String: Any]
    change(&file)
    return try JSONSerialization.data(withJSONObject: file)
  }

  static func schedule(changingTrips change: (inout [String: Any]) -> Void = { _ in }) throws -> TransitSchedule {
    try TransitSchedule(atlas: JSONDecoder().decode(TransitAtlas.self, from: data("atlas.json")),
                        trips: JSONDecoder().decode(TransitTrips.self, from: data("trips.json", change)))
  }
}
