import CryptoKit
import Foundation
import SQLite3

enum ReplayError: Error {
  case invalidFrame(Int)
  case invalidOrder(Int)
  case invalidCheckpoint
  case storage(String)
}

struct Event {
  enum Kind: Int32 {
    case message = 1
    case command, output, end, cancel, header, prompt
  }
  let kind: Kind
  let id: String
  let text: String

  init(_ line: Data, number: Int) throws {
    var bytes = [UInt8](repeating: 0, count: line.count)
    var idSize: UInt32 = 0
    var size: UInt32 = 0
    let raw = line.withUnsafeBytes { input in
      mn_decode(
        input.bindMemory(to: UInt8.self).baseAddress, line.count,
        &bytes, line.count, &idSize, &size)
    }
    guard let kind = Kind(rawValue: raw), idSize <= size, size <= bytes.count,
      let id = String(bytes: bytes[..<Int(idSize)], encoding: .utf8),
      let text = String(bytes: bytes[Int(idSize)..<Int(size)], encoding: .utf8)
    else { throw ReplayError.invalidFrame(number) }
    self.kind = kind
    self.id = id
    self.text = text
  }
}

enum Phase: Int32 {
  case streaming = 1
  case command, finished, cancelled

  func next(cursor: Int, sequence: Int, event: Event.Kind) throws -> Phase {
    guard let cursor = UInt32(exactly: cursor), let seq = UInt32(exactly: sequence),
      let phase = Phase(rawValue: mn_transition(rawValue, cursor, seq, event.rawValue))
    else { throw ReplayError.invalidOrder(sequence) }
    return phase
  }
}

struct Transcript {
  let digest: String
  let events: [Event]
  let phases: [Phase]

  init(_ data: Data) throws {
    digest = SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    let frames = try data.split(separator: 10).enumerated().map {
      try Event($0.element, number: $0.offset + 1)
    }
    guard frames.count >= 3, frames[0].kind == .header, frames[1].kind == .prompt,
      frames.last?.kind == .end
    else { throw ReplayError.invalidFrame(frames.count) }
    events = Array(frames.dropFirst(2))
    var states: [Phase] = [.streaming]
    for (index, event) in events.enumerated() {
      let next = try states[index].next(
        cursor: states.count - 1, sequence: index, event: event.kind)
      if event.kind == .output && (index == 0 || events[index - 1].id != event.id) {
        throw ReplayError.invalidOrder(index)
      }
      states.append(next)
    }
    phases = states
  }
}

// The fixture is immutable. A cursor identifies the whole committed prefix,
// including an open tool call. Only the cursor and cancellation require storage.
final class ReplayStore {
  private let db: OpaquePointer
  let transcript: Transcript
  private(set) var cursor = 0
  private(set) var phase = Phase.streaming
  private var revision: Int64 = 0

  init(path: String, transcript: Transcript) throws {
    self.transcript = transcript
    var handle: OpaquePointer?
    let flags = SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_NOFOLLOW
    guard sqlite3_open_v2(path, &handle, flags, nil) == SQLITE_OK,
      let handle
    else {
      let message = String(cString: sqlite3_errmsg(handle))
      sqlite3_close(handle)
      throw ReplayError.storage(message)
    }
    db = handle
    try statement(
      """
      CREATE TABLE IF NOT EXISTS replay (
          id INTEGER PRIMARY KEY CHECK (id=1), digest TEXT NOT NULL,
          cursor INTEGER NOT NULL, cancelled INTEGER NOT NULL, revision INTEGER NOT NULL
      )
      """
    ) { try end($0) }
    try statement("INSERT INTO replay VALUES (1, ?, 0, 0, 0) ON CONFLICT(id) DO NOTHING") { stmt in
      guard
        sqlite3_bind_text(
          stmt, 1, transcript.digest, -1, unsafeBitCast(-1, to: sqlite3_destructor_type.self))
          == SQLITE_OK
      else { throw failure }
      try end(stmt)
    }
    try statement("SELECT digest, cursor, cancelled, revision FROM replay WHERE id=1") { stmt in
      guard sqlite3_step(stmt) == SQLITE_ROW, let digest = sqlite3_column_text(stmt, 0),
        String(cString: digest) == transcript.digest,
        sqlite3_column_type(stmt, 1) == SQLITE_INTEGER,
        sqlite3_column_type(stmt, 2) == SQLITE_INTEGER,
        sqlite3_column_type(stmt, 3) == SQLITE_INTEGER
      else { throw ReplayError.invalidCheckpoint }
      let position = Int(sqlite3_column_int64(stmt, 1))
      let cancelled = sqlite3_column_int64(stmt, 2)
      guard transcript.phases.indices.contains(position), cancelled == 0 || cancelled == 1
      else { throw ReplayError.invalidCheckpoint }
      revision = sqlite3_column_int64(stmt, 3)
      cursor = position
      phase = transcript.phases[position]
      if cancelled == 1 {
        phase = try phase.next(cursor: position, sequence: position, event: .cancel)
      }
    }
  }

  deinit { sqlite3_close(db) }

  private var failure: ReplayError { .storage(String(cString: sqlite3_errmsg(db))) }

  private func statement(_ sql: String, run: (OpaquePointer) throws -> Void) throws {
    var stmt: OpaquePointer?
    guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK, let stmt else { throw failure }
    defer { sqlite3_finalize(stmt) }
    try run(stmt)
  }

  private func end(_ stmt: OpaquePointer) throws {
    guard sqlite3_step(stmt) == SQLITE_DONE else { throw failure }
  }

  private func commit(_ position: Int, _ next: Phase) throws {
    guard revision < Int64.max else { throw ReplayError.invalidCheckpoint }
    try statement(
      "UPDATE replay SET cursor=?, cancelled=?, revision=revision+1 WHERE id=1 AND revision=?"
    ) { stmt in
      guard sqlite3_bind_int64(stmt, 1, Int64(position)) == SQLITE_OK,
        sqlite3_bind_int(stmt, 2, next == .cancelled ? 1 : 0) == SQLITE_OK,
        sqlite3_bind_int64(stmt, 3, revision) == SQLITE_OK
      else { throw failure }
      try end(stmt)
      guard sqlite3_changes(db) == 1 else { throw ReplayError.invalidCheckpoint }
    }
    revision += 1
    cursor = position
    phase = next
  }

  func advance(sequence: Int) throws {
    guard transcript.events.indices.contains(sequence) else {
      throw ReplayError.invalidOrder(sequence)
    }
    let next = try phase.next(
      cursor: cursor, sequence: sequence, event: transcript.events[sequence].kind)
    try commit(cursor + 1, next)
  }

  func cancel() throws {
    try commit(cursor, phase.next(cursor: cursor, sequence: cursor, event: .cancel))
  }

  func restart() throws { try commit(0, .streaming) }
}
