import SwiftUI
import RiveKit

struct RiveRootView: View {
  var body: some View {
    TabView {
      CityTab { ExploreView() }
        .tabItem { Label("Explorer", systemImage: "map") }
      CityTab { FavoritesView() }
        .tabItem { Label("Favoris", systemImage: "star") }
      CityTab { JourneyView() }
        .tabItem { Label("Trajet", systemImage: "arrow.triangle.turn.up.right.diamond") }
      NavigationStack { AboutView() }
        .tabItem { Label("À propos", systemImage: "info.circle") }
    }
  }
}

/// Another city is another set of stops: the tab starts over, with nothing of the last one open.
private struct CityTab<Content: View>: View {
  @Environment(TransitStore.self) private var store
  @ViewBuilder let content: Content

  var body: some View {
    // Inside a container: a TabView takes its child's own id for the name of the tab.
    ZStack { NavigationStack { content }.id(store.cityID) }
  }
}
