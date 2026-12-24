import Foundation

/// The same published GTFS representation used by the web atlas. No web runtime is needed.
public struct TransitCatalog: Codable, Sendable {
  /// When this publication was put together, always as 2026-12-23T21:23:46.845Z, so later ones compare greater.
  public let builtAt: String
  public let cities: [TransitCity]
}

public struct TransitCity: Codable, Hashable, Identifiable, Sendable {
  public let city: String
  public let name: String
  public let timezone: String
  public let updated: String
  public let start: String
  public let end: String
  public let attribution: String
  public let center: [Double] // longitude, latitude
  public let agencies: [TransitAgency]?
  /// Names the set of files a city was published as. See `TransitTrips.build`.
  public let build: String
  public var id: String { city }
}

public struct TransitAgency: Codable, Hashable, Identifiable, Sendable {
  public let id: String
  public let name: String
  public let attribution: String
  public let licenseUrl: String
}

public struct TransitStop: Codable, Hashable, Identifiable, Sendable {
  public let id: String
  public let code: String?
  public let name: String
  public let lat: Double
  public let lon: Double
  public let parent: String?
  public let kind: Int
  public let wheel: Int
  public let routes: [String]
  public let children: [String]?
  public let aliases: [String]?
  public let agencyId: String?

  /// The code printed on the pole, with the agency whose it is. It outlives the stop's id.
  public var pole: String? { code.flatMap { $0.isEmpty ? nil : "\(agencyId ?? "")|\($0)" } }

  /// A stop's own id, its platforms, and the station it belongs to.
  public var platformIDs: [String] { [id] + (children ?? []) + (parent.map { [$0] } ?? []) }

  /// Metres, as the crow flies.
  public func distance(latitude: Double, longitude: Double) -> Double {
    let radians = Double.pi / 180
    let a = pow(sin((latitude - lat) * radians / 2), 2)
      + cos(lat * radians) * cos(latitude * radians) * pow(sin((longitude - lon) * radians / 2), 2)
    return 6_371_000 * 2 * asin(sqrt(min(1, max(0, a))))
  }
}

public struct TransitRoute: Codable, Hashable, Identifiable, Sendable {
  public let id: String
  public let shortName: String
  public let longName: String
  public let type: Int
  public let color: String
  public let textColor: String
  public let agencyId: String
  public let dirs: [TransitDirection]
}

public struct TransitDirection: Codable, Hashable, Sendable {
  public let id: Int
  public let headsign: String
  public let line: String
  public let stops: [String]
}

/// A row of transfers.txt: what the agency says of a change from one stop to another.
public struct TransitTransfer: Codable, Sendable {
  public let from: String
  public let to: String
  /// 3 when the change cannot be made.
  public let type: Int
  /// The least time it takes. 0 when the agency gives none.
  public let sec: Int
}

public struct TransitAtlas: Codable, Sendable {
  public let meta: TransitCity
  public let stops: [TransitStop]
  public let routes: [TransitRoute]
  public let transfers: [TransitTransfer]?
}

public enum TransitDataError: LocalizedError {
  case invalidData, mismatched, unavailable, invalidCity
  public var errorDescription: String? {
    switch self {
    case .invalidData: "Les données reçues sont incomplètes. Réessayez plus tard."
    case .mismatched: "Une mise à jour des horaires est en cours de publication. Réessayez dans quelques minutes."
    case .unavailable: "Les horaires sont indisponibles. Vérifiez votre connexion et réessayez."
    case .invalidCity: "Cette ville n’est pas disponible."
    }
  }
}
