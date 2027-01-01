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
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { chromium, type BrowserContext, type Page } from "playwright-core";

import { run } from "../../scenarios/shell.ts";
import { prepareHome, SCENARIO_MACHINE_ENV } from "../../scenarios/start-app.ts";
import { httpServerOn, MetricsError, nowMs, runAbRounds, watchMachine } from "../core/run.ts";
import {
  Metrics,
  order,
  type Process,
  roleOf,
  Screen,
  type Session,
  compare,
  total,
  workload,
  workloads,
  type WorkloadProfile,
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

const PREVIEW_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>RAM 1536 Preview Fixture</title>
<style>
  *{box-sizing:border-box}
  body{margin:0;padding:24px;font-family:-apple-system,BlinkMacSystemFont,sans-serif;background:#101418;color:#e6edf3}
  h1{margin:0 0 16px;font-size:20px;font-weight:600}
  .grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px;margin-bottom:16px}
  .card{padding:14px;border:1px solid #2b333c;border-radius:10px;background:#161b22}
  .label{font-size:12px;color:#8b949e;margin-bottom:6px}
  .val{font-size:22px;font-variant-numeric:tabular-nums;font-weight:600}
  .panel{padding:14px;border:1px solid #2b333c;border-radius:10px;background:#161b22;margin-bottom:16px}
  canvas{display:block;width:100%;height:auto;border-radius:6px;background:#0d1117}
  svg{display:block;width:100%;height:140px}
</style>
</head>
<body>
<h1>Deterministic Preview Fixture · Seed 1536</h1>
<div class="grid" id="cards"></div>
<div class="panel"><svg id="chart" viewBox="0 0 1200 140"></svg></div>
<div class="panel"><canvas id="surface" width="1280" height="800"></canvas></div>
<script>
(() => {
  let state = 1536;
  const next = () => ((state = (state * 1664525 + 1013904223) >>> 0) / 4294967296);
  const cards = document.getElementById("cards");
  for (let i = 0; i < 16; i++) {
    const card = document.createElement("div");
    card.className = "card";
    const label = document.createElement("div");
    label.className = "label";
    label.textContent = "Metric " + (i + 1);
    const val = document.createElement("div");
    val.className = "val";
    val.textContent = (next() * 1000).toFixed(1) + " MiB";
    card.append(label, val);
    cards.append(card);
  }
  const svg = document.getElementById("chart");
  const ns = "http://www.w3.org/2000/svg";
  for (let y = 20; y <= 120; y += 25) {
    const line = document.createElementNS(ns, "line");
    line.setAttribute("x1", "0"); line.setAttribute("x2", "1200");
    line.setAttribute("y1", String(y)); line.setAttribute("y2", String(y));
    line.setAttribute("stroke", "#2b333c");
    svg.append(line);
  }
  const poly = document.createElementNS(ns, "polyline");
  const pts = [];
  for (let i = 0; i < 61; i++) pts.push((i * 20) + "," + Math.round(20 + next() * 100));
  poly.setAttribute("fill", "none");
  poly.setAttribute("stroke", "#58a6ff");
  poly.setAttribute("stroke-width", "2");
  poly.setAttribute("points", pts.join(" "));
  svg.append(poly);
  const canvas = document.getElementById("surface");
  const ctx = canvas.getContext("2d");
  for (let y = 0; y < 800; y += 40) {
    for (let x = 0; x < 1280; x += 40) {
      const v = Math.floor(next() * 90) + 20;
      ctx.fillStyle = "rgb(" + v + "," + (v + 18) + "," + (v + 36) + ")";
      ctx.fillRect(x + 2, y + 2, 36, 36);
    }
  }
  ctx.fillStyle = "#e6edf3";
  ctx.font = "600 28px -apple-system, sans-serif";
  ctx.fillText("Static 1280x800 Canvas (Seed 1536)", 40, 64);
})();
</script>
</body>
</html>`;

const sha256Text = Effect.fn("desktop.sha256Text")(function* (text: string) {
  const bytes = new TextEncoder().encode(text);
  const digest = yield* Effect.promise(() => globalThis.crypto.subtle.digest("SHA-256", bytes));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
});

const servePreview = Effect.fn("desktop.servePreview")(function* (html: string) {
  const context = yield* Layer.build(httpServerOn(0));
  return yield* Effect.gen(function* () {
    yield* HttpServer.serveEffect(
      Effect.succeed(HttpServerResponse.text(html, { contentType: "text/html; charset=utf-8" })),
    );
    const { address } = yield* HttpServer.HttpServer;
    if (address._tag === "UnixPathAddress") {
      return yield* new MetricsError({ message: "Preview server has no TCP address" });
    }
    return `http://127.0.0.1:${address.port}/`;
  }).pipe(Effect.provide(context));
});

const openFloatingPreview = Effect.fn("desktop.openFloatingPreview")(function* (
  page: Page,
  context: BrowserContext,
  app: App,
  root: number,
  node: string,
  previewUrl: string,
) {
  yield* browserStep("Open browser preview and pop out floating window", async () => {
    const surfaceLauncher = page.locator('[aria-label="Open a surface"]');
    const urlInput = page.locator("[data-preview-url-input]");
    if ((await surfaceLauncher.count()) === 0 && (await urlInput.count()) === 0) {
      await page.locator('button[aria-label="Toggle right panel"]').first().click();
    }
    if ((await urlInput.count()) === 0) {
      await surfaceLauncher.waitFor({ state: "visible", timeout: 10_000 });
      await surfaceLauncher.locator("button", { hasText: "Browser" }).first().click();
    }
    await urlInput.waitFor({ state: "visible", timeout: 10_000 });
    await urlInput.fill(previewUrl);
    await urlInput.press("Enter");
    await page.locator("[data-preview-viewport]").first().waitFor({
      state: "attached",
      timeout: 15_000,
    });
    const floatButton = page.locator(
      'button[aria-label="Float preview over chat"]:not([disabled])',
    );
    await floatButton.first().waitFor({ state: "attached", timeout: 15_000 });
    await floatButton.first().click();
    const miniPlayer = page.locator("[data-preview-mini-player]");
    await miniPlayer.first().waitFor({ state: "attached", timeout: 15_000 });
    const popButton = miniPlayer.locator(
      'button[aria-label="Pop preview into separate window"]:not([disabled])',
    );
    await popButton.first().waitFor({ state: "attached", timeout: 15_000 });
    // The action pill stays pointer-events-none until hover or focus-within.
    await popButton.first().focus();
    await popButton.first().press("Enter");
  });
  const pipPage = yield* Effect.suspend(() => {
    const found = context.pages().find((p) => p.url().startsWith("data:text/html"));
    return found
      ? Effect.succeed(found)
      : Effect.fail(
          new MetricsError({
            message: `Native picture-in-picture preview window did not open (pages=${context
              .pages()
              .map((p) => p.url().slice(0, 48))
              .join("|")})`,
          }),
        );
  }).pipe(
    Effect.retry({
      while: (e) => e.message.startsWith("Native picture-in-picture preview window did not open"),
      schedule: Schedule.spaced("200 millis"),
      times: 75,
    }),
  );
  yield* browserStep("Wait for floating preview window to load", () =>
    pipPage.waitForLoadState("load"),
  );
  const rows = yield* readTree(app, root, node).pipe(
    Effect.filterOrFail(
      (list) => list.filter((r) => r.role === "renderer").length >= 3,
      () => new MetricsError({ message: "Waiting for preview and PiP renderer processes" }),
    ),
    Effect.retry({
      while: (e) => e.message === "Waiting for preview and PiP renderer processes",
      schedule: Schedule.spaced("500 millis"),
      times: 20,
    }),
  );
  const roleSummary = [...new Set(rows.map((r) => r.role))]
    .sort()
    .map((role) => `${role}=${rows.filter((r) => r.role === role).length}`)
    .join(",");
  yield* Console.error(
    `Floating preview ready: pages=${context.pages().length} [${context
      .pages()
      .map((p) => p.url().slice(0, 48))
      .join(" | ")}] roles=${roleSummary}`,
  );
});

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
    contents,
    executable,
    server,
    monitor,
    electron,
    build: { ...manifest, digest, backend } as const,
  };
});
type App = Effect.Success<ReturnType<typeof artifact>>;

export const readTree = Effect.fn("desktop.readTree")(function* (
  app: Pick<App, "contents" | "monitor" | "server">,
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
  const [ps, argsOut] = yield* Effect.all(
    [
      run("/bin/ps", ["-ww", "-p", pids, "-o", "pid=,time=,comm="]),
      run("/bin/ps", ["-ww", "-p", pids, "-o", "pid=,args="]),
    ],
    { concurrency: 2 },
  );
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
    const role =
      pid === root
        ? "main"
        : roleOf(file, name, node, app.server, argOf.get(pid) ?? "", app.contents);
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
  function* (app: App, profileName: WorkloadProfile = "active") {
    const path = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;
    const previewUrl = profileName === "floating-preview" ? yield* servePreview(PREVIEW_HTML) : "";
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
    const expandOnce = browserStep("Expand sidebar shelves", async () => {
      for (const shelf of ["working", "settled"]) {
        const toggle = page.locator(`[data-sidebar-row="shelf:${shelf}"][aria-expanded="false"]`);
        if (await toggle.count()) {
          await toggle.first().press("Enter");
          await toggle.first().waitFor({ state: "detached" });
        }
      }
      const folder = page.locator('[data-project-folder][aria-expanded="false"]');
      if (await folder.count()) {
        await folder.first().press("Enter");
        await folder.first().waitFor({ state: "detached" });
      }
      const more = page.locator('button[data-sidebar-row$=":more"]:not([aria-disabled="true"])');
      if ((await page.locator("li[data-thread-item]").count()) < ids.length && (await more.count()))
        await more.first().press("Enter");
      const count = await page.locator("li[data-thread-item]").count();
      return {
        count,
        shelves: await page
          .locator('[data-sidebar-row^="shelf:"]')
          .evaluateAll((els) =>
            els.map(
              (el) => `${el.getAttribute("data-sidebar-row")}=${el.getAttribute("aria-expanded")}`,
            ),
          ),
        folders: await page
          .locator("[data-project-folder]")
          .evaluateAll((els) =>
            els.map(
              (el) =>
                `${el.getAttribute("data-project-folder")}=${el.getAttribute("aria-expanded")}`,
            ),
          ),
        more: await page
          .locator('button[data-sidebar-row$=":more"]')
          .evaluateAll((els) =>
            els.map(
              (el) => `${el.getAttribute("data-sidebar-row")}:${el.getAttribute("aria-disabled")}`,
            ),
          ),
      };
    });
    const expanded = yield* expandOnce.pipe(
      Effect.filterOrFail(
        (state) => state.count >= ids.length,
        (state) =>
          new MetricsError({
            message: `Find all ${ids.length} threads in ${state.count} sidebar rows (shelves=${state.shelves.join(",")}, folders=${state.folders.join(",")}, more=${state.more.join(",")})`,
          }),
      ),
      Effect.retry({
        while: (e) => e.message.startsWith("Find all "),
        schedule: Schedule.spaced("250 millis"),
        times: 60,
      }),
    );
    yield* browserStep(`Confirm all ${ids.length} threads in ${expanded.count} sidebar rows`, () =>
      Promise.all(ids.map((id) => sidebarRow(page, id).waitFor({ state: "attached" }))),
    );
    yield* openThread(page, ids[order.at(-1)!]!);
    if (profileName === "floating-preview") {
      yield* openFloatingPreview(page, context, app, child.pid, node, previewUrl);
    }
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
            const [processes, screen] = yield* Effect.all(
              [
                readTree(app, child.pid, node),
                browserStep("Read display", () =>
                  page.evaluate<unknown>(
                    "({width:screen.width,height:screen.height,scale:devicePixelRatio,innerWidth,innerHeight,outerWidth,outerHeight})",
                  ),
                ).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Screen))),
              ],
              { concurrency: 2 },
            );
            const atMs = (yield* nowMs) - start;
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
const profileFlag = Flag.Literals("profile", ["active", "floating-preview"]).pipe(
  Flag.withDescription(
    "Workload profile: active (default) or floating-preview (local preview + native PiP window).",
  ),
  Flag.withDefault("active"),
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
    return yield* new MetricsError({
      message: result.controlAboveLimit
        ? "Active workload not accepted"
        : "The control is already below 1536 MiB, so this workload cannot show the target was reached.",
    });
});

const ab = Command.make(
  "ab",
  {
    a: Argument.String("A.app"),
    b: Argument.String("B.app"),
    out: Flag.String("out"),
    noise,
    profile: profileFlag,
  },
  Effect.fn(function* ({ a, b, out, noise, profile }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const first = yield* artifact(a);
    const apps = [first, a === b ? first : yield* artifact(b)] as const;
    const same = apps[0].build.digest === apps[1].build.digest;
    if (!same && !noise)
      return yield* new MetricsError({
        message: "Run A/A first and supply its directory with --noise.",
      });
    if (noise) {
      yield* read(path.join(noise, "A.json"));
      yield* read(path.join(noise, "B.json"));
    }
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
    const previewHash =
      profile === "floating-preview" ? yield* sha256Text(PREVIEW_HTML) : undefined;
    yield* fs.makeDirectory(out);
    const [left, right] = yield* runAbRounds({
      rounds: same ? 1 : 5,
      outDir: out,
      runSide: (side) => measure(apps[side], profile),
      save: Effect.fn("desktop.save")(function* (side: 0 | 1, runs: readonly Session[]) {
        const data = {
          workload: workloads[profile],
          ...(previewHash === undefined ? {} : { previewHash }),
          host,
          cpus,
          node,
          transcripts,
          build: apps[side].build,
          runs,
        };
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
        "macOS desktop harness (--profile active|floating-preview): 20 seeded Replay threads (4 streaming, 1 long), optional deterministic local preview + native PiP window, 10 s warmup, then 20 sidebar switches over 60 s. Each second sums physical footprint of the app tree excluding Replay and project processes. Latency ends at the selected timeline row. A/A measures noise only. A/B requires a control at or above 1536 MiB, 4 of 5 medians and the median of medians below 1536 MiB, a reduction beyond A/A noise, and switch p95 within +5%. Diff, terminal, resume and idle expiry require separate checks.",
      ),
      Command.withSubcommands([ab, compareCommand]),
    ),
    {
      version: "0.0.0",
    },
  ).pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain);
}
