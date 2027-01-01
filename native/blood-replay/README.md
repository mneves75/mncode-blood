# Native Replay on macOS

This developer prototype plays the repository’s [recorded ACP turn](../../apps/server/scripts/dev-replay/bench_stream_transcript.ndjson) in a SwiftUI window. Blood decodes the recording and decides which transitions are valid. Swift displays the timeline and stores the committed position in SQLite. Commands and output are text. The player never invokes a shell, connects to a provider or opens the mncode profile.

## Run

On Apple silicon, install Xcode with command line tools and Blood (tested with 0.0.27). From the repository root, run the following command.

```sh
make -C native/blood-replay run
```

Space plays or pauses. Right Arrow advances one event while paused. Cancel stops playback and preserves the visible prefix. Restart starts a new replay after cancellation or completion. Reopening the app restores the saved position, paused. Clear **Seguir resposta** to read older output while playback continues.

The build produces a locally signed `target/Replay.app`. Keep it in a writable directory. A sibling `replay-<sha256>.sqlite` holds one cursor per recording. A concurrent writer with an old revision cannot overwrite a newer cursor. Reopening after a conflict loads the committed position. The app uses a fixed playback cadence and reads the complete recording before playing it.

## Verify the shared core

Use the workspace Node dependencies and put LLVM’s `wasm-ld` on PATH, or set `BLOOD_WASM_LD` to its absolute path.

```sh
make -C native/blood-replay verify
make -C native/blood-replay ios
```

The native check interrupts replay between a command and its result, reopens SQLite, and exercises ordering, cancellation and conflicts. The WebAssembly check compares decoded frames with JavaScript’s JSON parser and history continuation with [the client runtime](../../packages/client-runtime/src/state/threadHistoryMerge.ts). It also checks where the terminal scanner requires the general rendering path. The iOS target cross-links the verification executable for arm64. It requires the iPhoneOS SDK and does not install anything.

The [Blood adapter](../../packages/client-runtime/blood/src/provider.blood) accepts the streaming fixture’s recording format, including one outstanding tool call at a time. It does not implement the live ACP protocol. Recorded outputs have no side effects. This makes recovery by cursor sufficient here. A live provider must separately track persisted intent and delivery, including approvals and interrupted commands.

The production clients still use TypeScript. The native player omits the server, editor, live agents and web views, so its memory use cannot establish the desktop RAM target.
