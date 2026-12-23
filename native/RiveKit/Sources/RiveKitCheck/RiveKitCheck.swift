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
    let pusherURL = repoRoot.appendingPathComponent("ios/Rive/LiveDeparturePusher.swift")
    let pusher = try String(contentsOf: pusherURL)
    check("live pusher can end", pusher.contains("static func end"))
    check("live pusher applies web command", pusher.contains("static func apply"))

    let tokensSrc = try String(
      contentsOf: repoRoot.appendingPathComponent("native/RiveKit/Sources/RiveKit/RiveTokens.swift")
    )
    check("rive tokens sodium", tokensSrc.contains("sodium") && tokensSrc.contains("#0e7490"))
    let chromeSrc = try String(
      contentsOf: repoRoot.appendingPathComponent("native/RiveKit/Sources/RiveKit/RiveChrome.swift")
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

    let faceURL = URL(fileURLWithPath: #filePath)
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .appendingPathComponent("RiveWatch/WatchPulseView.swift")
    let face = try String(contentsOf: faceURL)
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
