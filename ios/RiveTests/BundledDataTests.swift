import RiveKit
import XCTest

final class BundledDataTests: XCTestCase {
  func testEveryBundledCityOpens() async throws {
    let bundle = try XCTUnwrap(Bundle.main.resourceURL).appendingPathComponent("data")
    let nowhere = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    let repository = TransitRepository(bundledDirectory: bundle, cacheDirectory: nowhere)
    let cities = try await repository.catalog()
    XCTAssertFalse(cities.isEmpty)
    for city in cities {
      let loaded = try await repository.load(city: city.city)
      XCTAssertEqual(loaded.source, .bundled)
      let first = try XCTUnwrap(loaded.schedule.stops.first)
      XCTAssertFalse(loaded.schedule.search(first.name).isEmpty, city.name)
    }
  }

  func testOnlyWhatTheAppReadsIsBundled() throws {
    let bundle = try XCTUnwrap(Bundle.main.resourceURL).appendingPathComponent("data")
    let files = try FileManager.default.subpathsOfDirectory(atPath: bundle.path).filter { $0.hasSuffix(".json") }
    XCTAssertEqual(Set(files.map { ($0 as NSString).lastPathComponent }), ["index.json", "atlas.json", "trips.json"])
  }
}
