import XCTest

/// Phone voice settings (1690 AC-08): engine, consent, spend and the locked-phone switch, off by default.
/// The question before live voice goes to OpenAI (2128) is asked at Talk and answered again in Settings.
@MainActor
final class VoiceSettingsTests: SWCUITestCase {
  func testVoiceSettingsShowEngineConsentSpendAndLockedSwitch() {
    launch(fixture: "providers", route: "settings")
    let engine = app.descendants(matching: .any).matching(identifier: "settings.voice.engine").firstMatch
    for _ in 0..<8 where !(engine.exists && engine.isHittable) { app.swipeUp() }
    waitFor(engine, "No voice engine row")
    XCTAssertTrue(engine.label.contains("Built-in"), "Engine is not Built-in by default: \(engine.label)")
    waitFor(element(containing: "OpenAI, on your own OpenAI key"))
    waitFor(element(containing: "GPT-Live spend"))
    let toggle = app.descendants(matching: .any).matching(NSPredicate(format: "identifier == %@ OR label == %@", "settings.voice.locked", "Talk while locked")).firstMatch
    for _ in 0..<8 where !(toggle.exists && toggle.isHittable) { app.swipeUp() }
    waitFor(toggle, "No locked-phone switch")
    XCTAssertEqual(toggle.value as? String, "Off", "The locked-phone switch is on by default")
    XCTAssertTrue(toggle.isEnabled)
    toggle.tap()
    let alert = app.alerts["Talk while locked"]
    waitFor(alert)
    XCTAssertTrue(alert.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "tap the switch")).firstMatch.exists)
    alert.buttons["OK"].tap()
    XCTAssertEqual(toggle.value as? String, "Off", "The locked-phone switch turns on before the computer can mint its key")
    attachScreenshot("Voice settings")
  }

  func testTalkAsksBeforeLiveVoiceAndSettingsShowTheAnswer() {
    answerConsent("Keep it off")
    XCTAssertEqual(liveSwitchInSettings().value as? String, "Off", "A no turned live voice on")

    answerConsent("Allow")
    let toggle = liveSwitchInSettings()
    XCTAssertEqual(toggle.value as? String, "On", "The answer was not kept")
    attachScreenshot("Live voice allowed")
    // Off again, so the other tests on this simulator still see Built-in.
    toggle.tap()
    XCTAssertTrue(waitUntil { toggle.value as? String == "Off" }, "Live voice could not be turned off")
    XCTAssertTrue(app.descendants(matching: .any).matching(identifier: "settings.voice.engine").firstMatch.label.contains("Built-in"))
    settle()
  }

  /// Taps Talk with GPT-Live saved and never allowed, and answers the alert.
  private func answerConsent(_ answer: String) {
    launch(fixture: "providers", extra: ["-SWCVoiceConsent", "ask"])
    waitForHome()
    // A wide scene has no drawer; its composer has the other Talk button.
    let talk: XCUIElement
    if showsSidebar {
      talk = app.buttons["composer.talk"]
    } else {
      openDrawer()
      talk = app.buttons["drawer.percy.talk"].firstMatch
    }
    tap(talk)
    let alert = app.alerts["Send your voice to OpenAI?"]
    waitFor(alert, "Talk did not ask first")
    XCTAssertTrue(alert.staticTexts.matching(NSPredicate(format: "label CONTAINS %@ AND label CONTAINS %@", "through your computer to OpenAI", "ElevenLabs")).firstMatch.exists)
    attachScreenshot("Live voice question")
    alert.buttons[answer].tap()
    waitForGone(alert)
    settle()
  }

  private func liveSwitchInSettings() -> XCUIElement {
    launch(fixture: "providers", route: "settings")
    let toggle = app.descendants(matching: .any).matching(NSPredicate(format: "identifier == %@ OR label == %@", "settings.voice.openAI", "Allow live voice with OpenAI")).firstMatch
    for _ in 0..<8 where !(toggle.exists && toggle.isHittable) { app.swipeUp() }
    waitFor(toggle, "No live voice switch")
    return toggle
  }

  /// Sample mode and the store screenshots use the default fixture: Settings names no voice or dictation service.
  func testSampleSettingsNameNoService() {
    launch(route: "settings")
    let toggle = app.descendants(matching: .any).matching(NSPredicate(format: "identifier == %@ OR label == %@", "settings.voice.locked", "Talk while locked")).firstMatch
    let services = ["OpenAI", "GPT", "ElevenLabs", "Wispr"]
    func check() {
      for name in services { XCTAssertFalse(element(containing: name).exists, "Sample settings name \(name)") }
    }
    waitFor(button("Light appearance"))
    check()
    for _ in 0..<12 where !(toggle.exists && toggle.isHittable) {
      app.swipeUp()
      check()
    }
    waitFor(toggle, "No locked-phone switch")
    attachScreenshot("Sample voice settings")
  }
}
