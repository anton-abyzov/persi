import Foundation
import Testing
@testable import SWCTransport

@Suite struct MachineRegistryRecoveryTests {
  @Test func rediscoveringAnUnchangedFleetDoesNotRewriteIt() async throws {
    let file = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: file) }
    let registry = MachineRegistry(fileURL: file)
    let route = try #require(MachineRoute(httpBase: "https://tunnel.example.com"))
    for i in 0..<22 {
      _ = try await registry.recordConnect(environmentId: "m\(i)", label: "Mac \(i)", route: route)
    }
    try await registry.setEnabled(false, for: "m0")
    try await registry.setLastShellSequence(42, for: "m0")
    let reopened = MachineRegistry(fileURL: file)
    let marker = Date(timeIntervalSince1970: 1_000_000)
    var writes = 0
    for i in 0..<22 {
      try FileManager.default.setAttributes([.modificationDate: marker], ofItemAtPath: file.path)
      _ = try await reopened.recordConnect(environmentId: "m\(i)", label: "Mac \(i)", route: route)
      if try file.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate != marker { writes += 1 }
    }
    #expect(writes == 0)

    _ = try await reopened.recordConnect(environmentId: "m0", label: "Office", route: route)
    #expect(await MachineRegistry(fileURL: file).machine("m0")?.label == "Office")
    let moved = try #require(MachineRoute(httpBase: "https://moved.example.com"))
    _ = try await reopened.recordConnect(environmentId: "m0", label: "Office", route: moved)
    let saved = try #require(await MachineRegistry(fileURL: file).machine("m0"))
    #expect(saved.label == "Office")
    #expect(saved.connectRoute == moved)
    #expect(!saved.enabled)
    #expect(saved.lastShellSequence == 42)
  }

  @Test func automaticDiscoveryAndPairingPreserveDisconnect() async throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: directory) }
    let registry = MachineRegistry(fileURL: directory.appendingPathComponent("machines.json"))
    let direct = try #require(MachineRoute(httpBase: "https://mac.example.com"))
    let tunnel = try #require(MachineRoute(httpBase: "https://tunnel.example.com"))
    _ = try await registry.recordPairing(environmentId: "m", label: "Mac", route: direct)
    // Automatic work may have already read the old enabled record before the pause.
    let old = try #require(await registry.machine("m"))
    try await registry.setEnabled(false, for: "m")
    let refreshed = try await registry.recordConnect(environmentId: old.environmentId, label: "Account Mac", route: tunnel)
    #expect(!refreshed.enabled)
    #expect(refreshed.label == old.label)
    #expect(refreshed.routes == old.routes)
    _ = try await registry.recordPairing(environmentId: "m", label: "Mac", route: direct, resumeConnection: false)
    #expect(await registry.machine("m")?.enabled == false)
    let reloaded = MachineRegistry(fileURL: directory.appendingPathComponent("machines.json"))
    #expect(await reloaded.machine("m")?.enabled == false)
    // Only an explicitly requested new pairing resumes it.
    _ = try await registry.recordPairing(environmentId: "m", label: "Mac", route: direct)
    #expect(await registry.machine("m")?.enabled == true)
  }
}
