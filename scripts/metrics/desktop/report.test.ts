import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";

import { compare, Metrics, order, roleOf, summarize, workload, workloads } from "./report.ts";

const mib = 1024 ** 2;
const valid = Schema.is(Metrics);
const roles = [
  "main",
  "gpu",
  "renderer",
  "bun",
  "helper",
  "replay",
  "replay",
  "replay",
  "replay",
  "project",
] as const;
const screen = {
  width: 1512,
  height: 982,
  scale: 2,
  innerWidth: 1200,
  innerHeight: 780,
  outerWidth: 1200,
  outerHeight: 800,
};
const status = order.map((_, i) => (i < 4 ? "running" : "completed"));
const session = (start: number, bytes: number, ms = 100) => ({
  root: 1,
  startedAt: 1 + start * 90_000,
  machine: { load1: 2, minutes: 1, otherCpuCores: null },
  electron: "44",
  before: status,
  after: status,
  switches: order.map((index, i) => ({ index, atMs: 500 + i * 3000, ms })),
  samples: Array.from({ length: 61 }, (_, i) => ({
    atMs: i * 1000,
    screen,
    windows: 1,
    footprintBytes: bytes,
    processes: roles.map((role, j) => ({
      pid: j + 1,
      ppid: j ? 1 : 0,
      name: role,
      role,
      startTimeMicros: 50 + j,
      cpuMs: i * 10,
      footprintBytes: j === 0 ? bytes - 4 * mib : mib,
    })),
  })),
});
const side = (candidate: boolean, bytes: number[], ms = 100) => ({
  workload,
  host: "Mac",
  cpus: 10,
  node: "v26",
  transcripts: Array(3).fill("d".repeat(64)).join("/"),
  build: {
    version: "test",
    t3codeCommitHash: "d0a1c9093ddc",
    backend: "bun-server/mncode-server" as const,
    digest: Array(5)
      .fill((candidate ? "a" : "b").repeat(64))
      .join("/"),
  },
  runs: bytes.map((n, i) => session(2 * i + Number(candidate !== (i % 2 === 1)), n, ms)),
});

it("sums the owned tree at each instant and rejects RSS substitution, dropped helpers and incomplete loads", () => {
  const data = side(false, [2497 * mib]);
  const run = data.runs[0]!;
  const first = run.samples[0]!;
  for (const [i, sample] of run.samples.entries()) {
    sample.footprintBytes += i * mib;
    sample.processes[0]!.footprintBytes += i * mib;
  }
  expect(summarize(run)?.footprintMiB).toEqual({ median: 2527, p95: 2554, peak: 2557 });
  const change = (patch: Partial<typeof first>) =>
    summarize({ ...run, samples: [{ ...first, ...patch }, ...run.samples.slice(1)] });
  expect(change({ footprintBytes: 1264 * mib })).toBeNull();
  expect(
    change({
      processes: first.processes.filter((p) => p.role !== "helper"),
      footprintBytes: 2496 * mib,
    }),
  ).toBeNull();
  expect(change({ atMs: 900 })).toBeNull();
  expect(change({ windows: 2 })).toBeNull();
  expect(summarize({ ...run, after: status.map(() => "completed") })).toBeNull();
  expect(summarize({ ...run, samples: run.samples.slice(1) })).toBeNull();
  expect(valid(data)).toBe(true);
  first.processes[1]!.footprintBytes = 0;
  expect(valid(data)).toBe(false);
});

it("requires five alternating pairs beyond A/A noise, four strictly below 1536 MiB and at most 5% p95 latency regression", () => {
  const limit = 1536 * mib;
  const control = side(false, Array(5).fill(1800 * mib));
  const noise = [
    side(false, [1800 * mib]),
    { ...side(false, [1801 * mib]), runs: [session(1, 1801 * mib)] },
  ] as const;
  const below = side(true, [limit, limit - 1, limit - 1, limit - 1, limit - 1], 105);
  expect(compare(control, below, noise)?.activePass).toBe(true);
  const alreadyBelow = side(false, Array(5).fill(991 * mib));
  const improved = side(true, Array(5).fill(880 * mib));
  expect(compare(alreadyBelow, improved, noise)).toMatchObject({
    controlAboveLimit: false,
    activePass: false,
  });
  const withinNoise = side(false, Array(5).fill(limit));
  expect(compare(withinNoise, below, noise)?.activePass).toBe(false);
  const spreadControl = side(false, [1540 * mib, 1550 * mib, 1545 * mib, 1545 * mib, 1545 * mib]);
  const withinSpread = side(true, Array(5).fill(1535 * mib));
  expect(compare(spreadControl, withinSpread, noise)?.noiseMiB).toBe(10);
  expect(compare(spreadControl, withinSpread, noise)?.activePass).toBe(false);
  const busy = side(true, Array(5).fill(limit - 1));
  busy.runs[0]!.machine.load1 = 10;
  expect(compare(control, busy, noise)?.activePass).toBe(false);
  expect(compare(control, side(true, Array(5).fill(limit)), noise)?.activePass).toBe(false);
  expect(
    compare(control, side(true, [limit, limit, limit - 1, limit - 1, limit - 1]), noise)
      ?.activePass,
  ).toBe(false);
  expect(compare(control, side(true, Array(5).fill(limit - 1), 106), noise)?.activePass).toBe(
    false,
  );
  expect(compare(control, below)?.activePass).toBe(false);
  expect(compare(...noise)?.activePass).toBe(false);
  expect(compare(control, { ...below, transcripts: "changed" }, noise)).toBeNull();
  expect(compare(control, { ...below, runs: below.runs.toReversed() }, noise)).toBeNull();
  below.runs[2]!.electron = "43";
  expect(compare(control, below, noise)).toBeNull();
});

it("classifies Electron 44 unsuffixed GPU and renderer helpers via --type switch with name fallback", () => {
  const node = "/usr/local/bin/node";
  const server = "/app/Contents/Resources/bun-server/mncode-server";
  const appRoot = "/app/Contents";
  const helper = "/app/Contents/Frameworks/mncode Helper.app/Contents/MacOS/mncode Helper";
  expect(
    roleOf(helper, "mncode Helper", node, server, `${helper} --type=gpu-process`, appRoot),
  ).toBe("gpu");
  expect(roleOf(helper, "mncode Helper", node, server, `${helper} --type=renderer`, appRoot)).toBe(
    "renderer",
  );
  expect(roleOf(helper, "mncode Helper", node, server, `${helper} --type=utility`, appRoot)).toBe(
    "helper",
  );
  expect(roleOf("/usr/bin/other", "other", node, server, "other --type=gpu-process", appRoot)).toBe(
    "helper",
  );
  expect(roleOf("/app/mncode Helper (GPU)", "mncode Helper (GPU)", node, server, "")).toBe("gpu");
  expect(
    roleOf("/app/mncode Helper (Renderer)", "mncode Helper (Renderer)", node, server, ""),
  ).toBe("renderer");
  expect(roleOf(server, "mncode-server", node, server, server)).toBe("bun");
  expect(roleOf(node, "node", node, server, `${node} replay.js`)).toBe("replay");
  expect(roleOf("/usr/bin/git", "git", node, server, "git status")).toBe("project");
});

it("validates floating-preview sessions with three windows, three renderers, and matching preview hashes", () => {
  const pipRoles = [
    "main",
    "gpu",
    "renderer",
    "renderer",
    "renderer",
    "bun",
    "helper",
    "replay",
    "replay",
    "replay",
    "replay",
    "project",
  ] as const;
  const twoRendererRoles = pipRoles.filter((_, i) => i !== 4);
  const previewHash = "f".repeat(64);
  const pipSession = (
    start: number,
    bytes: number,
    windows = 3,
    psRoles: readonly (typeof roles)[number][] = pipRoles,
  ) => ({
    ...session(start, bytes),
    samples: Array.from({ length: 61 }, (_, i) => ({
      atMs: i * 1000,
      screen,
      windows,
      footprintBytes: bytes,
      processes: psRoles.map((role, j) => ({
        pid: j + 1,
        ppid: j ? 1 : 0,
        name: role,
        role,
        startTimeMicros: 50 + j,
        cpuMs: i * 10,
        footprintBytes:
          j === 0
            ? bytes - (psRoles.filter((r) => r !== "replay" && r !== "project").length - 1) * mib
            : mib,
      })),
    })),
  });
  const pipSide = (
    candidate: boolean,
    bytes: number[],
    hash: string | null = previewHash,
    windows = 3,
    psRoles: readonly (typeof roles)[number][] = pipRoles,
  ) => ({
    ...side(candidate, bytes),
    workload: workloads["floating-preview"],
    ...(hash === null ? {} : { previewHash: hash }),
    runs: bytes.map((n, i) =>
      pipSession(2 * i + Number(candidate !== (i % 2 === 1)), n, windows, psRoles),
    ),
  });
  const limit = 1536 * mib;
  const control = pipSide(false, Array(5).fill(1800 * mib));
  const candidate = pipSide(true, [limit, limit - 1, limit - 1, limit - 1, limit - 1]);
  const noise = [
    pipSide(false, [1800 * mib]),
    { ...pipSide(false, [1801 * mib]), runs: [pipSession(1, 1801 * mib)] },
  ] as const;
  expect(valid(control)).toBe(true);
  expect(summarize(control.runs[0]!, workloads["floating-preview"].scenario)).not.toBeNull();
  expect(compare(control, candidate, noise)?.activePass).toBe(true);
  // Missing a page (e.g. closed PiP window or detached webview) breaks floating-preview.
  const closedPip = pipSide(false, [1800 * mib], previewHash, 2);
  expect(summarize(closedPip.runs[0]!, workloads["floating-preview"].scenario)).toBeNull();
  // Fewer than three renderers breaks floating-preview.
  const twoRenderers = pipSide(false, [1800 * mib], previewHash, 3, twoRendererRoles);
  expect(summarize(twoRenderers.runs[0]!, workloads["floating-preview"].scenario)).toBeNull();
  // Missing or mismatched previewHash fails comparison.
  expect(
    compare(
      pipSide(false, Array(5).fill(1800 * mib), null),
      pipSide(true, Array(5).fill(limit - 1), null),
      noise,
    ),
  ).toBeNull();
  expect(
    compare(control, pipSide(true, Array(5).fill(limit - 1), "e".repeat(64)), noise),
  ).toBeNull();
  // Mixing active and floating-preview (directly or as --noise) fails comparison.
  const activeNoise = [
    side(false, [1800 * mib]),
    { ...side(false, [1801 * mib]), runs: [session(1, 1801 * mib)] },
  ] as const;
  expect(compare(side(false, Array(5).fill(1800 * mib)), candidate, noise)).toBeNull();
  expect(compare(control, candidate, activeNoise)?.activePass).toBe(false);
  expect(compare(control, candidate, activeNoise)?.noiseMiB).toBeNull();
});
