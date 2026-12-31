#!/usr/bin/env node
import * as Asar from "@electron/asar";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  RESOURCE_MONITOR_PROTOCOL_VERSION,
  ResourceMonitorProcessTableEvent,
} from "@t3tools/contracts/resourceTelemetry";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { chromium, type Page } from "playwright-core";

import { run } from "../../scenarios/shell.ts";
import { prepareHome, SCENARIO_MACHINE_ENV } from "../../scenarios/start-app.ts";
import { MetricsError, nowMs, runAbRounds, watchMachine } from "../core/run.ts";
import {
  Metrics,
  order,
  type Process,
  Screen,
  type Session,
  compare,
  total,
  workload,
} from "./report.ts";

const json = <S extends Schema.Top>(schema: S) =>
  Schema.decodeUnknownEffect(Schema.fromJsonString(schema));
const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const encodeMetrics = Schema.encodeEffect(Schema.fromJsonString(Metrics));
const read = Effect.fn("desktop.read")(function* (file: string) {
  return yield* (yield* FileSystem.FileSystem)
    .readFileString(file)
    .pipe(Effect.flatMap(json(Metrics)));
});
const backend = "bun-server/mncode-server";
const replay = new URL("../../../apps/server/scripts/dev-replay-agent.ts", import.meta.url);
const browserStep = <T>(message: string, step: () => Promise<T>) =>
  Effect.tryPromise({ try: step, catch: () => new MetricsError({ message }) });

const sha256 = Effect.fn("desktop.sha256")(function* (files: string[]) {
  const { stdout } = yield* run("shasum", ["-a", "256", ...files]);
  return stdout
    .trim()
    .split("\n")
    .map((line) => line.split(" ")[0])
    .join("/");
});

const artifact = Effect.fn("desktop.artifact")(function* (app: string) {
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const contents = path.join(yield* fs.realPath(app), "Contents");
  if (contents.startsWith("/Applications/") || !contents.endsWith(".app/Contents")) {
    return yield* new MetricsError({ message: "Pass an isolated macOS .app build directory." });
  }
  const resources = path.join(contents, "Resources");
  const asar = path.join(resources, "app.asar");
  const manifest = yield* json(
    Schema.Struct({ version: Schema.String, t3codeCommitHash: Schema.String }),
  )(Asar.extractFile(asar, "package.json").toString());
  const binary = (yield* run("plutil", [
    "-extract",
    "CFBundleExecutable",
    "raw",
    path.join(contents, "Info.plist"),
  ])).stdout.trim();
  const electron = (yield* run("plutil", [
    "-extract",
    "CFBundleVersion",
    "raw",
    path.join(contents, "Frameworks/Electron Framework.framework/Resources/Info.plist"),
  ])).stdout.trim();
  const executable = path.join(contents, "MacOS", binary);
  const server = path.join(resources, backend);
  const monitor = path.join(resources, "resource-monitor/t3-resource-monitor");
  const digest = yield* sha256([
    asar,
    server,
    executable,
    monitor,
    path.join(resources, "bun-server/client/index.html"),
  ]);
  return {
    executable,
    server,
    monitor,
    electron,
    build: { ...manifest, digest, backend } as const,
  };
});
type App = Effect.Success<ReturnType<typeof artifact>>;

export function roleOf(
  file: string,
  name: string,
  node: string,
  server: string,
  args: string,
): Process["role"] {
  if (file === server) return "bun";
  if (file === node) return "replay";
  // Electron 44 launches the GPU helper from the unsuffixed "mncode Helper" bundle, so the
  // "(GPU)" name is gone; the --type switch is the reliable discriminator.
  const type = /--type=([\w-]+)/.exec(args)?.[1];
  if (type === "gpu-process" || name.endsWith("(GPU)")) return "gpu";
  if (type === "renderer" || name.endsWith("(Renderer)")) return "renderer";
  return /^(git|rg|zsh|bash|sh)$/.test(name) ? "project" : "helper";
}

export const readTree = Effect.fn("desktop.readTree")(function* (
  app: Pick<App, "monitor" | "server">,
  root: number,
  node: string,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const version = RESOURCE_MONITOR_PROTOCOL_VERSION;
  const commands = [
    { version, type: "configure", rootPid: root, sampleIntervalMs: 0 },
    { version, type: "processTable", requestId: "desktop", identities: true, footprints: true },
    { version, type: "shutdown" },
  ]
    .map((c) => encode(c) + "\n")
    .join("");
  const lines = yield* spawner.string(
    ChildProcess.make(app.monitor, [], {
      stdin: Stream.make(new TextEncoder().encode(commands)),
    }),
  );
  const { processes } = yield* json(ResourceMonitorProcessTableEvent)(
    lines.trim().split("\n").at(-1)!,
  );
  if (!processes.some((p) => p.pid === root))
    return yield* new MetricsError({ message: "Lost desktop process" });
  const pids = processes.map((p) => p.pid).join(",");
  const ps = yield* run("/bin/ps", ["-ww", "-p", pids, "-o", "pid=,time=,comm="]);
  const argsOut = yield* run("/bin/ps", ["-ww", "-p", pids, "-o", "pid=,args="]);
  const argOf = new Map(
    argsOut.stdout
      .trim()
      .split("\n")
      .map((line) => {
        const [, pid, args] = /^\s*(\d+)\s+(.+)$/.exec(line) ?? [];
        return [Number(pid), args ?? ""];
      }),
  );
  const details = new Map(
    ps.stdout
      .trim()
      .split("\n")
      .map((line) => {
        const [, pid, minutes, seconds, file] =
          /^\s*(\d+)\s+(\d+):([\d.]+)\s+(.+)$/.exec(line) ?? [];
        return [
          Number(pid),
          { file, cpuMs: Math.round((Number(minutes) * 60 + Number(seconds)) * 1000) },
        ];
      }),
  );
  const rows: Process[] = [];
  for (const { pid, ppid, footprintBytes, startTimeMicros } of processes) {
    const detail = details.get(pid);
    if (!detail?.file || !footprintBytes || !startTimeMicros || !Number.isFinite(detail.cpuMs)) {
      return yield* new MetricsError({
        message: "Missing physical footprint or process identity for PID " + pid,
      });
    }
    const { file, cpuMs } = detail;
    const name = file.split("/").at(-1)!;
    const role = pid === root ? "main" : roleOf(file, name, node, app.server, argOf.get(pid) ?? "");
    rows.push({ pid, ppid, footprintBytes, startTimeMicros, name, role, cpuMs });
  }
  return rows;
});

export const seed = Effect.fn("desktop.seed")(function* (
  server: string,
  { home, base, env }: Effect.Success<ReturnType<typeof profile>>,
) {
  const cli = (...args: string[]) => run(server, [...args, "--base-dir", base], { env, cwd: home });
  const project = home + "/project";
  yield* cli("project", "add", project);
  const launch = Effect.fn("desktop.launch")(function* (index: number) {
    const streaming = index < workload.streaming;
    const title = "RAM " + workload.seed + " / " + index;
    const { stdout } = yield* cli(
      "thread",
      "start",
      project,
      title,
      "--title",
      title,
      "--provider",
      "devReplay",
      "--model",
      streaming ? "bench-stream" : "bench-heavy",
      ...(streaming ? [] : ["--wait"]),
      "--json",
    ).pipe(
      Effect.retry({
        while: (e) => e.message.includes("not advertised"),
        schedule: Schedule.spaced("1 second"),
        times: 20,
      }),
    );
    const { threadId } = yield* json(Schema.Struct({ threadId: Schema.String }))(stdout);
    if (index === workload.streaming) {
      for (let turn = 2; turn <= workload.heavyTurns; turn++) {
        yield* cli("thread", "send", threadId, title + " / " + turn, "--wait", "--json");
      }
    }
    return threadId;
  });
  const indexes = [...order].sort((a, b) => a - b);
  const completed = yield* Effect.forEach(indexes.slice(workload.streaming), launch, {
    concurrency: 4,
  });
  const active = yield* Effect.forEach(indexes.slice(0, workload.streaming), launch, {
    concurrency: 4,
  });
  const ids = [...active, ...completed];
  const status = Effect.gen(function* () {
    const { stdout } = yield* cli("thread", "list", "--project", project, "--json");
    const list = yield* json(
      Schema.Array(Schema.Struct({ threadId: Schema.String, status: Schema.String })),
    )(stdout);
    if (list.length !== ids.length || new Set(ids).size !== ids.length) {
      return yield* new MetricsError({ message: "Unexpected thread count" });
    }
    return ids.map((id) => list.find((t) => t.threadId === id)?.status ?? "missing");
  });
  return { ids, status };
});

const sidebarRow = (page: Page, id: string) =>
  page.locator(`li[data-thread-item] [data-sidebar-row$=":${id}"]`);

const openThread = (page: Page, id: string) =>
  browserStep("Open and render thread " + id, async () => {
    await sidebarRow(page, id).press("Enter");
    await page.waitForURL((url) => decodeURIComponent(url.hash.split("?")[0]!).endsWith("/" + id));
    await page
      .locator(
        `[data-thread-find-key$=":${id}"]:not([data-timeline-loading]) [data-timeline-row-id]`,
      )
      .first()
      .waitFor();
  });

export const profile = Effect.fn("desktop.profile")(function* () {
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const node = yield* HostProcess.ExecutablePath;
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "mn-ram-" });
  const base = path.join(home, "base");
  yield* prepareHome(base);
  yield* fs.makeDirectory(path.join(home, "project"));
  const settings = path.join(base, "userdata/settings.json");
  const object = Schema.Record(Schema.String, Schema.Unknown);
  const saved = yield* json(
    Schema.Struct({ defaultModelSelection: object, providerInstances: object }),
  )(yield* fs.readFileString(settings));
  yield* fs.writeFileString(
    settings,
    encode({
      ...saved,
      providerInstances: {
        ...saved.providerInstances,
        devReplay: {
          displayName: "Replay (dev)",
          driver: "acpRegistry",
          config: {
            source: "local",
            commandPath: node,
            commandArgs: [yield* path.fromFileUrl(replay)],
          },
        },
      },
    }),
  );
  const env = {
    ...SCENARIO_MACHINE_ENV,
    HOME: home,
    CFFIXED_USER_HOME: home,
    TMPDIR: home,
    T3CODE_HOME: base,
    PATH: [
      path.join(base, "bin"),
      path.dirname(node),
      "/usr/bin",
      "/bin",
      "/usr/sbin",
      "/sbin",
    ].join(":"),
    SHELL: "/bin/bash",
    T3CODE_DISABLE_AUTO_UPDATE: "true",
    T3CODE_TELEMETRY_ENABLED: "false",
    T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD: "0",
  };
  return { home, base, env, node };
});

export const measure = Effect.fn("desktop.measure")(
  function* (app: App) {
    const path = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;
    const isolated = yield* profile();
    const { home, base, env, node } = isolated;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const child = yield* spawner.spawn(
      ChildProcess.make(
        app.executable,
        // The Mac often stays locked during measurements; without the switch Chromium stops
        // compositing an occluded window and the session no longer reflects active use.
        [
          "--use-mock-keychain",
          "--remote-debugging-port=0",
          "--disable-backgrounding-occluded-windows",
        ],
        {
          env,
          cwd: home,
          extendEnv: false,
          stdin: "ignore",
          stdout: "ignore",
          stderr: "pipe",
          forceKillAfter: "10 seconds",
        },
      ),
    );
    const endpoint = yield* Deferred.make<string>();
    yield* child.stderr.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.runForEach((line) => {
        const url = /DevTools listening on (ws:\/\/\S+)/.exec(line)?.[1];
        return url ? Deferred.succeed(endpoint, url) : Effect.void;
      }),
      Effect.forkScoped,
    );
    const url = yield* Deferred.await(endpoint).pipe(Effect.timeout("3 minutes"));
    const browser = yield* Effect.acquireRelease(
      browserStep("Connect to isolated Electron", () => chromium.connectOverCDP(url)),
      (b) => Effect.promise(() => b.close().catch(() => {})),
    );
    const context = browser.contexts()[0]!;
    yield* fs.exists(path.join(base, "userdata/server-runtime.json")).pipe(
      Effect.filterOrFail(Boolean),
      Effect.retry({ schedule: Schedule.spaced("500 millis"), times: 360 }),
      Effect.mapError(
        (cause) => new MetricsError({ message: "Desktop backend did not start", cause }),
      ),
    );
    yield* Console.error("Seeding 16 completed and 4 streaming Replay conversations");
    const { ids, status } = yield* seed(app.server, isolated);
    const page = context.pages().find((p) => p.url().startsWith("t3code://app/"));
    if (!page) return yield* new MetricsError({ message: "No isolated Electron app window" });
    page.setDefaultTimeout(10_000);
    yield* browserStep("Load seeded project", async () => {
      // Empty profiles start on #/welcome, where the sidebar stays hidden after a reload.
      await page.goto("t3code://app/");
      await page.locator("li[data-thread-item], [data-sidebar-row^='shelf:']").first().waitFor({
        state: "attached",
        timeout: 30_000,
      });
    });
    yield* browserStep("Expand sidebar shelves", async () => {
      for (const shelf of ["working", "settled"]) {
        const toggle = page.locator(`[data-sidebar-row="shelf:${shelf}"][aria-expanded="false"]`);
        if (await toggle.count()) {
          await toggle.press("Enter");
          await toggle.waitFor({ state: "detached" });
        }
      }
      const more = page.locator('button[data-sidebar-row$=":more"]');
      if ((await page.locator("li[data-thread-item]").count()) < ids.length && (await more.count()))
        await more.first().press("Enter");
    });
    const listed = yield* browserStep("Count seeded sidebar rows", () =>
      page.locator("li[data-thread-item]").count(),
    );
    yield* browserStep(`Find all ${ids.length} threads in ${listed} sidebar rows`, () =>
      Promise.all(ids.map((id) => sidebarRow(page, id).waitFor({ state: "attached" }))),
    );
    yield* openThread(page, ids[order.at(-1)!]!);
    yield* Effect.sleep(workload.warmupMs);
    const before = yield* status;
    yield* Console.error("Active: " + before.join(" "));
    const watch = yield* watchMachine;
    const startedAt = yield* Clock.currentTimeMillis;
    const start = yield* nowMs;
    const until = (ms: number) =>
      nowMs.pipe(Effect.flatMap((now) => Effect.sleep(Math.max(0, start + ms - now))));
    const [samples, switches] = yield* Effect.all(
      [
        Effect.forEach(
          Array.from({ length: workload.seconds + 1 }, (_, i) => i),
          Effect.fn(function* (i) {
            yield* until(i * 1000);
            const processes = yield* readTree(app, child.pid, node);
            const atMs = (yield* nowMs) - start;
            const screen = yield* browserStep("Read display", () =>
              page.evaluate<unknown>(
                "({width:screen.width,height:screen.height,scale:devicePixelRatio,innerWidth,innerHeight,outerWidth,outerHeight})",
              ),
            ).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Screen)));
            return {
              atMs,
              processes,
              footprintBytes: total(processes),
              windows: context.pages().length,
              screen,
            };
          }),
        ),
        Effect.forEach(
          order,
          Effect.fn(function* (index, i) {
            yield* until(500 + i * 3000);
            const atMs = (yield* nowMs) - start;
            yield* openThread(page, ids[index]!);
            return { index, atMs, ms: (yield* nowMs) - start - atMs };
          }),
        ),
      ],
      { concurrency: 2 },
    );
    const machine = yield* watch;
    const after = yield* status;
    return {
      startedAt,
      root: Number(child.pid),
      machine,
      electron: app.electron + "/" + browser.version(),
      before,
      after,
      samples,
      switches,
    } satisfies Session;
  },
  Effect.scoped,
  Effect.timeout("10 minutes"),
);

const noise = Flag.String("noise").pipe(
  Flag.withDescription("Directory of the control A/A pair, required to credit an A/B result."),
  Flag.withDefault(""),
);
const report = Effect.fn("desktop.report")(function* (a: Metrics, b: Metrics, dir: string) {
  const result = compare(
    a,
    b,
    dir ? [yield* read(dir + "/A.json"), yield* read(dir + "/B.json")] : undefined,
  );
  if (!result)
    return yield* new MetricsError({
      message: "Incomplete or non-comparable desktop sessions. Inspect the raw samples.",
    });
  yield* Console.log(encode(result));
  if (result.mode === "A/B" && !result.activePass)
    return yield* new MetricsError({ message: "Active workload not accepted" });
});

const ab = Command.make(
  "ab",
  { a: Argument.String("A.app"), b: Argument.String("B.app"), out: Flag.String("out"), noise },
  Effect.fn(function* ({ a, b, out, noise }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const first = yield* artifact(a);
    const apps = [first, a === b ? first : yield* artifact(b)] as const;
    const same = apps[0].build.digest === apps[1].build.digest;
    if (!same && !noise)
      return yield* new MetricsError({
        message: "Run A/A first and supply its directory with --noise.",
      });
    if (apps[0].electron !== apps[1].electron)
      return yield* new MetricsError({ message: "Electron versions differ." });
    const host = (yield* run("sysctl", [
      "-n",
      "hw.model",
      "kern.osversion",
      "hw.memsize",
      "kern.bootsessionuuid",
    ])).stdout.trim();
    const cpus = Number((yield* run("sysctl", ["-n", "hw.ncpu"])).stdout);
    const node = (yield* run(yield* HostProcess.ExecutablePath, ["--version"])).stdout.trim();
    const agent = yield* path.fromFileUrl(replay);
    const transcripts = yield* sha256([
      agent,
      ...["heavy", "stream"].map((name) =>
        path.join(path.dirname(agent), "dev-replay", "bench_" + name + "_transcript.ndjson"),
      ),
    ]);
    yield* fs.makeDirectory(out);
    const [left, right] = yield* runAbRounds({
      rounds: same ? 1 : 5,
      outDir: out,
      runSide: (side) => measure(apps[side]),
      save: Effect.fn("desktop.save")(function* (side: 0 | 1, runs: readonly Session[]) {
        const data = { workload, host, cpus, node, transcripts, build: apps[side].build, runs };
        const file = path.join(out, side ? "B.json" : "A.json");
        yield* fs.writeFileString(file, yield* encodeMetrics(data));
        return data;
      }),
    });
    yield* report(left, right, noise);
  }),
).pipe(
  Command.withDescription(
    "Two isolated macOS app bundles. Same artifact: one A/A pair. Different: five alternating pairs. Supply a new output directory.",
  ),
);

const compareCommand = Command.make(
  "compare",
  { a: Argument.String("A.json"), b: Argument.String("B.json"), noise },
  Effect.fn(function* ({ a, b, noise }) {
    yield* report(yield* read(a), yield* read(b), noise);
  }),
);

if (import.meta.main) {
  Command.run(
    Command.make("desktop-metrics").pipe(
      Command.withDescription(
        "macOS active window only: 20 seeded Replay threads (4 streaming, 1 long), 10 s warmup, then 20 sidebar switches over 60 s. Each second sums physical footprint of the app tree excluding Replay and project processes. Latency ends at the selected timeline row. A/A measures noise only. A/B requires 4 of 5 medians and the median of medians below 1536 MiB, a reduction beyond A/A noise, and switch p95 within +5%. Panels, resume and idle expiry require separate checks.",
      ),
      Command.withSubcommands([ab, compareCommand]),
    ),
    {
      version: "0.0.0",
    },
  ).pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain);
}
