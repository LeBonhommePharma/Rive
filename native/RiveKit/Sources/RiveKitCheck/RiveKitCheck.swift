import Foundation
import simd
import RiveKit

/// Drives shipped RiveKit on this Mac. CLT has no XCTest / Testing.framework.
@main
enum RiveKitCheck {
  static func main() throws {
    var failed = 0

    func check(_ name: String, _ ok: @autoclosure () throws -> Bool) rethrows {
      if try ok() {
        print("ok  \(name)")
      } else {
        print("not ok  \(name)")
        failed += 1
      }
    }

    let qc = FoundationAssist.parseLocally("horaire Youville Québec")
    check("parse quebec schedule city", qc.city == "quebec")
    check("parse quebec schedule kind", qc.kind == "schedule")
    check("parse quebec schedule query", qc.stopQuery.lowercased().contains("youville"))

    let en = FoundationAssist.parseLocally("from Berri to McGill Montreal")
    check("parse montreal english plan city", en.city == "montreal")
    check("parse montreal english plan kind", en.kind == "plan")
    check("parse montreal english plan query", en.stopQuery.lowercased().contains("berri"))

    let fr = FoundationAssist.parseLocally("trajet Berri vers McGill Montréal")
    check("parse montreal french plan city", fr.city == "montreal")
    check("parse montreal french plan kind", fr.kind == "plan")

    let levis = FoundationAssist.parseLocally("horaire Traverse Lévis")
    check("parse levis maps to quebec", levis.city == "quebec")
    check("parse traverse is not a trip", levis.kind == "schedule")
    let laval = FoundationAssist.parseLocally("horaire Montmorency stlaval")
    check("parse stlaval maps to montreal", laval.city == "montreal")
    let longueuil = FoundationAssist.parseLocally("horaire Terminus Longueuil")
    check("parse longueuil maps to montreal", longueuil.city == "montreal")
    let sherbrooke = FoundationAssist.parseLocally("horaire Université de Sherbrooke")
    check("parse sherbrooke city", sherbrooke.city == "sherbrooke")
    check("parse université is not a trip", sherbrooke.kind == "schedule")
    let trois = FoundationAssist.parseLocally("horaire Terminus UQTR Trois-Rivières")
    check("parse trois-rivieres city", trois.city == "trois-rivieres")

    let bare = FoundationAssist.parseLocally("  Youville  ")
    check("parse bare stop has no city", bare.city == nil)
    check("parse bare stop is schedule", bare.kind == "schedule")
    check("parse bare stop trimmed", bare.stopQuery == "Youville")

    let line = FoundationAssist.parseModelLine("quebec|schedule|Youville")
    check("model line city", line?.city == "quebec")
    check("model line kind", line?.kind == "schedule")
    check("model line query", line?.stopQuery == "Youville")
    check("model line garbage", FoundationAssist.parseModelLine("not-a-line") == nil)
    check("model line empty query", FoundationAssist.parseModelLine("quebec|schedule|") == nil)

    let ten = Date(timeIntervalSince1970: 1_791_986_400) // 14 October 2026, 10:00 in Québec
    let live = LiveDeparture(
      stopName: "D’Youville", city: "quebec", routeShortName: "801", headsign: "Terminus Beauport", colorHex: "#0071e3",
      departs: [ten.addingTimeInterval(600), ten, ten.addingTimeInterval(1500)], updated: ten.addingTimeInterval(-300))
    try check("live encode/decode equality", JSONDecoder().decode(LiveDeparture.self, from: JSONEncoder().encode(live)) == live)
    check("live counts to the soonest", live.remainMinutes(at: ten.addingTimeInterval(-90)) == 2)
    check("live clocks in order", live.clocks(at: ten) == ["10:00", "10:10", "10:25"])
    check("live 10:00 lasts the minute", live.remainMinutes(at: ten.addingTimeInterval(59)) == 0)
    check("live 10:00 is gone at 10:01", live.remainMinutes(at: ten.addingTimeInterval(60)) == 9)
    check("live drops what has left", live.clocks(at: ten.addingTimeInterval(60)) == ["10:10", "10:25"])
    check("live is idle once all have left", live.remainMinutes(at: ten.addingTimeInterval(1560)) == nil)
    check("live does not wait for yesterday's bus", live.remainMinutes(at: ten.addingTimeInterval(86_400 - 600)) == nil)

    let repoRoot = URL(fileURLWithPath: #filePath)
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .deletingLastPathComponent()
    let fixtures = repoRoot.appendingPathComponent("native/RiveKit/Fixtures")
    let ville = try openCity(fixtures)
    for (name, problem) in try differences(ville, from: fixtures.appendingPathComponent("answers.json")) {
      check(name, problem == nil)
      if let problem { print("    \(problem)") }
    }
    let hub = ville.stopsByID["hub"]!
    let pier = ville.stopsByID["e2-other"]!
    let december = date("2026-12-01T17:00:00.000Z")
    check("an agency whose file is over is named", ville.missingSchedules(on: december)
      == ["BBB n’a publié aucun horaire après le 30 novembre 2026."])
    check("and at its own stops", ville.missingSchedules(on: december, at: pier).count == 1)
    check("but not where another agency runs", ville.missingSchedules(on: december, at: hub).isEmpty)
    check("nor before its last day is over", ville.missingSchedules(on: date("2026-12-01T04:59:00.000Z")).isEmpty)
    check("an agency whose file has yet to start is named", ville.missingSchedules(on: date("2026-10-05T17:00:00.000Z"))
      == ["BBB n’a publié aucun horaire avant le 12 octobre 2026."])

    let night = date("2026-10-15T03:50:00.000Z") // Wednesday the 14th, 23:50
    let friday = date("2026-10-16T14:00:00.000Z")
    check("no label on the day asked about", ville.dayLabel(friday, asked: friday, now: night) == nil)
    check("tomorrow is the day after today", ville.dayLabel(night.addingTimeInterval(1200), asked: night, now: night) == "Demain")
    check("the day after another day is a date", ville.dayLabel(friday.addingTimeInterval(86_400), asked: friday, now: night)?.contains("17") == true)
    check("today, asked about yesterday", ville.dayLabel(night, asked: night.addingTimeInterval(-86_400), now: night) == "Aujourd’hui")
    check("evening reads on 24 hours", ville.clockText(night) == "23:50")

    // The cities shipped with the app, and what the web page answers from the same files today.
    let data = repoRoot.appendingPathComponent("public/data")
    let catalog = try JSONDecoder().decode(TransitCatalog.self, from: Data(contentsOf: data.appendingPathComponent("index.json")))
    check("the catalog lists cities", !catalog.cities.isEmpty)
    let answers = CommandLine.arguments.dropFirst().first.map { URL(fileURLWithPath: $0) }
    for city in catalog.cities {
      let schedule = try openCity(data.appendingPathComponent(city.city))
      check("\(city.city) is the build the catalog names", schedule.atlas.meta.build == city.build)
      check("\(city.city) says how far each agency's file goes", Set(schedule.agencies.map(\.id)) == Set((city.agencies ?? []).map(\.id)))
      check("\(city.city) finds a stop by its name", !schedule.search(schedule.stops[0].name).isEmpty)
      guard let answers else { continue }
      for (name, problem) in try differences(schedule, from: answers.appendingPathComponent("\(city.city).json")) {
        check("\(city.city) \(name)", problem == nil)
        if let problem { print("    \(problem)") }
      }
    }

    let pusherURL = repoRoot.appendingPathComponent("ios/Rive/LiveDeparturePusher.swift")
    let pusher = try String(contentsOf: pusherURL, encoding: .utf8)
    check("live pusher can end", pusher.contains("static func end"))
    check("live pusher applies web command", pusher.contains("static func apply"))

    let tokensSrc = try String(
      contentsOf: repoRoot.appendingPathComponent("native/RiveKit/Sources/RiveKit/RiveTokens.swift"), encoding: .utf8
    )
    check("rive tokens sodium", tokensSrc.contains("sodium") && tokensSrc.contains("#0e7490"))
    let chromeSrc = try String(
      contentsOf: repoRoot.appendingPathComponent("native/RiveKit/Sources/RiveKit/RiveChrome.swift"), encoding: .utf8
    )
    check("rive chrome aller", chromeSrc.contains("Aller"))

    let toward = SIMD3<Float>(1, 0, 0)
    let away = SIMD3<Float>(-1, 0, 0)
    let light = SIMD3<Float>(1, 0, 0)
    let cpu = BuildingShade.shadeCPU(normals: [toward, away], light: light)
    check("cpu wall toward light is brighter", cpu.count == 2 && cpu[0] > cpu[1] + 0.3)
    check("cpu junk normal is dark", BuildingShade.shadeCPU(normals: [SIMD3<Float>(0, 0, 0)], light: light) == [0])
    if BuildingShade.metalAvailable, let metal = BuildingShade.shadeMetal(normals: [toward, away], light: light) {
      check("metal wall toward light is brighter", metal.count == 2 && metal[0] > metal[1] + 0.3)
      check("metal matches cpu Lambert", abs(metal[0] - cpu[0]) < 0.002 && abs(metal[1] - cpu[1]) < 0.002)
      let best = BuildingShade.shadeBest(normals: [toward, away], light: light)
      check("shadeBest prefers metal", best.backend == "metal")
    } else {
      let best = BuildingShade.shadeBest(normals: [toward, away], light: light)
      check("shadeBest cpu fallback", best.backend == "cpu" && best.shades[0] > best.shades[1])
    }

    let face = try String(contentsOf: repoRoot.appendingPathComponent("native/RiveWatch/WatchPulseView.swift"), encoding: .utf8)
    check("watch face pulses LiveDeparture", face.contains("LiveDeparture"))
    check("watch face uses remainMinutes", face.contains("remainMinutes"))
    check("watch face uses RiveTokens", face.contains("RiveTokens"))
    check("watch face is not a planner", !face.contains("planTrip") && !face.contains("searchAtlas"))

    if failed > 0 {
      print("\(failed) failed")
      exit(1)
    }
    print("all passed")
  }
}
