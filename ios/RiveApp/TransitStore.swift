import Foundation
import Observation
import RiveKit

@MainActor @Observable
final class TransitStore {
  private let defaults = UserDefaults.standard
  private let repository: TransitRepository
  var cities: [TransitCity] = []
  var cityID = "" {
    didSet {
      guard cityID != oldValue else { return }
      loaded = nil
      isLoading = true
      defaults.set(cityID, forKey: "rive.city")
    }
  }
  private(set) var loaded: LoadedTransit?
  private(set) var revision = UUID()
  private(set) var isLoading = false
  private(set) var isRefreshing = false
  var errorMessage: String?
  private(set) var favorites: FavoriteStops {
    didSet {
      guard favorites != oldValue else { return }
      defaults.set(favorites.poles, forKey: "rive.favoriteStops")
      defaults.removeObject(forKey: "rive.favorites")
    }
  }
  var schedule: TransitSchedule? { loaded?.schedule }

  init() {
    // Once a list, without the codes on the poles.
    let listed = Dictionary((defaults.stringArray(forKey: "rive.favorites") ?? []).map { ($0, "") }, uniquingKeysWith: { first, _ in first })
    favorites = FavoriteStops(poles: defaults.dictionary(forKey: "rive.favoriteStops") as? [String: String] ?? listed)
    repository = TransitRepository(
      bundledDirectory: Bundle.main.resourceURL!.appendingPathComponent("data"),
      cacheDirectory: URL.cachesDirectory.appendingPathComponent("RiveSchedules", isDirectory: true))
  }

  func start() async {
    guard cities.isEmpty else { return }
    do {
      cities = try await repository.catalog()
      let saved = defaults.string(forKey: "rive.city") ?? "quebec"
      cityID = cities.contains(where: { $0.city == saved }) ? saved : (cities.first?.city ?? "")
    } catch { errorMessage = "Impossible d’ouvrir les horaires inclus dans Rive. \(error.localizedDescription)" }
  }

  func loadCity() async {
    let requested = cityID
    guard !requested.isEmpty else { return }
    loaded = nil
    errorMessage = nil
    isLoading = true
    isRefreshing = false
    defer { if cityID == requested { isLoading = false } }
    do {
      let value = try await repository.load(city: requested)
      guard cityID == requested, !Task.isCancelled else { return }
      show(value)
    } catch {
      guard cityID == requested, !Task.isCancelled else { return }
      errorMessage = error.localizedDescription
    }
  }

  func refresh() async {
    let requested = cityID
    guard !requested.isEmpty, !isRefreshing else { return }
    isRefreshing = true
    errorMessage = nil
    defer { if cityID == requested { isRefreshing = false } }
    do {
      let value = try await repository.refresh(city: requested)
      guard cityID == requested, !Task.isCancelled else { return }
      show(value)
    } catch {
      guard cityID == requested, !Task.isCancelled else { return }
      errorMessage = loaded == nil ? error.localizedDescription
        : "Mise à jour impossible. Les horaires téléchargés restent accessibles."
    }
  }

  private func show(_ value: LoadedTransit) {
    loaded = value
    revision = UUID()
    favorites.renumber(cityID, by: value.schedule)
  }

  /// The stop as today's schedule knows it: a screen can stay open through a change of season.
  func current(_ stop: TransitStop) -> TransitStop { schedule?.again(stop.id, pole: stop.pole) ?? stop }

  func isFavorite(_ stop: TransitStop) -> Bool { favorites.contains(stop, in: cityID) }

  func toggleFavorite(_ stop: TransitStop) { favorites.toggle(stop, in: cityID) }

  func clearPersonalData() {
    favorites = FavoriteStops()
    defaults.removeObject(forKey: "rive.favoriteStops")
    defaults.removeObject(forKey: "rive.favorites")
    defaults.removeObject(forKey: "rive.city")
  }
}
