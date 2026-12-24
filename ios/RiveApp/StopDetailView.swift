import MapKit
import RiveKit
import SwiftUI

struct StopDetailView: View {
  let opened: TransitStop
  @Environment(TransitStore.self) private var store
  @State private var selectedDate = Date()
  @State private var useNow = true

  init(stop: TransitStop) { opened = stop }

  private var stop: TransitStop { store.current(opened) }

  var body: some View {
    TimelineView(.everyMinute) { context in
      let asked = useNow ? context.date : selectedDate
      List {
        Section {
          Text(stop.name).font(.title2.bold())
          if let code = stop.code { Text("Arrêt \(code)").foregroundStyle(.secondary) }
          Button { store.toggleFavorite(stop) } label: {
            Label(store.isFavorite(stop) ? "Retirer des favoris" : "Ajouter aux favoris",
                  systemImage: store.isFavorite(stop) ? "star.fill" : "star")
          }
          .accessibilityIdentifier("favoriteButton")
          Button("Marcher vers cet arrêt", systemImage: "figure.walk") {
            let item = MKMapItem(placemark: MKPlacemark(coordinate: stop.coordinate))
            item.name = stop.name
            item.openInMaps(launchOptions: [MKLaunchOptionsDirectionsModeKey: MKLaunchOptionsDirectionsModeWalking])
          }
        }
        Section {
          Toggle("À partir de maintenant", isOn: $useNow)
            .onChange(of: useNow) { _, now in if !now { selectedDate = .now } }
          if !useNow {
            DatePicker("Départ", selection: $selectedDate, displayedComponents: [.date, .hourAndMinute])
              .environment(\.timeZone, store.schedule?.timeZone ?? .current)
          }
          DataStatusView(moment: asked, stop: stop)
        } footer: { Text("Heures locales du réseau. Horaires planifiés, sans suivi des véhicules en temps réel.") }
        if let schedule = store.schedule {
          let lines = schedule.board(at: stop, after: asked)
          Section("Prochains départs") {
            if lines.isEmpty {
              ContentUnavailableView("Aucun départ publié", systemImage: "calendar.badge.clock",
                description: Text(schedule.isServed(stop)
                  ? "Aucun passage n’est publié à cet arrêt d’ici la fin de la journée. Essayez une autre heure ou une autre date."
                  : "Aucune ligne publiée ne s’arrête ici."))
            }
            ForEach(lines) { line in
              HStack(alignment: .top, spacing: 12) {
                RouteBadge(route: line.route)
                VStack(alignment: .leading, spacing: 4) {
                  Text(line.headsign).font(.subheadline)
                  Text(line.route.agencyId).font(.caption).foregroundStyle(.secondary)
                  if line.departures.count > 1 {
                    Text(line.departures.dropFirst().map(schedule.clockText).joined(separator: "  "))
                      .font(.caption.monospacedDigit()).foregroundStyle(.secondary)
                  }
                }
                Spacer(minLength: 5)
                VStack(alignment: .trailing, spacing: 4) {
                  Text(schedule.clockText(line.departures[0])).font(.headline.monospacedDigit())
                  if useNow && !line.isTomorrow {
                    Text("\(minutes(from: asked, to: line.departures[0])) min")
                      .font(.caption.monospacedDigit()).foregroundStyle(.secondary)
                  } else if let day = schedule.dayLabel(line.departures[0], asked: asked, now: context.date) {
                    Text(day).font(.caption).foregroundStyle(.secondary)
                  }
                }
              }
              .accessibilityElement(children: .combine)
            }
          }
        }
      }
    }
    .navigationTitle("Départs")
    .navigationBarTitleDisplayMode(.inline)
  }

  /// Departures are whole minutes, so the minute under way is not waited for.
  private func minutes(from now: Date, to departure: Date) -> Int {
    max(0, Int((departure.timeIntervalSince(now) / 60).rounded(.up)))
  }
}

struct FavoritesView: View {
  @Environment(TransitStore.self) private var store
  var body: some View {
    Group {
      if let schedule = store.schedule {
        let stops = schedule.stops.filter { store.isFavorite($0) }
          .sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
        if stops.isEmpty {
          ContentUnavailableView("Vos arrêts, à portée de main", systemImage: "star",
            description: Text("Ouvrez un arrêt dans Explorer et ajoutez-le aux favoris. Ils restent sur cet appareil."))
        } else {
          List(stops) { stop in
            NavigationLink(value: stop) { StopRow(stop: stop, schedule: schedule) }
              .accessibilityIdentifier("stop-\(stop.id)")
              .swipeActions { Button("Retirer", role: .destructive) { store.toggleFavorite(stop) } }
          }
        }
      } else { ScheduleUnavailableView() }
    }
    // By value: the open stop stays open when its star, and so its row in the list, is taken away.
    .navigationDestination(for: TransitStop.self) { StopDetailView(stop: $0) }
    .navigationTitle("Favoris")
    .toolbar { ToolbarItem(placement: .topBarTrailing) { CityPicker() } }
  }
}
