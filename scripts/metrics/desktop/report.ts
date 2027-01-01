import * as Schema from "effect/Schema";

import { MachineState, loadWarnings, median, percentile } from "../core/report.ts";

const baseWorkload = {
  seed: 1536,
  threads: 20,
  streaming: 4,
  heavyTurns: 12,
  warmupMs: 10_000,
  seconds: 60,
  hz: 1,
} as const;
export const workloads = {
  active: {
    ...baseWorkload,
    scenario: "replay/bench-heavy+bench-stream/sidebar-enter/v2",
  },
  "floating-preview": {
    ...baseWorkload,
    scenario: "replay/bench-heavy+bench-stream/floating-preview-pip/v1",
  },
} as const;
export type WorkloadProfile = keyof typeof workloads;
export const workload = workloads.active;
export const order = Array.from(
  { length: workload.threads },
  (_, i) => (workload.seed + i * 7) % workload.threads,
);

const positive = Schema.Int.check(Schema.isGreaterThan(0));
const Process = Schema.Struct({
  pid: positive,
  ppid: Schema.Int,
  startTimeMicros: positive,
  name: Schema.NonEmptyString,
  role: Schema.Literals(["main", "gpu", "renderer", "bun", "helper", "replay", "project"]),
  footprintBytes: positive,
  cpuMs: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
});
export type Process = typeof Process.Type;
const included = (p: Process) => p.role !== "replay" && p.role !== "project";
export const total = (rows: readonly Process[]) =>
  rows.reduce((sum, p) => sum + (included(p) ? p.footprintBytes : 0), 0);

export const Screen = Schema.Struct({
  width: positive,
  height: positive,
  scale: Schema.Finite.check(Schema.isGreaterThan(0)),
  innerWidth: positive,
  innerHeight: positive,
  outerWidth: positive,
  outerHeight: positive,
});
export const Session = Schema.Struct({
  startedAt: positive,
  root: positive,
  machine: MachineState,
  electron: Schema.NonEmptyString,
  before: Schema.Array(Schema.String),
  after: Schema.Array(Schema.String),
  switches: Schema.Array(
    Schema.Struct({ index: Schema.Int, atMs: Schema.Finite, ms: Schema.Finite }),
  ),
  samples: Schema.Array(
    Schema.Struct({
      atMs: Schema.Finite,
      screen: Screen,
      windows: positive,
      processes: Schema.Array(Process),
      footprintBytes: positive,
    }),
  ),
});
export type Session = typeof Session.Type;
export const Metrics = Schema.Struct({
  workload: Schema.Struct({
    seed: Schema.Literal(workload.seed),
    threads: Schema.Literal(workload.threads),
    streaming: Schema.Literal(workload.streaming),
    heavyTurns: Schema.Literal(workload.heavyTurns),
    warmupMs: Schema.Literal(workload.warmupMs),
    seconds: Schema.Literal(workload.seconds),
    hz: Schema.Literal(workload.hz),
    scenario: Schema.Literals([workloads.active.scenario, workloads["floating-preview"].scenario]),
  }),
  previewHash: Schema.optional(Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/))),
  host: Schema.NonEmptyString,
  cpus: positive,
  node: Schema.NonEmptyString,
  transcripts: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}(\/[a-f0-9]{64}){2}$/)),
  build: Schema.Struct({
    version: Schema.NonEmptyString,
    t3codeCommitHash: Schema.String.check(Schema.isPattern(/^[0-9a-f]{12,40}$/)),
    digest: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}(\/[a-f0-9]{64}){4}$/)),
    backend: Schema.Literal("bun-server/mncode-server"),
  }),
  runs: Schema.Array(Session),
});
export type Metrics = typeof Metrics.Type;

const mib = 1024 ** 2;
const limitMiB = 1536;
const describe = (values: number[]) => ({
  median: median(values)!,
  p95: percentile(values, 95)!,
  peak: Math.max(...values),
});

type Scenario = Metrics["workload"]["scenario"];
// CDP reports the main window, the preview <webview>, and the native PiP BrowserWindow as 3 pages.
const scenarioSpec = (scenario: Scenario) =>
  scenario === workloads["floating-preview"].scenario
    ? ({ windows: 3, minRenderers: 3, requiresPreviewHash: true } as const)
    : ({ windows: 1, minRenderers: 1, requiresPreviewHash: false } as const);

function completeTree(rows: readonly Process[], root: number, minRenderers = 1) {
  const names = new Map(rows.map((p) => [p.pid, p]));
  if (names.size !== rows.length || names.get(root)?.role !== "main") return false;
  for (const p of rows) {
    let parent = p.pid;
    for (let i = 0; parent !== root && i < names.size; i++) parent = names.get(parent)?.ppid ?? 0;
    if (parent !== root) return false;
  }
  const count = (role: Process["role"]) => rows.filter((p) => p.role === role).length;
  return (
    count("main") === 1 &&
    count("bun") === 1 &&
    count("renderer") >= minRenderers &&
    count("gpu") > 0 &&
    count("helper") > 0 &&
    count("replay") >= workload.streaming
  );
}

const statesMatch = (state: readonly string[]) =>
  state.length === order.length &&
  state.every((s, i) => s === (i < workload.streaming ? "running" : "completed"));

const identities = (ps: readonly Process[]) =>
  ps
    .map((p) => [p.pid, p.ppid, p.startTimeMicros, p.name, p.role].join(":"))
    .sort()
    .join("|");

export function summarize(run: Session, scenario: Scenario = workload.scenario) {
  const spec = scenarioSpec(scenario);
  const { samples, switches } = run;
  if (
    samples.length !== workload.seconds + 1 ||
    switches.length !== order.length ||
    !statesMatch(run.before) ||
    !statesMatch(run.after)
  )
    return null;
  if (
    switches.some(
      (s, i) =>
        s.index !== order[i] ||
        s.ms <= 0 ||
        Math.abs(s.atMs - (500 + i * 3000)) > 250 ||
        s.atMs + s.ms > (i + 1) * 3000,
    )
  )
    return null;
  const first = samples[0]!;
  const last = samples.at(-1)!;
  if (
    !completeTree(first.processes, run.root, spec.minRenderers) ||
    last.atMs < workload.seconds * 1000
  )
    return null;
  const expected = identities(first.processes);
  const cpu = (s: typeof first) =>
    s.processes.reduce((sum, p) => sum + (included(p) ? p.cpuMs : 0), 0);
  for (const [i, s] of samples.entries()) {
    if (
      Math.abs(s.atMs - i * 1000) > 250 ||
      s.windows !== spec.windows ||
      JSON.stringify(s.screen) !== JSON.stringify(first.screen) ||
      identities(s.processes) !== expected ||
      total(s.processes) !== s.footprintBytes ||
      (i && cpu(s) < cpu(samples[i - 1]!))
    )
      return null;
  }
  return {
    footprintMiB: describe(samples.map((s) => s.footprintBytes / mib)),
    switchMs: describe(switches.map((s) => s.ms)),
    cpuCores: (cpu(last) - cpu(first)) / (last.atMs - first.atMs),
    roles: Object.fromEntries(
      [...new Set(first.processes.map((p) => p.role))].map((role) => [
        role,
        {
          count: first.processes.filter((p) => p.role === role).length,
          medianMiB: median(
            samples.map(
              (s) =>
                s.processes.reduce((n, p) => n + (p.role === role ? p.footprintBytes : 0), 0) / mib,
            ),
          ),
        },
      ]),
    ),
  };
}

function sameSetup(a: Metrics, b: Metrics) {
  const reference = a.runs[0];
  const topology = (run?: Session) =>
    run?.samples[0]?.processes
      .map((p) => p.role)
      .sort()
      .join(",");
  return (
    a.workload.scenario === b.workload.scenario &&
    (a.previewHash ?? "") === (b.previewHash ?? "") &&
    a.host === b.host &&
    a.cpus === b.cpus &&
    a.node === b.node &&
    a.transcripts === b.transcripts &&
    b.runs.every(
      (run) =>
        run.electron === reference?.electron &&
        run.machine.load1 !== null &&
        topology(run) === topology(reference) &&
        JSON.stringify(run.samples[0]?.screen) === JSON.stringify(reference.samples[0]?.screen),
    )
  );
}

function pairReport(a: Metrics, b: Metrics) {
  const aa = a.build.digest === b.build.digest;
  const pairs = aa ? 1 : 5;
  const spec = scenarioSpec(a.workload.scenario);
  const hashValid = (side: Metrics) =>
    spec.requiresPreviewHash ? side.previewHash !== undefined : side.previewHash === undefined;
  if (
    a.runs.length !== pairs ||
    b.runs.length !== pairs ||
    !hashValid(a) ||
    !hashValid(b) ||
    !sameSetup(a, a) ||
    !sameSetup(a, b)
  )
    return null;
  let previous = 0;
  for (let i = 0; i < pairs; i++) {
    for (const run of i % 2 ? [b.runs[i]!, a.runs[i]!] : [a.runs[i]!, b.runs[i]!]) {
      if (run.startedAt < previous) return null;
      previous = run.startedAt + workload.seconds * 1000;
    }
  }
  const sides = [a, b].map((side) => {
    const runs = side.runs
      .map((run) => summarize(run, side.workload.scenario))
      .filter((r) => r !== null);
    const medians = runs.map((r) => r.footprintMiB.median);
    return {
      runs,
      medianMiB: median(medians),
      below: medians.filter((n) => n < limitMiB).length,
      switchMs: describe(side.runs.flatMap((run) => run.switches.map((s) => s.ms))),
      warnings: loadWarnings(side.build.t3codeCommitHash, {
        meta: { cpus: side.cpus },
        runs: side.runs,
      }),
    };
  });
  const [control, candidate] = sides;
  if (!control || !candidate || sides.some((s) => s.runs.length !== pairs)) return null;
  const deltaMiB = candidate.medianMiB! - control.medianMiB!;
  const p95Ratio = candidate.switchMs.p95 / control.switchMs.p95;
  return {
    mode: aa ? "A/A" : "A/B",
    control,
    candidate,
    deltaMiB,
    p95Ratio,
    quiet: sides.every((s) => !s.warnings.length),
  };
}

export function roleOf(
  file: string,
  name: string,
  node: string,
  server: string,
  args: string,
  appRoot?: string,
): Process["role"] {
  if (file === server) return "bun";
  if (file === node) return "replay";
  // Electron 44 launches the GPU helper from the unsuffixed "mncode Helper" bundle, so the
  // "(GPU)" name is gone; the --type switch is the reliable discriminator for bundle binaries.
  const inBundle = !appRoot || file.startsWith(appRoot + "/");
  const type = inBundle ? /--type=([\w-]+)/.exec(args)?.[1] : undefined;
  if (type === "gpu-process" || name.endsWith("(GPU)")) return "gpu";
  if (type === "renderer" || name.endsWith("(Renderer)")) return "renderer";
  return /^(git|rg|zsh|bash|sh)$/.test(name) ? "project" : "helper";
}

export function compare(a: Metrics, b: Metrics, noise?: readonly [Metrics, Metrics]) {
  const result = pairReport(a, b);
  if (!result) return null;
  const calibration = noise?.every(
    (side) => sameSetup(a, side) && side.build.digest === a.build.digest,
  )
    ? pairReport(...noise)
    : null;
  const controlMedians = result.control.runs.map((r) => r.footprintMiB.median);
  const controlSpreadMiB =
    controlMedians.length > 1 ? Math.max(...controlMedians) - Math.min(...controlMedians) : 0;
  const noiseMiB = calibration?.quiet
    ? Math.max(Math.abs(calibration.deltaMiB), controlSpreadMiB)
    : null;
  // A control already under the limit means this load never needed the reduction being credited.
  const controlAboveLimit = result.control.medianMiB! >= limitMiB;
  return {
    ...result,
    noiseMiB,
    controlAboveLimit,
    activePass:
      result.mode === "A/B" &&
      controlAboveLimit &&
      result.quiet &&
      noiseMiB !== null &&
      result.deltaMiB < -noiseMiB &&
      result.p95Ratio <= 1.05 &&
      result.candidate.below >= 4 &&
      result.candidate.medianMiB! < limitMiB,
  };
}
