import Foundation
import SWCSync
import Testing
import UniformTypeIdentifiers
@testable import SWCFeatures

@MainActor
@Suite struct MediaPickingTests {
  @Test func aLivePhotoIsAPhotoAndAMovieIsAVideo() {
    #expect(PickedMedia.isVideo([.quickTimeMovie]))
    #expect(PickedMedia.isVideo([.mpeg4Movie, .movie]))
    #expect(!PickedMedia.isVideo([.heic, .quickTimeMovie, .livePhoto]))
    #expect(!PickedMedia.isVideo([.jpeg]))
    #expect(!PickedMedia.isVideo([]))
  }

  @Test func filesHandsOverPicturesAndMoviesOnly() throws {
    let folder = FileManager.default.temporaryDirectory.appending(path: "picking-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: folder) }
    let picture = folder.appending(path: "a.png"), movie = folder.appending(path: "b.MOV"), text = folder.appending(path: "c.txt")
    for file in [picture, movie, text] { try Data([1, 2, 3]).write(to: file) }
    #expect(PickedMedia.load(document: picture) == .photo(Data([1, 2, 3])))
    guard case let .video(staged)? = PickedMedia.load(document: movie) else { Issue.record("not a video"); return }
    #expect(staged.pathExtension == "mov" && staged.deletingLastPathComponent().lastPathComponent == OutgoingMediaStore.directory.lastPathComponent)
    #expect(try Data(contentsOf: staged) == Data([1, 2, 3]))
    #expect(PickedMedia.load(document: text) == nil)
  }

  @Test func manyTilesShareRowsOfTwo() {
    #expect(MediaTile.rows([1, 2]) == [[1], [2]] && MediaTile.size(count: 2) == MediaTile.full)
    #expect(MediaTile.rows([1, 2, 3]) == [[1, 2], [3]] && MediaTile.size(count: 3) == MediaTile.half)
    #expect(MediaTile.rows(Array(1...10)).count == 5)
    #expect(MediaTile.rows([Int]()).isEmpty)
  }
}
