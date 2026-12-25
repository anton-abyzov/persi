import AppKit

/// Jarvis's bar end to end, through the panel's own events: typing and Return, a question and its
/// answer, Cancel, an approval and a message that no generated click can answer, the model menu,
/// Settings, Escape and Stop. Offscreen: no window is shown and nothing takes the keyboard.
@main
struct BarTests {
  @MainActor static var checks = 0

  @MainActor static func expect(_ ok: Bool, _ what: String, _ state: [String: Any] = [:]) {
    checks += 1
    guard !ok else { return }
    FileHandle.standardError.write(Data("FAIL \(what) \(state)\n".utf8))
    exit(1)
  }

  /// Runs what the bar queued: releases, blocks for the main queue and timers.
  @MainActor static func settle(_ seconds: TimeInterval = 0.05) {
    let end = Date(timeIntervalSinceNow: seconds)
    repeat {
      if let event = NSApp.nextEvent(matching: .any, until: Date(timeIntervalSinceNow: 0.01), inMode: .default, dequeue: true) {
        NSApp.sendEvent(event)
      }
    } while Date() < end
  }

  @MainActor static func main() {
    NSApplication.shared.setActivationPolicy(.prohibited)
    NSApp.finishLaunching()
    let front = NSWorkspace.shared.frontmostApplication?.processIdentifier
    let bar = LiveCompanion()
    var typed: [String] = [], picks: [String] = [], answers: [String] = []
    var settings = 0, stops = 0
    bar.onTyped = { text, _ in typed.append(text) }
    bar.onChoose = { picks.append("\($0)=\($1)") }
    bar.onOpenSettings = { settings += 1 }
    bar.onStop = { stops += 1 }
    @discardableResult func run(_ command: [String: Any]) -> [String: Any] {
      let first = bar.harnessBar(command)
      settle()
      var state = bar.harnessBar([:])
      state["error"] = first["error"]
      return state
    }
    func text(_ state: [String: Any], _ key: String) -> String { state[key] as? String ?? "" }

    bar.show(mode: .act, possible: [.act], recipients: ["ChatGPT"])
    bar.setOptions(CompanionOptions(model: "Model A", speed: "Faster",
      models: [CompanionOption(id: "a", label: "Model A", on: true), CompanionOption(id: "b", label: "Model B", on: false)],
      speeds: [CompanionOption(id: "faster", label: "Faster", on: true)]))
    settle()

    // Closed, the bar has no field to type in. A click on the mark opens it with the keyboard.
    var state = run(["type": "lost"])
    expect(state["error"] != nil && text(state, "draft").isEmpty, "nothing is typed into a closed bar", state)
    state = run(["click": "mark"])
    expect(state["typing"] as? Bool == true && state["keyboard"] as? Bool == true, "the mark opens the field", state)
    state = run(["type": "Open Calendar"])
    expect(text(state, "draft") == "Open Calendar" && typed.isEmpty, "typing fills the field and sends nothing", state)
    state = run(["key": "return"])
    expect(typed == ["Open Calendar"] && text(state, "draft").isEmpty && state["keyboard"] as? Bool == false,
           "Return sends once and gives the keyboard back", state)

    // A question: it shows in full, and the answer goes the same way as a request.
    bar.setState("idle", label: "In Safari or in Chrome?", transcript: nil, recipient: nil)
    bar.say("In Safari or in Chrome?", speak: false) { _ in }
    state = run([:])
    expect(text(state, "detail") == "In Safari or in Chrome?" && text(state, "reply") == "In Safari or in Chrome?",
           "the question shows", state)
    run(["click": "mark"])
    run(["type": "Chrome"])
    run(["key": "return"])
    expect(typed == ["Open Calendar", "Chrome"], "the answer is sent", ["typed": typed])

    // An approval: a generated click, Return or typing never answers it; Cancel does, once.
    run(["click": "mark"])
    run(["type": "a draft"])
    bar.confirm(text: "Press Send", note: "Mail sends this.", detail: "Press button Send in Mail", seconds: 30, near: nil) {
      answers.append($0)
    }
    settle(0.6)
    state = run(["click": "approve"])
    expect(state["error"] == nil && answers.isEmpty && text(state, "review") == "approval",
           "a generated click never approves", state)
    expect(text(state, "hint") == "Click Approve again on this Mac.", "the refused click says what to do", state)
    run(["key": "return"])
    expect(answers.isEmpty && typed.count == 2, "Return never approves", ["answers": answers, "typed": typed])
    state = run(["click": "cancel"])
    expect(answers == ["cancel"] && text(state, "review").isEmpty, "Cancel answers once", state)
    expect(text(state, "draft") == "a draft" && state["keyboard"] as? Bool == true, "the draft comes back", state)

    // A message to send: it can be edited, a generated click never sends it, Cancel drops it.
    answers = []
    bar.handoff(text: "Check the test.", destination: "Persi") { answer, _ in answers.append(answer) }
    settle(0.6)
    run(["click": "message"])
    state = run(["type": "!"])
    expect(text(state, "message").contains("!") && text(state, "review") == "message", "the message can be edited", state)
    state = run(["click": "send"])
    expect(state["error"] == nil && answers.isEmpty && text(state, "hint") == "Click Send directly on this Mac.",
           "a generated click never sends", state)
    state = run(["click": "cancel"])
    expect(answers == ["cancel"] && text(state, "review").isEmpty, "Cancel drops the message", state)

    // The model menu and Settings.
    state = run([:])
    expect(text(state, "model").contains("Model A"), "the bar names the model", state)
    run(["choose": "Model B"])
    run(["choose": "Settings\u{2026}"])
    expect(picks == ["model=b"] && settings == 1, "a pick asks for that model and Settings opens once", ["picks": picks])
    expect(run(["choose": "Model Z"])["error"] != nil, "a model that is not offered is an error")

    // A second click on the empty field's mark closes it; Stop answers on the press.
    bar.draft("")
    state = run(["click": "mark"])
    expect(state["keyboard"] as? Bool == false, "the mark closes an empty field", state)
    state = run(["click": "stop"])
    expect(stops == 1 && state["error"] == nil, "Stop answers once", state)
    expect(NSWorkspace.shared.frontmostApplication?.processIdentifier == front, "the app in front is still in front")
    print("Bar: \(checks) checks passed")
  }
}
