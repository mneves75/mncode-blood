import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import { nextEarlierHistoryContinuationBudget } from "../../packages/client-runtime/src/state/threadHistoryMerge.ts";

const { instance } = await WebAssembly.instantiate(NodeFS.readFileSync(process.argv[2]));
const core = instance.exports;
core.__wasm_call_ctors();
const lines = NodeFS.readFileSync(process.argv[3], "utf8").trimEnd().split("\n");
const width = Math.max(...lines.map((line) => Buffer.byteLength(line)));
const capacity = 8 + 2 * width;
const mem = core.blood_alloc(capacity, 16) >>> 0;
NodeAssert.ok(mem);
const input = mem + 8;
const output = input + width;
const decoder = new TextDecoder("utf-8", { fatal: true });
function decode(line) {
  const bytes = new TextEncoder().encode(line);
  new Uint8Array(core.memory.buffer, input, width).set(bytes);
  const kind = core.mn_decode(input, bytes.length, output, width, mem, mem + 4);
  const [idSize, size] = new Uint32Array(core.memory.buffer, mem, 2);
  const payload = new Uint8Array(core.memory.buffer, output, size);
  return [
    kind,
    decoder.decode(payload.subarray(0, idSize)),
    decoder.decode(payload.subarray(idSize)),
  ];
}

let phase = 1;
for (const [i, line] of lines.entries()) {
  const frame = JSON.parse(line).frame;
  const update = frame?.params?.update;
  const kind = { agent_message_chunk: 1, tool_call: 2, tool_call_update: 3 }[update?.sessionUpdate];
  const expected = kind ?? (i === 0 ? 6 : i === 1 ? 7 : 4);
  const event = decode(line);
  NodeAssert.deepEqual(event, [
    expected,
    update?.toolCallId ?? "",
    update?.content?.text ?? update?.title ?? update?.rawOutput ?? "",
  ]);
  if (i >= 2) {
    phase = core.mn_transition(phase, i - 2, i - 2, event[0]);
    NodeAssert.ok(phase > 0);
  }
}
NodeAssert.equal(phase, 3);
NodeAssert.equal(decode(lines[2].slice(0, -1))[0], -1);
NodeAssert.equal(decode(lines[2].replace("dev-replay-session", "other"))[0], -1);
NodeAssert.equal(decode("{}{}")[0], -1);

function scan(text) {
  const units = new Uint16Array(core.memory.buffer, input, text.length);
  for (let i = 0; i < text.length; i++) units[i] = text.charCodeAt(i);
  return core.mn_scan_log(input, text.length);
}
NodeAssert.equal(scan("😀\x1b[0m\n"), 7);
NodeAssert.equal(scan("WAIT\rDONE"), -1);
NodeAssert.equal(scan("\x1b[3"), -1);

const user = { type: "user_message" };
const steer = { ...user, inputIntent: "steer" };
const pagesToVerify = [
  [],
  [{ type: "notification" }],
  [{ type: "assistant_message", text: "Olá 👋" }],
  [user],
  [steer],
  [{ ...steer, createdBy: "user" }],
  [{ ...steer, inputIntent: "promoted_queued_to_steer" }],
  [{ type: "assistant_message" }, user],
];
let cases = 0;
for (const rows of pagesToVerify) {
  const items = rows.map((item) => ({ item }));
  const json = JSON.stringify(items);
  const encoded = new TextEncoder().encode(json);
  new Uint8Array(core.memory.buffer, input, width).set(encoded);
  for (const detached of [false, true])
    for (const hasMoreHistory of [false, true])
      for (const hasEarlierUserMessage of [false, true])
        for (const pages of [0, 14, 15])
          for (const count of [0, 3998, 3999])
            for (const remaining of [0, 1, 2, 3]) {
              const budget = { pages, items: count, bytes: 8388608 - json.length - remaining };
              const page = { detached, hasMoreHistory, hasEarlierUserMessage, items };
              const continuation = nextEarlierHistoryContinuationBudget(page, budget);
              NodeAssert.equal(
                core.mn_history(
                  input,
                  encoded.length,
                  !detached && hasMoreHistory,
                  hasEarlierUserMessage,
                  pages,
                  count,
                  budget.bytes,
                ),
                Number(continuation !== null),
              );
              cases++;
            }
}
core.blood_free(mem, capacity);
console.log(
  `Wasm: ${lines.length} frames, ${cases} history decisions, terminal boundaries and malformed inputs verified`,
);
