import MapKit
import RiveKit
import SwiftUI

extension TransitStop {
  var coordinate: CLLocationCoordinate2D { CLLocationCoordinate2D(latitude: lat, longitude: lon) }
}

extension Color {
  init(routeHex: String) {
    let cleaned = routeHex.trimmingCharacters(in: CharacterSet.alphanumerics.inverted)
    let number = UInt64(cleaned, radix: 16) ?? 0x176963
    self.init(.sRGB, red: Double((number >> 16) & 255) / 255,
              green: Double((number >> 8) & 255) / 255, blue: Double(number & 255) / 255, opacity: 1)
  }
}

struct RouteBadge: View {
  let route: TransitRoute
  var body: some View {
    Text(route.shortName).font(.subheadline.weight(.bold).monospacedDigit())
      .padding(.horizontal, 9).padding(.vertical, 5)
      .foregroundStyle(Color(routeHex: route.textColor))
      .background(Color(routeHex: route.color), in: RoundedRectangle(cornerRadius: 7))
      .accessibilityLabel("Ligne \(route.shortName)")
  }
}

struct StopRow: View {
  let stop: TransitStop
  let schedule: TransitSchedule

  /// Each line once: an agency can publish one line as several routes.
  private var lines: [String] {
    var seen = Set<String>()
    return stop.routes.compactMap { schedule.routesByID[$0]?.shortName }.filter { seen.insert($0).inserted }
  }

  var body: some View {
    HStack(spacing: 12) {
      Image(systemName: stop.kind == 1 ? "tram.fill" : "bus.fill")
        .font(.title3).foregroundStyle(.tint).frame(width: 30)
        .accessibilityHidden(true)
      VStack(alignment: .leading, spacing: 5) {
        Text(stop.name).font(.body.weight(.medium))
        Text(lines.joined(separator: " · "))
          .font(.caption).foregroundStyle(.secondary).lineLimit(2)
      }
      Spacer(minLength: 4)
      if let code = stop.code, !code.isEmpty {
        Text(code).font(.caption.monospacedDigit()).foregroundStyle(.secondary)
      }
    }
    .padding(.vertical, 4)
    .contentShape(Rectangle())
    .accessibilityElement(children: .combine)
  }
}

struct CityPicker: View {
  @Environment(TransitStore.self) private var store
  var body: some View {
    @Bindable var store = store
    Picker("Ville", selection: $store.cityID) {
      ForEach(store.cities) { city in Text(city.name).tag(city.city) }
    }
    .accessibilityIdentifier("cityPicker")
  }
}

/// What went wrong with the schedules, and what the agencies have not published for the day asked
/// about: those that serve `stop`, or the whole city's.
struct DataStatusView: View {
  let moment: Date
  var stop: TransitStop?
  @Environment(TransitStore.self) private var store
  var body: some View {
    if let error = store.errorMessage {
      Label(error, systemImage: "exclamationmark.triangle")
        .font(.footnote).foregroundStyle(.secondary)
    }
    ForEach(store.schedule?.missingSchedules(on: moment, at: stop) ?? [], id: \.self) { sentence in
      Label(sentence, systemImage: "calendar.badge.exclamationmark")
        .font(.footnote).foregroundStyle(.orange)
    }
  }
}

struct ScheduleUnavailableView: View {
  @Environment(TransitStore.self) private var store
  var body: some View {
    if store.isLoading {
      ProgressView("Chargement des horaires…").frame(maxWidth: .infinity, maxHeight: .infinity)
    } else {
      ContentUnavailableView {
        Label("Horaires indisponibles", systemImage: "bus")
      } description: {
        Text(store.errorMessage ?? "Choisissez une ville pour commencer.")
      } actions: {
        Button("Réessayer") { Task { await store.start(); await store.loadCity() } }
      }
    }
  }
}
