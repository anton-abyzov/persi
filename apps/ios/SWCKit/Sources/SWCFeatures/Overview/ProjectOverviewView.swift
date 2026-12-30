import SwiftUI
import SWCSync
import Weave

/// A project's threads grouped by what they need: you, time, or nothing.
struct ProjectOverviewView: View {
  let project: ProjectRef
  /// The personal assistant says topics; a project says threads.
  private var isAssistant: Bool { model.project(project)?.kind == .personal }

  @Environment(AppModel.self) private var model
  @Environment(AppRouter.self) private var router
  @Environment(StackNavigator.self) private var nav
  @Environment(\.dynamicTypeSize) private var typeSize
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var searching = false
  @State private var query = ""
  @State private var finder = FinderSearch()
  /// Groups folded by default (Resolved) the person opened.
  @State private var openGroups: Set<CanonicalThreadGroup> = []
  /// Failures older than the fold age are shown.
  @State private var showOlderFailures = false
  /// The machine the threads are narrowed to, by name, or nil for all of them.
  @State private var machine: String?
  @FocusState private var searchFocused: Bool

  var body: some View {
    let all = model.threads(in: project)
    let summary = model.project(project)
    let machines = summary.map { model.threadMachines(of: $0, threads: all) } ?? []
    let picked = ThreadMachineFilter.active(machine, in: machines)
    let groups = ThreadGroups(picked.map { name in all.filter { $0.runs(on: name) } } ?? all, query: searching ? query : "", content: searching ? finder.content : [])
    List {
      if searching {
        searchField.plainListRow()
        FinderMicError(finder: finder).plainListRow()
      }
      // Every seat of a linked Persi answers for itself: no coordinator to be unreachable.
      if !isAssistant {
        LinkedCoordinatorBanner(project: project)
          .padding(.horizontal, WeaveSpacing.gutter)
          .plainListRow()
      }
      if machines.count > 1 {
        ThreadMachineFilter(machines: machines, selection: Binding(get: { picked }, set: { machine = $0 }))
          .padding(.horizontal, WeaveSpacing.gutter)
          .padding(.vertical, WeaveSpacing.s1)
          .plainListRow()
      }
      if let machine = model.machine(project.environmentId), machine.isStale {
        Banner("Catching up with \(machine.displayName). \(isAssistant ? "Topics" : "Threads") may be a little behind for a moment.", kind: .info)
          .padding(.horizontal, WeaveSpacing.gutter)
          .padding(.vertical, WeaveSpacing.s2)
          .plainListRow()
      }
      // A linked seat whose machine is offline: one quiet line, its chats are back with it.
      ForEach(summary?.aideOfflineLines ?? [], id: \.self) { line in
        quietLine(line)
          .accessibilityIdentifier("percy.offline-seat")
          .plainListRow()
      }
      if groups.isEmpty {
        emptyState.plainListRow()
      } else {
        // One machine says nothing a row needs; several make it the question.
        let showsMachine = machines.count > 1
        // The desktop's groups in the shared order, empty ones left out.
        ForEach(groups.groups) { group in
          if group.group.isFoldedByDefault {
            foldedSection(group, showsMachine: showsMachine)
          } else if group.group == .failed {
            failedSection(group, showsMachine: showsMachine)
          } else {
            section(group.heading, group.threads, showsMachine: showsMachine)
          }
        }
      }
      if summary?.isLinkedAide == true, machines.count > 1 {
        quietLine(AideLink.sameOnEachMachine)
          .padding(.top, WeaveSpacing.s4)
          .accessibilityIdentifier("percy.same-on-each-machine")
          .plainListRow()
      }
    }
    .listStyle(.plain)
    .readableListMargins()
    .onChange(of: query) { _, query in finder.queryChanged(query, engine: model.engine) }
    .onDisappear { finder.close() }
    .scrollContentBackground(.hidden)
    .scrollDismissesKeyboard(.interactively)
    .environment(\.defaultMinListRowHeight, 0)
    .refreshable {
      // Pulling only asks the machine connection to come back if it dropped;
      // for a linked Persi, each seat's.
      for machine in Set([project.environmentId] + (summary?.isLinkedAide == true ? summary?.members.map(\.ref.environmentId) ?? [] : [])) {
        model.wakeMachine(machine)
      }
      try? await Task.sleep(for: .milliseconds(600))
    }
    .screenChrome {
      ScreenHeader {
        BackButton()
      } center: {
        HeaderTitle(title: isAssistant ? "Topics" : "Threads", subtitle: model.project(project)?.title)
      } trailing: {
        WeaveIconButton(searching ? "xmark" : "magnifyingglass", label: searching ? "Close search" : "Search threads") {
          withAnimation(reduceMotion ? nil : .snappy) {
            searching.toggle()
            if !searching {
              finder.close()
              query = ""
            }
          }
          searchFocused = searching
        }
      }
    }
  }

  // MARK: Sections

  @ViewBuilder private func section(_ title: String, _ threads: [ThreadSummary], count: Int? = nil, showsMachine: Bool) -> some View {
    if !threads.isEmpty || (count ?? 0) > 0 {
      SectionHeader(title, count: count ?? threads.count)
        .padding(.horizontal, WeaveSpacing.s6)
        .padding(.top, WeaveSpacing.s3)
        .plainListRow()
      ForEach(threads) { row($0, showsMachine: showsMachine) }
    }
  }

  private func quietLine(_ text: String) -> some View {
    Text(text)
      .font(.weave(.footnote))
      .foregroundStyle(Color.weave.muted)
      .frame(maxWidth: .infinity, alignment: .leading)
      .padding(.horizontal, WeaveSpacing.s6)
      .padding(.vertical, WeaveSpacing.s2)
  }

  /// A search looks inside everything: an open field with nothing typed does not.
  private var showsAll: Bool {
    searching && !query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
  }

  /// A group kept behind its toggle until opened (Resolved); a search opens it.
  @ViewBuilder private func foldedSection(_ group: ThreadGroups.Group, showsMachine: Bool) -> some View {
    let open = openGroups.contains(group.group) || showsAll
    foldToggle("\(group.heading) (\(group.threads.count))", spoken: "\(group.heading), \(group.threads.count)", open: open, header: true) {
      if openGroups.contains(group.group) { openGroups.remove(group.group) } else { openGroups.insert(group.group) }
    }
    .padding(.top, WeaveSpacing.s3)
    .plainListRow()
    if open {
      ForEach(group.threads) { row($0, showsMachine: showsMachine) }
    }
  }

  /// Failed, drawn from `FailedFold.section`: recent failures as rows, older
  /// ones behind one "N older" line right under them. The heading counts them
  /// all, also when every one is older; a search shows every one as a row.
  @ViewBuilder private func failedSection(_ group: ThreadGroups.Group, showsMachine: Bool) -> some View {
    let fold = FailedFold.section(group.threads, failedAt: \.failedAt, now: .now, showAll: showsAll, olderOpen: showOlderFailures)
    section(group.heading, fold.rows, count: fold.total, showsMachine: showsMachine)
    if fold.showsOlderLine {
      foldToggle("\(fold.older.count) older", spoken: "\(fold.older.count) older failed \(fold.older.count == 1 ? "thread" : "threads")", open: showOlderFailures, header: false) {
        showOlderFailures.toggle()
      }
      .accessibilityIdentifier("overview.failed-older")
      .plainListRow()
      ForEach(fold.olderRows) { row($0, showsMachine: showsMachine) }
    }
  }

  private func foldToggle(_ title: String, spoken: String, open: Bool, header: Bool, toggle: @escaping () -> Void) -> some View {
    Button {
      withAnimation(reduceMotion ? nil : .snappy) { toggle() }
    } label: {
      HStack(spacing: WeaveSpacing.s2) {
        Text(title)
          .font(.weave(.callout))
          .lineLimit(1)
        Image(systemName: open ? "chevron.up" : "chevron.down")
          .font(.system(size: 12, weight: .semibold))
          .accessibilityHidden(true)
        WeaveDivider()
      }
      .foregroundStyle(Color.weave.muted)
      .padding(.horizontal, WeaveSpacing.s6)
      .frame(minHeight: WeaveSize.minTap)
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .accessibilityLabel(spoken)
    .accessibilityValue(open ? "Expanded" : "Collapsed")
    .accessibilityAddTraits(header ? .isHeader : [])
  }

  private func row(_ thread: ThreadSummary, showsMachine: Bool) -> some View {
    WeaveRow(thread.title, subtitle: thread.identity.label, note: Self.note(thread, showsMachine: showsMachine), styledNote: Self.styledNote(thread, showsMachine: showsMachine), titleLineLimit: typeSize.isAccessibilitySize ? nil : 1, subtitleLineLimit: typeSize.isAccessibilitySize ? nil : 1, insets: WeaveRowInsets.list, stacksTrailing: typeSize.isAccessibilitySize, action: { finder.close(); nav.push(.chat(.thread(thread.ref))) }) {
      ThreadIdentityMarks(identity: thread.identity)
    } trailing: {
      HStack(spacing: WeaveSpacing.s2) {
        if let age = Self.age(thread) {
          Text(age)
            .font(.weave(.caption))
            .monospacedDigit()
            .foregroundStyle(Color.weave.muted)
            .accessibilityHidden(true)
        }
        if thread.isPinned {
          Image(systemName: "pin.fill")
            .font(.system(size: 11, weight: .semibold))
            .foregroundStyle(Color.weave.control)
            .accessibilityHidden(true)
        }
        if thread.isUnread { UnreadDot() }
        if thread.needsAttention {
          Image(systemName: ThreadStatusMark.needsYouSymbol(thread))
            .font(.system(size: 14, weight: .medium))
            .foregroundStyle(Color.weave.warn)
            .accessibilityHidden(true)
        }
        if thread.state == .failed {
          Image(systemName: "exclamationmark.triangle")
            .font(.system(size: 14, weight: .regular))
            .foregroundStyle(Color.weave.fail)
            .accessibilityHidden(true)
        }
        // Offline when the machine that answers for the thread is out, even if it lives elsewhere.
        MachineBadge(status: thread.machineOnline && !thread.isUnknown ? .online : thread.machineSettling ? .connecting : .offline)
          .accessibilityHidden(true)
      }
    }
    .accessibilityLabel(Self.spokenLabel(thread) + ", " + thread.identity.label)
    .accessibilityValue(Self.spoken(thread))
    .plainListRow()
    .swipeActions(edge: .leading, allowsFullSwipe: true) {
      Button {
        perform(thread.isPinned ? .unpin : .pin, on: thread.ref)
      } label: {
        Label(thread.isPinned ? "Unpin" : "Pin", systemImage: thread.isPinned ? "pin.slash.fill" : "pin.fill")
          .labelStyle(.iconOnly)
      }
      .tint(Color.weave.iris)
    }
    .swipeActions(edge: .trailing, allowsFullSwipe: true) {
      Button {
        perform(thread.resolveAction, on: thread.ref)
      } label: {
        Label(thread.isResolved ? "Reopen" : "Resolve", systemImage: thread.isResolved ? "arrow.uturn.backward.circle.fill" : "checkmark.circle.fill")
          .labelStyle(.iconOnly)
      }
      .tint(Color.weave.pass)
    }
  }

  /// The line under "Claude Code · Opus 5.5", only when the thread has
  /// something to say: where it runs when that tells threads apart (the
  /// project spans machines, the thread runs away from home, or its machine is
  /// unreachable), then its plan while it works, why it failed or what it
  /// waits for. A quiet thread on the project's only machine has none.
  static func note(_ thread: ThreadSummary, showsMachine: Bool, now: Date = .now) -> String? {
    let machine = showsMachine || thread.placement.runsOn != nil || thread.isUnknown ? thread.placement.label : nil
    let parts = [machine, status(thread, now: now)].compactMap(\.self).filter { !$0.isEmpty }
    return parts.isEmpty ? nil : parts.joined(separator: " · ")
  }

  /// `note` with each machine's color beside its name.
  static func styledNote(_ thread: ThreadSummary, showsMachine: Bool, now: Date = .now) -> Text {
    let machine = showsMachine || thread.placement.runsOn != nil || thread.isUnknown ? MachineMark.text(thread.placement) : nil
    return MachineMark.joined([machine, status(thread, now: now).flatMap { $0.isEmpty ? nil : Text($0) }])
  }

  private static func status(_ thread: ThreadSummary, now: Date) -> String? {
    if thread.isUnknown { return thread.placement.unknownLabel(now: now) }
    switch thread.state {
    case .working:
      return thread.planProgress.map { "\($0.completed)/\($0.total) tasks" }
    case .failed:
      return "Failed" + (thread.preview.map { " · \($0)" } ?? "")
    default:
      return thread.preview
    }
  }

  /// "28m" at the row's edge: how long it has worked, else how long since it
  /// last changed. Nothing while its machine is unreachable; the note says when it was last seen.
  static func age(_ thread: ThreadSummary, now: Date = .now) -> String? {
    if thread.isUnknown { return nil }
    let working = thread.state == .working
    return Elapsed.short(since: working ? thread.workStartedAt ?? thread.updatedAt : thread.updatedAt, now: now)
  }

  /// The title plus any preview. The visual row abbreviates ("2m", "3/5
  /// tasks"), which speech reads as units and fractions; status and time are
  /// spoken in full in the value instead.
  static func spokenLabel(_ thread: ThreadSummary) -> String {
    if thread.isUnknown || thread.state == .working { return thread.title }
    guard let preview = thread.preview, !preview.isEmpty else { return thread.title }
    return "\(thread.title), \(preview)"
  }

  static func spoken(_ thread: ThreadSummary, now: Date = .now) -> String {
    if !thread.isResolved, let unknown = thread.placement.unknownLabel(now: now) {
      return [Self.spokenPlacement(thread.placement), unknown.replacingOccurrences(of: " · ", with: ", ")].joined(separator: ", ")
    }
    var parts = [thread.state.label]
    if thread.state == .working {
      parts.append("for \(Elapsed.spoken(since: thread.workStartedAt ?? thread.updatedAt, now: now))")
      if let plan = thread.planProgress { parts.append("\(plan.completed) of \(plan.total) tasks done") }
    } else if thread.preview?.isEmpty ?? true {
      parts.append("updated \(Elapsed.spoken(since: thread.updatedAt, now: now)) ago")
    }
    if thread.isUnread { parts.append("Unread") }
    if thread.isPinned { parts.append("Pinned") }
    parts.append(Self.spokenPlacement(thread.placement) + (thread.machineOnline ? " online" : thread.machineSettling ? " connecting" : " offline"))
    return parts.joined(separator: ", ")
  }

  /// "M4", or "M4, running on Minis".
  static func spokenPlacement(_ placement: ThreadPlacement) -> String {
    guard let runsOn = placement.runsOn else { return placement.owner }
    return "\(placement.owner), running on \(runsOn)"
  }

  // MARK: Search and empty

  private var searchField: some View {
    HStack(spacing: WeaveSpacing.s2) {
      Image(systemName: "magnifyingglass")
        .font(.system(size: 15, weight: .medium))
        .foregroundStyle(Color.weave.muted)
        .accessibilityHidden(true)
      TextField("Search threads", text: $query, prompt: .weavePlaceholder("Search threads"))
        .font(.weave(.body))
        .foregroundStyle(Color.weave.ink)
        .focused($searchFocused)
        .submitLabel(.search)
        .autocorrectionDisabled()
        .accessibilityLabel("Search threads")
      FinderMicButton(finder: finder, query: $query)
      if !query.isEmpty {
        Button {
          finder.close()
          query = ""
          searchFocused = true
        } label: {
          Image(systemName: "xmark.circle.fill")
            .foregroundStyle(Color.weave.control)
            .frame(width: WeaveSize.minTap, height: WeaveSize.minTap)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Clear search")
      }
    }
    .padding(.leading, WeaveSpacing.s4)
    .frame(minHeight: WeaveSize.control)
    .weaveGlass(in: Capsule())
    // The whole capsule focuses the field, not just its text line, so it can
    // be refocused after scrolling dismissed the keyboard.
    .contentShape(Capsule())
    .onTapGesture { searchFocused = true }
    .padding(.horizontal, WeaveSpacing.gutter)
    .padding(.vertical, WeaveSpacing.s2)
  }

  @ViewBuilder private var emptyState: some View {
    if searching, !query.isEmpty {
      EmptyState(systemName: "magnifyingglass", title: "No matches", message: "No \(isAssistant ? "topic" : "thread") matches \u{201C}\(query)\u{201D}.")
        .frame(maxWidth: .infinity)
        .padding(.top, WeaveSpacing.s8)
    } else {
      EmptyState(systemName: "bubble.left.and.bubble.right", title: isAssistant ? "No topics yet" : "No threads yet", message: isAssistant ? "Topics you ask Persi for show up here." : "Threads this project starts show up here.")
        .frame(maxWidth: .infinity)
        .padding(.top, WeaveSpacing.s8)
    }
  }

  private func perform(_ action: ThreadAction, on thread: ThreadRef) {
    Task {
      do {
        try await model.engine.perform(action, on: thread)
        if action == .resolve { model.clearDeliveredNotifications(for: .thread(thread)) }
      } catch {
        router.showError(error)
      }
    }
  }
}

extension View {
  /// A list row without insets, separators or a background.
  func plainListRow() -> some View {
    self
      .listRowInsets(EdgeInsets())
      .listRowSeparator(.hidden)
      .listRowBackground(Color.clear)
  }
}
