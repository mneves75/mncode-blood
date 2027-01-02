import Foundation

@main
struct Verify {
  static func main() throws {
    let data = try Data(contentsOf: URL(fileURLWithPath: CommandLine.arguments[1]))
    let transcript = try Transcript(data)
    precondition(transcript.events.count == 902)
    precondition(transcript.events.last?.kind == .end)
    precondition(transcript.events[900].text == "All steps are done.")
    let dir = URL(fileURLWithPath: CommandLine.arguments[0]).deletingLastPathComponent()
      .appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: false)
    defer { try? FileManager.default.removeItem(at: dir) }
    let path = dir.appendingPathComponent("replay.sqlite").path
    func open() throws -> ReplayStore { try ReplayStore(path: path, transcript: transcript) }
    func reject(_ operation: () throws -> Void) {
      do {
        try operation()
        fatalError("Invalid transition accepted")
      } catch is ReplayError {} catch { fatalError("Unexpected error: \(error)") }
    }
    let stale = try open()
    do {
      let writer = try open()
      reject { try writer.advance(sequence: 1) }
      try writer.advance(sequence: 0)
      reject { try writer.advance(sequence: 0) }
      try writer.advance(sequence: 1)
    }
    // The writer exited after committing the call, before rendering its output.
    let resumed = try open()
    precondition(resumed.cursor == 2 && resumed.phase == .command)
    reject { try stale.restart() }
    try resumed.cancel()
    let cancelled = try open()
    precondition(cancelled.cursor == 2 && cancelled.phase == .cancelled)
    reject { try cancelled.advance(sequence: 2) }
    try cancelled.restart()
    for i in transcript.events.indices { try cancelled.advance(sequence: i) }
    let done = try open()
    precondition(done.phase == .finished && done.cursor == transcript.events.count)
    reject { try done.cancel() }
    let lines = data.split(separator: 10)
    reject { _ = try Transcript(Data(lines.dropLast().joined(separator: [10]))) }
    var mismatch = lines
    mismatch[4] = lines[7]
    reject { _ = try Transcript(Data(mismatch.joined(separator: [10]))) }
    reject { _ = try ReplayStore(path: path, transcript: Transcript(data + Data([10]))) }
    print(
      "Native replay: 902 events, reopen, stale writer, cancel, restart, truncation, mismatched output and changed source verified"
    )
  }
}
