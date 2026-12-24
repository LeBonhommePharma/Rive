import Foundation
import XCTest
@testable import RiveKit

/// Which of the bundled, downloaded and published schedules the app reads.
final class TransitRepositoryTests: XCTestCase {
  private var folder = URL(fileURLWithPath: "/")

  override func setUpWithError() throws {
    folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    Server.files = [:]
    Server.asked = []
  }

  override func tearDown() { try? FileManager.default.removeItem(at: folder) }

  /// The three files of a publication. `tripsBuild` differs when it was read halfway through a change.
  private func publication(builtAt: String, build: String, tripsBuild: String? = nil) throws -> [String: Data] {
    var meta: [String: Any] = [:]
    let atlas = try Fixture.data("atlas.json") {
      meta = $0["meta"] as! [String: Any]
      meta["build"] = build
      $0["meta"] = meta
    }
    return [
      "index.json": try JSONSerialization.data(withJSONObject: ["builtAt": builtAt, "cities": [meta]]),
      "ville/atlas.json": atlas,
      "ville/trips.json": try Fixture.data("trips.json") { $0["build"] = tripsBuild ?? build },
    ]
  }

  /// An app that came with `files`. Every version of it finds the same downloads.
  private func app(with files: [String: Data]) throws -> TransitRepository {
    let bundle = folder.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: bundle.appendingPathComponent("ville"), withIntermediateDirectories: true)
    for (name, data) in files { try data.write(to: bundle.appendingPathComponent(name)) }
    let configuration = URLSessionConfiguration.ephemeral
    configuration.protocolClasses = [Server.self]
    return TransitRepository(bundledDirectory: bundle, cacheDirectory: folder.appendingPathComponent("downloads"),
                             baseURL: URL(string: "https://rive.test/data/")!, session: URLSession(configuration: configuration))
  }

  private let autumn = "2026-10-01T06:00:00.000Z"
  private let winter = "2026-12-23T21:23:46.845Z"
  private let spring = "2027-03-20T06:00:00.000Z"

  func testADownloadIsReadUntilTheAppBringsSomethingNewer() async throws {
    let app = try app(with: publication(builtAt: autumn, build: "a"))
    let first = try await app.load(city: "ville")
    XCTAssertEqual(first.source, .bundled)

    Server.files = try publication(builtAt: winter, build: "b")
    let refreshed = try await app.refresh(city: "ville")
    XCTAssertEqual(refreshed.source, .network)
    XCTAssertEqual(refreshed.schedule.atlas.meta.build, "b")
    let next = try await app.load(city: "ville")
    XCTAssertEqual(next.source, .cached)
    XCTAssertEqual(next.schedule.atlas.meta.build, "b")

    let updated = try await self.app(with: publication(builtAt: spring, build: "c")).load(city: "ville")
    XCTAssertEqual(updated.source, .bundled)
    XCTAssertEqual(updated.schedule.atlas.meta.build, "c")
  }

  func testNothingIsDownloadedWhenTheServerHasNothingNewer() async throws {
    let app = try app(with: publication(builtAt: winter, build: "b"))
    for (builtAt, build) in [(winter, "b"), (autumn, "a")] {
      Server.files = try publication(builtAt: builtAt, build: build)
      Server.asked = []
      let kept = try await app.refresh(city: "ville")
      XCTAssertEqual(kept.schedule.atlas.meta.build, "b")
      XCTAssertEqual(Server.asked, ["index.json"])
    }
  }

  func testFilesOfTwoBuildsAreNeverReadTogether() async throws {
    let app = try app(with: publication(builtAt: autumn, build: "a"))
    Server.files = try publication(builtAt: winter, build: "b")
    _ = try await app.refresh(city: "ville")

    Server.files = try publication(builtAt: spring, build: "c", tripsBuild: "b")
    await assertFails(.mismatched) { try await app.refresh(city: "ville") }
    Server.files = try publication(builtAt: spring, build: "c")
    Server.files["index.json"] = try publication(builtAt: spring, build: "d")["index.json"]
    await assertFails(.mismatched) { try await app.refresh(city: "ville") }

    let kept = try await app.load(city: "ville")
    XCTAssertEqual(kept.source, .cached)
    XCTAssertEqual(kept.schedule.atlas.meta.build, "b")
  }

  func testAFailedRefreshKeepsTheDownload() async throws {
    let app = try app(with: publication(builtAt: autumn, build: "a"))
    Server.files = try publication(builtAt: winter, build: "b")
    _ = try await app.refresh(city: "ville")

    Server.files = try publication(builtAt: spring, build: "c")
    Server.files["ville/trips.json"] = nil
    await assertFails(.unavailable) { try await app.refresh(city: "ville") }
    let kept = try await app.load(city: "ville")
    XCTAssertEqual(kept.schedule.atlas.meta.build, "b")

    try Data("incomplete JSON".utf8).write(to: folder.appendingPathComponent("downloads/ville/ville/trips.json"))
    let recovered = try await app.load(city: "ville")
    XCTAssertEqual(recovered.source, .bundled)
  }

  func testAPathIsNotACity() async throws {
    let app = try app(with: publication(builtAt: autumn, build: "a"))
    await assertFails(.invalidCity) { try await app.load(city: "../ville") }
  }

  private func assertFails(_ expected: TransitDataError, _ work: () async throws -> LoadedTransit, line: UInt = #line) async {
    do {
      _ = try await work()
      XCTFail("should have failed", line: line)
    } catch { XCTAssertEqual(error as? TransitDataError, expected, line: line) }
  }
}

/// Answers for the published site, from `files`. What it does not hold is a 404.
private final class Server: URLProtocol, @unchecked Sendable {
  nonisolated(unsafe) static var files: [String: Data] = [:]
  nonisolated(unsafe) static var asked: [String] = []

  override class func canInit(with request: URLRequest) -> Bool { true }
  override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
  override func stopLoading() {}
  override func startLoading() {
    let name = request.url!.path.replacingOccurrences(of: "/data/", with: "")
    Self.asked.append(name)
    let status = Self.files[name] == nil ? 404 : 200
    client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: nil)!,
                        cacheStoragePolicy: .notAllowed)
    client?.urlProtocol(self, didLoad: Self.files[name] ?? Data())
    client?.urlProtocolDidFinishLoading(self)
  }
}
