// Usage: node platform/browser.mjs <prepared SDK> <path to packaged host>
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { createServer } from "node:http";
import { once } from "node:events";
import assert from "node:assert/strict";
const sdk = resolve(process.argv[2]);
const require = createRequire(join(sdk, "package.json"));
const { preview } = await import(pathToFileURL(require.resolve("vite")));
const { chromium } = require(process.env.PLAYWRIGHT_PATH || "playwright");
const home = await mkdtemp(join(tmpdir(), "bih-integration-"));
const path = join(home, "reports");
await mkdir(path);
await writeFile(
  join(path, "orders.csv"),
  "region,amount\nEast,4\nWest,9\nEast,3\n",
);
const history = [];
const gate = Promise.withResolvers();
const mock = createServer(async (req, res) => {
  let raw = "";
  for await (const data of req) raw += data;
  const body = JSON.parse(raw);
  history.push(body);
  const step = history.length;
  if (step === 7)
    await Promise.race([gate.promise, delay(10000, undefined, { ref: false })]);
  const actions = {
    1: ["bi__schema", {}],
    2: ["bi__query", { sql: "select sum(amount) as revenue from orders" }],
    3: [
      "bi__create",
      {
        title: "分区销售额",
        table: "orders",
        path: "report.bihx",
        label: "region",
        value: "amount",
      },
    ],
    5: ["bi__patch", { title: "分区收入" }],
    7: ["bi__schema", {}],
    9: ["bi__patch", { title: "原始看板" }],
  };
  const action = actions[step];
  const message = action
    ? {
        role: "assistant",
        tool_calls: [
          {
            type: "function",
            id: "c" + step,
            function: { name: action[0], arguments: JSON.stringify(action[1]) },
          },
        ],
      }
    : { role: "assistant", content: step === 4 ? "看板已创建" : "已更新标题" };
  res.setHeader("Content-Type", "application/json");
  res.end(
    JSON.stringify({
      choices: [{ message, finish_reason: action ? "tool_calls" : "stop" }],
      usage: { prompt_tokens: 44, completion_tokens: 12 },
    }),
  );
});
mock.listen(0, "127.0.0.1");
await once(mock, "listening");
const startHost = (host) =>
  spawn(resolve(host), ["--direct-only", "--listen", "127.0.0.1:0"], {
    cwd: home,
    env: {
      HOME: home,
      PATH: process.env.PATH,
      XDG_DATA_HOME: join(home, "data"),
      XDG_CONFIG_HOME: join(home, "config"),
    },
    stdio: "ignore",
  });
const daemon = startHost(process.argv[3]);
const rover = process.argv[4] ? startHost(process.argv[4]) : null;
let ws, browser, server, page;
const shot = async (name) => {
  if (page && process.env.ROVER_SNAPSHOTS)
    await page.screenshot({
      path: join(process.env.ROVER_SNAPSHOTS, name + ".png"),
    });
};
try {
  let runtime;
  for (let i = 0; i < 110 && !runtime; i++) {
    try {
      runtime = JSON.parse(
        await readFile(
          join(home, "data/bi-harness-workbench/daemon.json"),
          "utf8",
        ),
      );
    } catch {
      await delay(100);
    }
  }
  assert(runtime?.authToken);
  if (rover) {
    let other;
    for (let n = 0; n < 100 && !other; n++) {
      try {
        other = JSON.parse(
          await readFile(join(home, "data/prism-rover/daemon.json"), "utf8"),
        );
      } catch {
        await delay(100);
      }
    }
    assert(other?.authToken && runtime.nodeId && other.nodeId);
    assert(
      other.nodeId !== runtime.nodeId && other.authToken !== runtime.authToken,
    );
    assert(other.localWsUrl !== runtime.localWsUrl);
    assert.equal(rover.exitCode, null);
    console.log(
      "PASS concurrent hosts with isolated identities and credentials",
    );
  }
  const url = new URL(runtime.localWsUrl);
  url.searchParams.set("token", runtime.authToken);
  ws = new WebSocket(url);
  await once(ws, "open");
  let id = 0;
  function rpc(method, params = {}) {
    const req = ++id;
    return new Promise((ok, fail) => {
      const listener = ({ data }) => {
        const msg = JSON.parse(data);
        if (msg.id !== req) return;
        ws.removeEventListener("message", listener);
        if (msg.error) fail(Error(msg.error.message));
        else ok(msg.result);
      };
      ws.addEventListener("message", listener);
      ws.send(JSON.stringify({ id: req, jsonrpc: "2.0", method, params }));
    });
  }
  await rpc("repo.add", { path });
  const [wt] = (await rpc("worktree.list")).worktrees;
  assert.equal(wt.kind, "bi.data");
  const worktreeId = wt.id;
  for (const method of [
    "pty.create",
    "git.status",
    "engine.setRemote",
    "agent.saveProvider",
  ])
    await assert.rejects(
      rpc(method, { worktreeId }),
      /method|unknown|not found/i,
    );
  await assert.rejects(rpc("thread.create", { provider: "codex", worktreeId }));
  const { profile } = await rpc("provider.upsertProfile", {
    protocol: "openai_compat",
    name: "Fixture",
    baseUrl: "http://127.0.0.1:" + mock.address().port + "/v1",
    model: "fixture-model",
    apiKey: "fake",
  });
  const { thread } = await rpc("thread.create", {
    title: "经营分析",
    provider: "bi.analyst",
    worktreeId,
    profileId: profile.id,
    model: profile.model,
  });
  const call = (tool, args = {}) =>
    rpc("extension.call", {
      worktreeId,
      threadId: thread.id,
      tool: "bi." + tool,
      args,
    });
  const access = (tool, action) =>
    rpc("extension.access", { threadId: thread.id, worktreeId, tool, action });
  assert.equal(
    (await access("bi.schema", "remember")).find((t) => t.tool === "bi.schema")
      .mode,
    "remember",
  );
  assert.equal(
    (await access("bi.schema", "revoke")).find((t) => t.tool === "bi.schema")
      .mode,
    "ask",
  );
  await assert.rejects(access("bi.create", "remember"));
  await assert.rejects(
    rpc("thread.prompt", {
      threadId: thread.id,
      text: "No",
      context: {
        workspaceId: "other",
        threadId: thread.id,
        values: { "bi.selection": {} },
      },
    }),
  );
  const start = performance.now();
  assert.deepEqual(await call("sources"), ["orders.csv"]);
  const ready = performance.now();
  for (let i = 0; i < 20; i++)
    assert.deepEqual(await call("sources"), ["orders.csv"]);
  console.log(
    "bi.sources ms cold / mean warm",
    (ready - start).toFixed(2),
    ((performance.now() - ready) / 20).toFixed(2),
  );
  await assert.rejects(call("patch", { title: "bypass" }));
  await assert.rejects(call("query", { sql: "delete from orders" }));
  server = await preview({
    root: join(sdk, "apps/web"),
    build: { outDir: "dist-desktop" },
    preview: { host: "127.0.0.1", port: 0 },
    logLevel: "error",
  });
  browser = await chromium.launch({ headless: true });
  page = await browser.newPage({
    viewport: { width: 1440, height: 920 },
    locale: "zh-CN",
  });
  page.setDefaultTimeout(9000);
  const errors = [];
  page.on("pageerror", (e) => {
    errors.push(e.message);
    console.error(e.message);
  });
  await page.addInitScript(({ localHttpUrl, authToken }) => {
    localStorage.setItem("prismrover.locale", "zh");
    localStorage.setItem("prismrover.secure.live_primary_url", localHttpUrl);
    localStorage.setItem("prismrover.secure.token.primary", authToken);
  }, runtime);
  await page.goto(
    server.resolvedUrls.local[0] +
      "?token=" +
      encodeURIComponent(runtime.authToken),
  );
  const click = (text) => page.getByText(text, { exact: true }).first().click();
  await click("经营分析");
  await click("数据与查询");
  await page.getByLabel("选择数据文件").selectOption("orders.csv");
  await page.getByLabel("目标表名").fill("orders");
  await click("导入本地快照");
  await page.getByText("已导入的表", { exact: true }).waitFor();
  await page
    .getByLabel("SQL", { exact: true })
    .fill("select sum(amount) as revenue from orders");
  await click("运行查询");
  await page.locator(".bi-table").getByText("16", { exact: true }).waitFor();
  await shot("query");
  const box = page
    .locator(".prompt-box [role=textbox][contenteditable=true]")
    .first();
  async function send(text) {
    await box.fill(text);
    await box.press("Enter");
  }
  async function approve(tool) {
    for (let i = 0; i < 100; i++) {
      const { pendingPermissions } = await rpc("thread.get", {
        threadId: thread.id,
      });
      const perm = pendingPermissions?.find((p) => p.status === "pending");
      if (perm) {
        assert.equal(perm.toolName, tool);
        await rpc("permission.resolve", {
          permissionId: perm.id,
          decision: "allow_once",
        });
        return;
      }
      await delay(80);
    }
    throw Error("Missing permission " + tool);
  }
  await send("按地区汇总订单销售额并创建看板");
  for (const tool of ["bi.schema", "bi.query", "bi.create"])
    await approve(tool);
  await page.getByText("看板已创建").first().waitFor();
  assert(
    !history.some((h) =>
      h.tools.some((t) => !t.function.name.startsWith("bi__")),
    ),
  );
  assert(history[2].messages.at(-1).content.includes("16"));
  await click("打开看板 · report.bihx");
  await page
    .locator(".bi section")
    .getByRole("button", { name: "分区销售额" })
    .first()
    .click();
  await page.locator(".bi-ref").waitFor();
  await shot("dashboard");
  await send("将选中图表标题改为分区收入");
  await approve("bi.patch");
  await page.getByText("已更新标题").first().waitFor();
  assert(history[4].messages.at(-1).content.includes('"widgetId":"chart"'));
  await page.getByText("分区收入", { exact: true }).last().waitFor();
  await click("保存");
  await page.getByText("已保存 BIHX").first().waitFor();
  const result = await call("open", { path: "report.bihx" });
  assert.equal(result.dirty, false);
  assert.equal(result.widgets[0].title, "分区收入");
  assert.deepEqual(errors, []);
  await shot("saved");
  // Queue under an active request, then switch the visible document before
  // the next turn is allowed to start.
  await send("检查数据结构");
  for (let i = 0; i < 50 && history.length < 7; i++) await delay(80);
  await send("只改已选图表标题为原始看板");
  for (let i = 0; i < 60; i++) {
    const { desk } = await rpc("thread.list");
    if (desk.sessions[thread.id]?.queue?.length) break;
    await delay(80);
  }
  assert.equal(
    (await rpc("thread.list")).desk.sessions[thread.id].queue.length,
    1,
  );
  await click("数据与查询");
  gate.resolve();
  await approve("bi.schema");
  await approve("bi.patch");
  for (let i = 0; i < 50 && history.length < 10; i++) await delay(100);
  assert(history[8].messages.at(-1).content.includes('"path":"report.bihx"'));
  assert.equal(
    (await call("open", { path: "report.bihx" })).widgets[0].title,
    "原始看板",
  );
  await shot("queue");
  await click("查看草稿 · report.bihx");
  await page
    .locator(".bi section")
    .getByRole("button", { name: "原始看板" })
    .waitFor();
  const target = join(path, "report.bihx");
  await writeFile(target, "external version");
  await page.getByTitle("刷新看板").click();
  await page.locator(".bi-page [role=alert]").waitFor();
  await page.getByPlaceholder("副本.bihx").fill("rescued.bihx");
  await page
    .locator(".bi-page details")
    .getByRole("button", { name: "另存为" })
    .click();
  await page
    .locator(".bi section")
    .getByRole("button", { name: "原始看板" })
    .waitFor();
  assert.equal(
    (await call("open", { path: "rescued.bihx" })).widgets[0].title,
    "原始看板",
  );
  assert.equal(await readFile(target, "utf8"), "external version");
  console.log("PASS save as after an external edit, original preserved");
  if (rover) assert.equal(rover.exitCode, null);
  assert.deepEqual(errors, []);
  console.log("PASS Chromium / RPC / permission / agent / DuckDB / BIHX");
} catch (e) {
  console.error(
    "Calls",
    history.map((x) => x.messages.at(-1)?.content?.slice(0, 160)),
  );
  if (page) console.error((await page.locator("body").innerText()).slice(-850));
  await shot("bi-error");
  throw e;
} finally {
  ws?.close();
  await browser?.close();
  await server?.close();
  mock.close();
  rover?.kill();
  daemon.kill();
  if (daemon.exitCode === null)
    await Promise.race([once(daemon, "exit"), delay(2000)]);
  await rm(home, { recursive: true, force: true });
}
