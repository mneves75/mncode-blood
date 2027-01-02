import SwiftUI

@MainActor
@Observable
final class Player {
  let store: ReplayStore
  var playing = false
  private(set) var cursor: Int
  private(set) var phase: Phase
  private(set) var error: String?

  init(_ store: ReplayStore) {
    self.store = store
    cursor = store.cursor
    phase = store.phase
  }

  var active: Bool { phase == .streaming || phase == .command }

  func update(_ write: () throws -> Void) {
    do {
      try write()
      cursor = store.cursor
      phase = store.phase
      if !active { playing = false }
    } catch {
      playing = false
      self.error = "O replay mudou ou não pôde ser salvo. Reabra para recuperar a última posição."
    }
  }

  func step() { update { try store.advance(sequence: cursor) } }

  var status: String {
    switch phase {
    case .finished: "Concluído"
    case .cancelled: "Cancelado"
    case .streaming, .command: playing ? "Reproduzindo" : "Pausado"
    }
  }
}

struct Timeline: View {
  @State var player: Player
  @State private var follow = true
  private var events: [Event] { player.store.transcript.events }

  var body: some View {
    VStack(spacing: 0) {
      HStack {
        VStack(alignment: .leading, spacing: 4) {
          Text("Resposta do agente").font(.title2.bold())
          Text("Gravação de teste · Nenhum comando será executado.").foregroundStyle(.secondary)
        }
        Spacer()
        Toggle("Seguir resposta", isOn: $follow)
      }.padding()
      Divider()
      ScrollViewReader { proxy in
        ScrollView {
          LazyVStack(alignment: .leading, spacing: 0) {
            ForEach(0..<player.cursor, id: \.self) { index in
              row(events[index]).id(index)
            }
          }.padding(.horizontal, 22).padding(.bottom, 16)
        }
        .textSelection(.enabled)
        .overlay {
          if player.cursor == 0 && player.active {
            ContentUnavailableView(
              "Pronto para começar", systemImage: "play.rectangle",
              description: Text(
                "Use a barra de espaço para reproduzir ou a seta direita para avançar."))
          } else if player.cursor == 0 {
            ContentUnavailableView("Replay cancelado", systemImage: "stop.circle")
          }
        }
        .onChange(of: player.cursor, initial: true) {
          if follow && player.cursor > 0 { proxy.scrollTo(player.cursor - 1, anchor: .bottom) }
        }
        .onChange(of: follow) {
          if follow && player.cursor > 0 { proxy.scrollTo(player.cursor - 1, anchor: .bottom) }
        }
      }
      if let error = player.error { Text(error).foregroundStyle(.red).padding() }
      Divider()
      HStack {
        if player.active {
          Button(
            player.playing ? "Pausar" : "Reproduzir",
            systemImage: player.playing ? "pause.fill" : "play.fill"
          ) {
            player.playing.toggle()
          }.keyboardShortcut(.space, modifiers: []).buttonStyle(.borderedProminent)
          Button("Avançar", systemImage: "forward.frame") { player.step() }
            .keyboardShortcut(.rightArrow, modifiers: []).disabled(player.playing)
          Button("Cancelar") { player.update { try player.store.cancel() } }
        } else {
          Button("Reiniciar", systemImage: "arrow.counterclockwise") {
            player.update { try player.store.restart() }
          }.keyboardShortcut(.defaultAction)
        }
        Spacer()
        Text("\(player.status) · \(player.cursor) de \(events.count)").monospacedDigit()
      }.padding().disabled(player.error != nil)
    }
    .frame(minWidth: 660, minHeight: 440)
    .task(id: player.playing) {
      while player.playing && !Task.isCancelled {
        do { try await Task.sleep(for: .milliseconds(80)) } catch { return }
        if player.playing && player.active && !Task.isCancelled { player.step() }
      }
    }
  }

  @ViewBuilder private func row(_ event: Event) -> some View {
    switch event.kind {
    case .message:
      Text(event.text.trimmingCharacters(in: .newlines)).lineSpacing(3)
        .padding(.vertical, 14).frame(maxWidth: .infinity, alignment: .leading)
    case .command, .output:
      Text(
        event.kind == .command ? "$ " + event.text : event.text.trimmingCharacters(in: .newlines)
      )
      .font(.system(.body, design: .monospaced))
      .padding(.horizontal, 12).padding(.vertical, 6)
      .frame(maxWidth: .infinity, alignment: .leading).background(.quaternary)
    case .end: Divider().padding(.top, 14)
    default: EmptyView()
    }
  }
}

@main
struct ReplayApp: App {
  private let player: Player?

  init() {
    let directory = Bundle.main.bundleURL.deletingLastPathComponent()
    if let file = Bundle.main.url(forResource: "stream", withExtension: "ndjson"),
      let data = try? Data(contentsOf: file),
      let transcript = try? Transcript(data),
      let store = try? ReplayStore(
        path: directory.appendingPathComponent("replay-\(transcript.digest).sqlite").path,
        transcript: transcript)
    {
      player = Player(store)
    } else {
      player = nil
    }
  }

  var body: some Scene {
    Window("mncode · Replay", id: "replay") {
      if let player {
        Timeline(player: player)
      } else {
        ContentUnavailableView(
          "Não foi possível abrir a gravação", systemImage: "exclamationmark.triangle",
          description: Text("Verifique se a pasta do aplicativo permite salvar o progresso."))
      }
    }.defaultSize(width: 820, height: 640)
  }
}
