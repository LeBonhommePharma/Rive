import Foundation

public enum TransitDataSource: String, Sendable {
  case bundled, cached, network
}

public struct LoadedTransit: Sendable {
  public let schedule: TransitSchedule
  public let source: TransitDataSource
  let builtAt: String
}

/// All JSON decoding and disk I/O happen off the UI actor.
///
/// The app's bundle, a city's download and the server hold the same three files: index.json, which
/// says when they were put together, and the city's atlas.json and trips.json. All three name the
/// build they belong to, so a set that got mixed up on the way is never read.
public actor TransitRepository {
  private static let files = ["atlas.json", "trips.json"]

  private let bundledDirectory: URL
  private let cacheDirectory: URL
  private let baseURL: URL
  private let session: URLSession

  /// `baseURL` is the published copy of `public/data/`. `scripts/publish-transit.mjs` composes it
  /// under `/transit/data/` on thebonhomme.com (see DEPLOY.md); nothing publishes a `/rive/` route.
  public init(bundledDirectory: URL, cacheDirectory: URL,
              baseURL: URL = URL(string: "https://thebonhomme.com/transit/data/")!,
              session: URLSession = .shared) {
    self.bundledDirectory = bundledDirectory
    self.cacheDirectory = cacheDirectory
    self.baseURL = baseURL
    self.session = session
  }

  public func catalog() throws -> [TransitCity] { try index(in: bundledDirectory).cities }

  /// The later of the last download and what the app came with: an update of the app can bring
  /// newer schedules than the ones downloaded before it.
  public func load(city: String) throws -> LoadedTransit {
    try validateCity(city)
    let download = cacheDirectory.appendingPathComponent(city)
    if let builtAt = try? index(in: download).builtAt, try builtAt > index(in: bundledDirectory).builtAt,
      let cached = try? read(city, from: download, source: .cached) {
      return cached
    }
    return try read(city, from: bundledDirectory, source: .bundled)
  }

  /// Downloads a city's schedules, unless the ones here are as recent as the server's.
  public func refresh(city: String) async throws -> LoadedTransit {
    let held = try load(city: city)
    let indexData = try await fetch("index.json")
    guard try JSONDecoder().decode(TransitCatalog.self, from: indexData).builtAt > held.builtAt else { return held }

    let manager = FileManager.default
    try manager.createDirectory(at: cacheDirectory, withIntermediateDirectories: true)
    let incoming = cacheDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? manager.removeItem(at: incoming) }
    try manager.createDirectory(at: incoming.appendingPathComponent(city), withIntermediateDirectories: true)
    try indexData.write(to: incoming.appendingPathComponent("index.json"))
    for file in Self.files {
      try await fetch("\(city)/\(file)").write(to: incoming.appendingPathComponent("\(city)/\(file)"))
    }
    let loaded = try read(city, from: incoming, source: .network)
    try Task.checkCancellation()
    // Only a whole set that reads well takes the place of the last one.
    let download = cacheDirectory.appendingPathComponent(city)
    try? manager.removeItem(at: download)
    try manager.moveItem(at: incoming, to: download)
    return loaded
  }

  private func fetch(_ path: String) async throws -> Data {
    var request = URLRequest(url: baseURL.appendingPathComponent(path))
    request.timeoutInterval = 45
    request.cachePolicy = .reloadIgnoringLocalCacheData
    let (data, response) = try await session.data(for: request)
    guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw TransitDataError.unavailable }
    return data
  }

  private func index(in directory: URL) throws -> TransitCatalog {
    try JSONDecoder().decode(TransitCatalog.self, from: Data(contentsOf: directory.appendingPathComponent("index.json")))
  }

  private func read(_ city: String, from directory: URL, source: TransitDataSource) throws -> LoadedTransit {
    let decoder = JSONDecoder()
    let index = try index(in: directory)
    let folder = directory.appendingPathComponent(city)
    let atlas = try decoder.decode(TransitAtlas.self, from: Data(contentsOf: folder.appendingPathComponent("atlas.json")))
    let trips = try decoder.decode(TransitTrips.self, from: Data(contentsOf: folder.appendingPathComponent("trips.json")))
    guard atlas.meta.city == city else { throw TransitDataError.invalidData }
    guard index.cities.first(where: { $0.city == city })?.build == atlas.meta.build else { throw TransitDataError.mismatched }
    return LoadedTransit(schedule: try TransitSchedule(atlas: atlas, trips: trips), source: source, builtAt: index.builtAt)
  }

  private func validateCity(_ city: String) throws {
    guard try catalog().contains(where: { $0.city == city }) else { throw TransitDataError.invalidCity }
  }
}
