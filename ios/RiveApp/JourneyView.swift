import MapKit
import RiveKit
import SwiftUI

private enum JourneyEndpoint: String, Identifiable {
  case origin, destination
  var id: String { rawValue }
}

/// Two stops, and the minute asked about when it is not the one on the clock.
private struct Trip: Hashable {
  let origin: TransitStop
  let destination: TransitStop
  let chosenTime: Date?
  let revision: UUID
}

/// The same trip has another answer every minute.
private struct Question: Hashable {
  let trip: Trip?
  let moment: Date
}

struct JourneyView: View {
  @Environment(TransitStore.self) private var store
  @State private var origin: TransitStop?
  @State private var destination: TransitStop?
  @State private var useNow = true
  @State private var chosenTime = Date()
  @State private var picking: JourneyEndpoint?
  @State private var answer: (trip: Trip, journeys: [TransitJourney])?

  private var trip: Trip? {
    guard let origin, let destination else { return nil }
    return Trip(origin: store.current(origin), destination: store.current(destination), chosenTime: useNow ? nil : chosenTime, revision: store.revision)
  }

  var body: some View {
    Group {
      if let schedule = store.schedule {
        TimelineView(.everyMinute) { context in
          let asked = useNow ? context.date : chosenTime
          List {
            Section {
              endpointButton("De", stop: origin, endpoint: .origin)
              endpointButton("Vers", stop: destination, endpoint: .destination)
              if origin != nil, destination != nil {
                Button("Inverser", systemImage: "arrow.up.arrow.down") { swap(&origin, &destination) }
              }
              Toggle("Partir maintenant", isOn: $useNow)
                .onChange(of: useNow) { _, now in if !now { chosenTime = .now } }
              if !useNow {
                DatePicker("Partir à", selection: $chosenTime, displayedComponents: [.date, .hourAndMinute])
                  .environment(\.timeZone, schedule.timeZone)
              }
            } footer: { Text("D’arrêt à arrêt, avec deux correspondances au plus et un peu de marche.") }
            DataStatusView(moment: asked)
            if let trip { proposals(for: trip, asked: asked, now: context.date, schedule: schedule) }
          }
          .task(id: Question(trip: trip, moment: asked)) { await plan(trip, after: asked, schedule: schedule) }
        }
        // By value: an open journey stays open when its bus has left and it is no longer proposed.
        .navigationDestination(for: TransitJourney.self) { JourneyDetailView(journey: $0, schedule: schedule) }
      } else { ScheduleUnavailableView() }
    }
    .navigationTitle("Votre trajet")
    .toolbar { ToolbarItem(placement: .topBarTrailing) { CityPicker() } }
    .sheet(item: $picking) { endpoint in
      NavigationStack {
        StopPickerView(title: endpoint == .origin ? "Point de départ" : "Destination") { stop in
          if endpoint == .origin { origin = stop } else { destination = stop }
        }
      }
    }
  }

  /// While the next minute's answer is worked out, the last one stays on screen. Another trip's never does.
  private func plan(_ trip: Trip?, after moment: Date, schedule: TransitSchedule) async {
    if answer?.trip != trip { answer = nil }
    guard let trip else { return }
    let task = Task.detached(priority: .userInitiated) {
      schedule.journeys(from: trip.origin, to: trip.destination, after: moment)
    }
    let journeys = await withTaskCancellationHandler { await task.value } onCancel: { task.cancel() }
    if !Task.isCancelled { answer = (trip, journeys) }
  }

  @ViewBuilder
  private func proposals(for trip: Trip, asked: Date, now: Date, schedule: TransitSchedule) -> some View {
    Section {
      if let walk = schedule.walk(from: trip.origin, to: trip.destination), walk.minutes > 0 {
        Label("À pied, environ \(walk.minutes) min (\(walk.meters) m)", systemImage: "figure.walk")
      }
      if let answer, answer.trip == trip {
        if answer.journeys.isEmpty {
          ContentUnavailableView("Aucun trajet proposé", systemImage: "point.topleft.down.to.point.bottomright.curvepath",
            description: Text("Essayez un autre arrêt ou une autre heure."))
        }
        ForEach(answer.journeys) { journey in
          NavigationLink(value: journey) {
            VStack(alignment: .leading, spacing: 10) {
              HStack {
                Text("\(schedule.clockText(journey.departure)) → \(schedule.clockText(journey.arrival))")
                  .font(.headline.monospacedDigit())
                if let day = schedule.dayLabel(journey.departure, asked: asked, now: now) {
                  Text(day).font(.caption).foregroundStyle(.secondary)
                }
                Spacer()
                Text("\(journey.minutes) min").font(.subheadline)
              }
              HStack {
                ForEach(Array(journey.rides.enumerated()), id: \.offset) { RouteBadge(route: $0.element.route) }
                Text(changes(journey.rides.count - 1)).font(.caption).foregroundStyle(.secondary)
              }
            }.padding(.vertical, 6)
          }
          .accessibilityIdentifier("journey")
        }
      } else { ProgressView("Recherche d’un trajet…") }
    } header: { Text("Propositions")
    } footer: { Text("Départs et arrivées selon les horaires publiés; le temps de marche est estimé à vol d’oiseau. Vérifiez les avis du transporteur.") }
  }

  private func changes(_ count: Int) -> String {
    switch count { case 0: "Direct"; case 1: "1 correspondance"; default: "\(count) correspondances" }
  }

  private func endpointButton(_ title: String, stop: TransitStop?, endpoint: JourneyEndpoint) -> some View {
    Button { picking = endpoint } label: {
      HStack(alignment: .firstTextBaseline) {
        Text(title).foregroundStyle(.secondary).frame(width: 44, alignment: .leading)
        Text(stop?.name ?? "Choisir un arrêt").foregroundStyle(stop == nil ? .secondary : .primary)
        Spacer()
        Image(systemName: "magnifyingglass").foregroundStyle(.tint)
      }.padding(.vertical, 6)
    }
    .accessibilityIdentifier(endpoint == .origin ? "originPicker" : "destinationPicker")
  }
}

private struct StopPickerView: View {
  let title: String
  let choose: (TransitStop) -> Void
  @Environment(TransitStore.self) private var store
  @Environment(\.dismiss) private var dismiss
  @State private var query = ""

  var body: some View {
    List {
      if let schedule = store.schedule {
        let stops = query.isEmpty ? Array(schedule.stops.prefix(40)) : schedule.search(query)
        ForEach(stops) { stop in
          Button { choose(stop); dismiss() } label: { StopRow(stop: stop, schedule: schedule) }.buttonStyle(.plain)
            .accessibilityIdentifier("stop-\(stop.id)")
        }
        if stops.isEmpty { ContentUnavailableView.search(text: query) }
      }
    }
    .navigationTitle(title)
    .navigationBarTitleDisplayMode(.inline)
    .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always), prompt: "Nom ou numéro d’arrêt")
    .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Annuler") { dismiss() } } }
  }
}

private struct JourneyDetailView: View {
  let journey: TransitJourney
  let schedule: TransitSchedule

  var body: some View {
    List {
      Section {
        Map {
          ForEach(Array(journey.rides.enumerated()), id: \.offset) { _, ride in
            MapPolyline(coordinates: schedule.path(of: ride).map { CLLocationCoordinate2D(latitude: $0.lat, longitude: $0.lon) })
              .stroke(Color(routeHex: ride.route.color), lineWidth: 5)
            Marker(ride.from.name, coordinate: ride.from.coordinate)
            Marker(ride.to.name, coordinate: ride.to.coordinate)
          }
        }
        .frame(height: 260)
        .listRowInsets(EdgeInsets())
      }
      ForEach(Array(journey.legs.enumerated()), id: \.offset) { index, leg in
        switch leg {
        case .walk(let walk): Section { Label(words(for: walk, at: index), systemImage: "figure.walk") }
        case .ride(let ride):
          Section {
            HStack { RouteBadge(route: ride.route); Text(ride.headsign) }
            LabeledContent(schedule.clockText(ride.departure), value: ride.from.name)
            LabeledContent(schedule.clockText(ride.arrival), value: ride.to.name)
          }
        }
      }
    }
    .navigationTitle("\(journey.minutes) minutes")
    .navigationBarTitleDisplayMode(.inline)
  }

  /// Between two rides, the time is the one the agency asks for, or the walk when that is longer.
  private func words(for walk: TransitWalk, at index: Int) -> String {
    let isChange = index > 0 && index < journey.legs.count - 1
    guard isChange else { return "\(walk.minutes) min à pied (\(walk.meters) m) jusqu’à \(walk.to.name)" }
    let way = walk.from.id == walk.to.id ? "au même arrêt" : "vers \(walk.to.name) (\(walk.meters) m)"
    return "Correspondance \(way) · au moins \(walk.minutes) min"
  }
}
