import XCTest

final class RiveUITests: XCTestCase {
  @MainActor
  func testSearchFavoritesAndPrivacyWithoutLocationPermission() throws {
    let app = launch()
    openStop(matching: "Youville", in: app)
    let favorite = app.buttons["favoriteButton"]
    XCTAssertTrue(favorite.waitForExistence(timeout: 10))
    if favorite.label.contains("Retirer") { favorite.tap() }
    favorite.tap()
    XCTAssertTrue(favorite.label.contains("Retirer"))
    keepScreenshot(of: app, named: "Native stop departures")
    closeStop(in: app)
    app.tabBars.buttons["Favoris"].tap()
    XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label CONTAINS[c] %@", "Youville")).firstMatch.waitForExistence(timeout: 5))
    app.tabBars.buttons["À propos"].tap()
    app.buttons["Confidentialité"].tap()
    XCTAssertTrue(app.navigationBars["Confidentialité"].waitForExistence(timeout: 5))
    XCTAssertTrue(app.staticTexts["Localisation facultative"].exists)
    keepScreenshot(of: app, named: "Native privacy")
  }

  @MainActor
  func testAnotherCityLeavesNoStopOfTheLastOneOpen() throws {
    let app = launch()
    openStop(matching: "Youville", in: app)
    let favorite = app.buttons["favoriteButton"]
    XCTAssertTrue(favorite.waitForExistence(timeout: 10))
    if favorite.label.contains("Ajouter") { favorite.tap() }
    closeStop(in: app)
    app.tabBars.buttons["Favoris"].tap()
    firstStop(in: app).tap()
    XCTAssertTrue(app.navigationBars["Départs"].waitForExistence(timeout: 5))

    app.tabBars.buttons["Explorer"].tap()
    app.buttons["cityPicker"].tap()
    app.buttons["Sherbrooke"].tap()
    XCTAssertTrue(app.staticTexts["Sherbrooke · Horaires publiés"].waitForExistence(timeout: 20))
    app.tabBars.buttons["Favoris"].tap()
    XCTAssertTrue(app.navigationBars["Favoris"].waitForExistence(timeout: 5))
    XCTAssertFalse(app.navigationBars["Départs"].exists)
  }

  @MainActor
  func testAJourneyOpensAndFollowsTheClock() throws {
    let app = launch()
    app.tabBars.buttons["Trajet"].tap()
    for (picker, name) in [("originPicker", "Youville"), ("destinationPicker", "Desjardins")] {
      XCTAssertTrue(app.buttons[picker].waitForExistence(timeout: 20))
      app.buttons[picker].tap()
      let search = app.searchFields.firstMatch
      XCTAssertTrue(search.waitForExistence(timeout: 5))
      search.tap()
      search.typeText(name)
      firstStop(in: app).tap()
    }
    XCTAssertEqual(app.switches["Partir maintenant"].value as? String, "1")
    let journey = app.buttons["journey"].firstMatch
    XCTAssertTrue(journey.waitForExistence(timeout: 30))
    keepScreenshot(of: app, named: "Native journeys")
    journey.tap()
    XCTAssertTrue(app.navigationBars.matching(NSPredicate(format: "identifier ENDSWITH %@", " minutes")).firstMatch.waitForExistence(timeout: 5))
    keepScreenshot(of: app, named: "Native journey")
  }

  @MainActor
  private func launch() -> XCUIApplication {
    continueAfterFailure = false
    let app = XCUIApplication()
    // The app remembers its city, and each test starts from Québec.
    app.launchArguments = ["-rive.city", "quebec"]
    app.launch()
    return app
  }

  @MainActor
  private func firstStop(in app: XCUIApplication) -> XCUIElement {
    let stop = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "stop-")).firstMatch
    XCTAssertTrue(stop.waitForExistence(timeout: 10))
    return stop
  }

  @MainActor
  private func openStop(matching name: String, in app: XCUIApplication) {
    let search = app.searchFields.firstMatch
    XCTAssertTrue(search.waitForExistence(timeout: 20))
    search.tap()
    search.typeText(name)
    firstStop(in: app).tap()
  }

  /// The keyboard's search field has a "Fermer" of its own under the sheet's.
  @MainActor
  private func closeStop(in app: XCUIApplication) {
    app.navigationBars["Départs"].buttons["Fermer"].tap()
    if app.navigationBars["Rive"].buttons["Fermer"].exists { app.navigationBars["Rive"].buttons["Fermer"].tap() }
  }

  @MainActor
  private func keepScreenshot(of app: XCUIApplication, named name: String) {
    let picture = XCTAttachment(screenshot: app.screenshot())
    picture.name = name
    picture.lifetime = .keepAlways
    add(picture)
  }
}
