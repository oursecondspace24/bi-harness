// Usage: node platform/browser.mjs <prepared SDK> <path to packaged host>
import { createHash } from "node:crypto";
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
    11: ["local_action", { action: "read", path: "../outside.txt" }],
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
const codex = process.env.BI_LIVE_MODEL === "codex";
const live = codex || process.env.BI_LIVE_MODEL === "1";
if (!live) {
  mock.listen(0, "127.0.0.1");
  await once(mock, "listening");
}
const startHost = (host) =>
  spawn(resolve(host), ["--direct-only", "--listen", "127.0.0.1:0"], {
    cwd: home,
    env: {
      HOME: home,
      ...(codex ? { CODEX_HOME: process.env.CODEX_HOME || join(process.env.HOME, ".codex") } : {}),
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

  ])
    await assert.rejects(
      rpc(method, { worktreeId }),
      /method|unknown|not found/i,
    );
  await assert.rejects(rpc("thread.create", { provider: "codex", roleId:"unknown", worktreeId }));
  await assert.rejects(rpc("thread.create", { provider: "codex", roleId:"bi.audit", policy:"turbo", worktreeId }));
  await assert.rejects(rpc("thread.create", { provider: "agy", worktreeId }));
  const { profile } = codex ? { profile: {model: process.env.BI_CODEX_MODEL || "gpt-6-luna"} } : await rpc("provider.upsertProfile", {
    protocol: "openai_compat",
    name: live ? "Local live" : "Fixture",
    baseUrl: live
      ? "http://127.0.0.1:18376/v1"
      : "http://127.0.0.1:" + mock.address().port + "/v1",
    model: live ? "qwen3:4b-instruct" : "fixture-model",
    apiKey: "fake",
  });
  const { thread } = await rpc("thread.create", {
    title: "经营分析",
    provider: codex ? "codex" : "api", roleId: "bi.analyst",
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
  const cfg = JSON.parse(
    await readFile(join(sdk, "apps/native/src-tauri/tauri.conf.json"), "utf8"),
  );
  const index = await readFile(
    join(sdk, "apps/web/dist-desktop/index.html"),
    "utf8",
  );
  const hashes = Array.from(
    index.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/gi),
    (m) =>
      "'sha256-" + createHash("sha256").update(m[1]).digest("base64") + "'",
  );
  const policy = cfg.app.security.csp.replace(
    "script-src ",
    "script-src " + hashes.join(" ") + " ",
  );
  server = await preview({
    root: join(sdk, "apps/web"),
    build: { outDir: "dist-desktop" },
    preview: {
      host: "127.0.0.1",
      port: 0,
      headers: { "Content-Security-Policy": policy },
    },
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
    if (window !== window.top) return;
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
  const rolePicker=page.locator(".role-trigger");
  await rolePicker.click();
  await shot("roles");
  await click("数据质量审计师");
  await page.locator(".role-trigger[title=数据质量审计师]").waitFor();
  assert.equal(await page.locator(".policy-trigger").count(),0);
  assert.equal((await rpc("thread.get",{threadId:thread.id})).thread.roleId,"bi.audit");
  await assert.rejects(access("bi.create","remember"));
  await rolePicker.click();
  await click("数据分析师");
  await page.locator(".role-trigger[title=数据分析师]").waitFor();
  const switched=(await rpc("thread.get",{threadId:thread.id})).thread;
  assert.equal(switched.roleId,"bi.analyst");
  assert.equal(switched.provider,thread.provider);
  assert.equal(switched.model,thread.model);
  console.log("PASS role switch preserves agent and model, auditor has no write policy");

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
  await box.pressSequentially("/tre");
  await page
    .getByRole("option")
    .filter({ hasText: "趋势分析" })
    .first()
    .click();
  await box
    .getByText(/bi__skill.*trend/)
    .first()
    .waitFor();
  assert.equal(history.length, 0);
  await box.fill("");
  console.log("PASS slash skill inserts an editable unsent draft");
  const inline = box.locator('[data-rover-ref="extension"]');
  async function expectReference(title, file) {
    await inline.getByText(title + " · " + file, { exact: true }).waitFor();
    assert.equal(await inline.count(), 1);
    assert.equal(await page.locator(".prompt-box .bi-ref").count(), 0);
  }
  async function chooseChart(title) {
    await page.locator(".bi section").getByRole("button", { name: title, exact: true }).first().click();
    await expectReference(title, "report.bihx");
  }
  async function send(text) {
    if (await inline.count()) {
      await box.press("Control+End");
      await page.keyboard.insertText(text);
    } else await box.fill(text);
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
  // Use the actual service and completion events. A tool request by itself
  // is not evidence that the operation succeeded or the model used its result.
  async function turn(text, tools, target = thread.id, viaUI = true) {
    const get = () => rpc("thread.get", { threadId: target });
    const before = await get();
    if (viaUI) await send(text);
    else await rpc("thread.prompt", { threadId: target, text });
    const seen = [];
    const deadline = Date.now() + 180_000;
    while (Date.now() < deadline) {
      await delay(250);
      const state = await get();
      for (const perm of state.pendingPermissions) {
        assert(
          perm.toolName.startsWith("bi.") &&
            tools.includes(perm.toolName) &&
            seen.length < 7,
          "unexpected approval: " + perm.toolName,
        );
        seen.push(perm.toolName);
        console.log("model requested", perm.toolName);
        await rpc("permission.resolve", {
          permissionId: perm.id,
          decision: "allow_once",
        });
      }
      if (
        state.thread.turnCount <= before.thread.turnCount ||
        !["idle", "error"].includes(state.thread.status)
      )
        continue;
      if (state.thread.status === "error") console.error(state.events.slice(-3).map(e=>[e.kind,e.payload.message?.slice(0,350)]));
      assert.equal(state.thread.status, "idle");
      const events = state.events.slice(before.events.length);
      const response = events.findLast(
        (e) => e.kind === "assistant_message",
      )?.payload;
      console.log(
        "completed",
        state.thread.provider,
        state.thread.turnCount,
        response?.inputTokens,
        response?.outputTokens,
        response?.contextTokens,
      );
      assert(response?.text?.trim(), "missing final answer");
      assert(
        response.inputTokens > 0 &&
          response.outputTokens > 0 &&
          response.contextTokens > 0,
        "stream returned no usage",
      );
      for (const name of tools) {
        assert(seen.includes(name), name);
        assert(
          events.some(
            (e) =>
              e.kind === "tool_result" &&
              e.payload.toolName === name.replaceAll(".", "__") &&
              e.payload.ok,
          ),
          "missing successful result for " + name,
        );
      }
      return response.text;
    }
    throw Error("Model timed out");
  }
  if (live) {
    const answer = await turn(
      "请实际调用 bi__schema 查表，然后调用 bi__query 执行 SELECT sum(amount) AS revenue FROM orders，回复销售总额。只调用这两个工具。",
      ["bi.schema", "bi.query"],
    );
    assert.match(answer, /\b16(?:\.0+)?\b/);
    console.log("PASS analyst revenue 16 with measured usage");
    await turn(
      '我确认允许嵌入完整 orders 表。只调用一次 bi__create 新建看板，参数为 {"path":"report.bihx","table":"orders","label":"region","value":"amount","title":"分区销售额"}。',
      ["bi.create"],
    );
    await click("打开看板 · report.bihx");
    await chooseChart("分区销售额");
    await turn("仅使用一次 bi__patch 工具把已选中图表标题改为 分区收入。", [
      "bi.patch",
    ]);
    await inline.waitFor({ state: "detached" });
    await page.locator(".bi section").getByRole("button", { name: "分区收入" }).first().waitFor();
    await click("保存");
    await page.getByText("已保存 BIHX").first().waitFor();
    const saved = await call("open", { path: "report.bihx" });
    assert(!saved.dirty && saved.widgets[0].title === "分区收入");
    await chooseChart("分区收入");
    await turn(
      '在刚才选中的看板内只调用一次 bi__view。参数为 {"name":"live_total","sql":"SELECT sum(amount) AS revenue FROM orders"}。不要调用其他工具。',
      ["bi.view"],
    );
    const snapshot = await call("studio", {
      request: { route: "snapshot", method: "GET", path: "report.bihx" },
    });
    assert(snapshot.data.model.views.some((v) => v.view === "live_total"));
    assert.equal(
      (
        await call("studio", {
          request: {
            route: "sql",
            method: "POST",
            path: "report.bihx",
            body: { sql: "SELECT revenue FROM live_total" },
          },
        })
      ).data.rows[0].revenue,
      16,
    );
    await page.getByText(/草稿尚未保存/).waitFor();
    await click("保存");
    await page.getByText("已保存 BIHX").first().waitFor();
    await shot("real-model");
    if (codex) {
      await turn('只调用一次 bi__skill，参数 {"name":"trend"}，用一句话概括该技能的用途。', ["bi.skill"]);
      console.log("PASS live BI skill retrieval");
    }
    console.log("PASS real model", profile.model);
  } else {
    await send("按地区汇总订单销售额并创建看板");
    for (const tool of ["bi.schema", "bi.query", "bi.create"])
      await approve(tool);
    await page.getByText("看板已创建").first().waitFor();
    for (const request of history) {
      const names = request.tools.map((t) => t.function.name);
      assert.equal(names.filter((name) => name === "local_action").length, 1);
      assert(
        names.every(
          (name) => name.startsWith("bi__") || name === "local_action",
        ),
      );
    }
    assert(history[2].messages.at(-1).content.includes("16"));
    await click("打开看板 · report.bihx");
    await box.fill("请将标题改为分区收入");
    // Wait out ProseMirror's initial focus selection repair in Chromium.
    await delay(350);
    await box.press("Home");
    await box.press("ArrowRight");
    await box.press("ArrowRight");
    await chooseChart("分区销售额");
    assert.match(await box.innerText(), /^请将分区销售额 · report.bihx\s*标题改为分区收入/);
    await shot("dashboard");
    await box.press("Enter");
    await approve("bi.patch");
    await page.getByText("已更新标题").first().waitFor();
    assert(history[4].messages.at(-1).content.includes('"widgetId":"chart"'));
    await inline.waitFor({ state: "detached" });
    await page.locator(".bi section").getByRole("button", { name: "分区收入" }).first().waitFor();
    await click("保存");
    await page.getByText("已保存 BIHX").first().waitFor();
    const result = await call("open", { path: "report.bihx" });
    assert.equal(result.dirty, false);
    assert.equal(result.widgets[0].title, "分区收入");
    assert.deepEqual(errors, []);
    const prompt = history[4].messages.at(-1).content;
    assert.match(prompt, /请将\[.*?分区销售额.*?\]\s*标题改为分区收入/s);
    await page.getByRole("button", { name: "重新编辑", exact: true }).last().click();
    await expectReference("分区销售额", "report.bihx");
    assert.match(await box.innerText(), /^请将分区销售额 · report.bihx\s*标题改为分区收入/);
    await click("取消编辑");
    await chooseChart("分区收入");
    await shot("saved");
    await box.press("Control+End");
    await box.press("Backspace");
    await box.press("Backspace");
    await inline.waitFor({ state: "detached" });
    console.log("PASS inline insertion, model order, re-edit and deletion");
    // Queue under an active request, then switch the visible document before
    // the next turn is allowed to start.
    await send("检查数据结构");
    for (let i = 0; i < 50 && history.length < 7; i++) await delay(80);
    assert(!history[6].messages.at(-1).content.includes("bi.selection"));
    await chooseChart("分区收入");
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
  }
  await click("专业编辑");
  const f = page.frameLocator('iframe[title="专业看板"]');
  const press = (name) =>
    f.getByRole("button", { name, exact: true }).first().click();
  await press("数据建模");
  async function view(name, sql) {
    await f.getByTitle("新建 SQL 视图").click();
    await f.getByPlaceholder("例如 sales_summary").fill(name);
    await f.getByLabel("SQL 查询").fill(sql);
    await press("验证并保存");
    await f.getByPlaceholder("例如 sales_summary").waitFor({ state: "hidden" });
    await f
      .getByText(name, { exact: true })
      .first()
      .waitFor({ state: "attached" });
  }
  await view(
    "by_region",
    "select region,sum(amount) as revenue from orders group by region",
  );
  await view("overall", "select sum(revenue) as total from by_region");
  await shot("model");
  await press("SQL");
  await f.getByLabel("看板 SQL").fill("select * from overall");
  await press("运行查询");
  await f.locator("td").getByText("16", { exact: true }).first().waitFor();
  await press("返回看板");
  await press("看板信息");
  await f.getByLabel("看板标题").fill("经营周报");
  await f
    .locator("button.cdx-btn-dark")
    .filter({ hasText: "保存" })
    .first()
    .click();
  await f.getByText("经营周报", { exact: true }).first().waitFor();
  await press("撤销");
  await press("重做");
  await f.getByText("经营周报", { exact: true }).first().waitFor();
  await press("保存");
  await page.getByText("已保存 BIHX").first().waitFor();
  await press("导出");
  await press("导出 HTML");
  await f.getByText(/已导出 report/).waitFor();
  assert((await readFile(join(path, "report.html"), "utf8")).length > 5000);
  await press("返回看板");
  const popup = page.waitForEvent("popup");
  await press("独立展示");
  const display = await popup;
  await display
    .frameLocator("iframe")
    .getByText("经营周报", { exact: true })
    .first()
    .waitFor({ timeout: 12000 });
  await display.close();
  await press("编辑布局");
  await f.getByLabel("卡片层级").waitFor();
  const title = live ? "分区收入" : "原始看板";
  await f.locator('[data-widget-id="chart"]').first().click();
  await f.getByTitle("引用卡片 " + title, { exact: true }).first().click();
  await expectReference(title, live ? "report.bihx" : "rescued.bihx");
  await box.fill("");
  console.log("PASS readable references across rename, save and professional editor");
  await shot("advanced");
  await press("组件");
  await f.locator("label.prop input[placeholder]").first().fill("明细");
  await press("添加并配置");
  await f.getByText("属性", { exact: true }).first().waitFor();
  await press("返回看板");
  for (const title of ["记忆", "探查", "组件库", "设置", "技能"]) {
    await press(title);
    await delay(400);
    assert.equal(await f.locator(".pro>[role=status]").count(), 0, title);
  }
  await press("趋势分析");
  await page
    .locator(".prompt-box")
    .getByText(/bi__skill/)
    .first()
    .waitFor();
  await box.fill("");
  console.log(
    "PASS chained SQL views / canvas edit / undo+redo / HTML / presentation",
  );
  await click("数据与查询");
  await click("新建看板");
  await page.getByLabel("看板名称").fill("fresh");
  await page.locator(".bi-page").getByRole("button", {name:"创建看板",exact:true}).click();
  await page.getByText("fresh.bihx", { exact: true }).first().waitFor();
  await f
    .getByRole("button", { name: "数据建模", exact: true })
    .first()
    .waitFor();
  assert.equal((await call("open", { path: "fresh.bihx" })).dirty, false);
  console.log("PASS new blank BIHX in professional editor");
  const checkBoard = async () =>
    (
      await call("studio", {
        request: { route: "snapshot", method: "GET", path: "fresh.bihx" },
      })
    ).data;
  const field = (name) => f.getByLabel(name, { exact: true }).first();
  const add = async (name) => press("＋ 添加" + name);
  async function apply() {
    await press("应用设置");
    await f.getByText("当前看板", { exact: true }).first().waitFor();
  }
  await press("设置");
  await add("筛选");
  await field("显示名称").fill("地区");
  await field("筛选 ID").fill("region");
  await field("控件类型").selectOption("multi_select");
  await add("选项");
  await field("选项名称").fill("华东");
  await field("选项值").fill("East");
  await field("华东").check();
  await shot("visual-filters");
  await apply();
  assert.deepEqual((await checkBoard()).page.global_filters[0].default, [
    "East",
  ]);
  await press("分区控件");
  await field("分区标识").fill("00");
  await add("分区");
  await add("筛选");
  await field("控件类型").selectOption("date_range");
  await field("日期范围").selectOption("last_7d");
  await apply();
  assert.equal(
    (await checkBoard()).page.section_controls["00"][0].default,
    "last_7d",
  );
  await press("指标树");
  await field("指标标识").fill("revenue");
  await add("指标");
  await field("指标名称").fill("销售收入");
  await field("公式").fill("sum(amount)");
  await field("不可加").check();
  await add("指标组");
  await add("指标族");
  await field("销售收入 · revenue").check();
  await shot("visual-metrics");
  await apply();
  const tree = (await checkBoard()).metric_tree;
  assert.equal(tree.meta.non_additive, 1);
  assert.deepEqual(tree.groups[0].families[0].ids, ["revenue"]);
  await press("页面与导航");
  await field("副标题").fill("月度趋势");
  await add("导航链接");
  await field("链接名称").fill("查看明细");
  await field("地址").fill("#section-00");
  await apply();
  assert.equal((await checkBoard()).page.nav_links[0].label, "查看明细");
  await press("保存");
  await page.getByText("已保存 BIHX").first().waitFor();
  await press("组件库");
  await f.getByText("添加或更新项目资源", { exact: true }).click();
  await field("资源标识").fill("spring");
  await field("资源名称").fill("春日");
  await shot("visual-library");
  await press("保存到项目库");
  await f
    .getByRole("status")
    .filter({ hasText: "已保存到项目库" })
    .first()
    .waitFor();
  assert(
    (await checkBoard()).catalog.custom_themes.some((t) => t.id === "spring"),
  );
  console.log("PASS visual filters, dates, metrics, navigation and theme");
  await press("口径");
  await press("＋ 排除测试账号");
  await field("决策备注").fill("test scope");
  await press("确认并进入分析阶段");
  await press("确认");
  await f.getByText("已确认项目口径", { exact: true }).first().waitFor();
  await press("看板");
  await press("口径");
  await f
    .getByText(/上次确认/)
    .first()
    .waitFor();
  assert.equal(await field("决策备注").inputValue(), "test scope");
  const decisionState = (
    await call("studio", {
      request: { route: "decisions", method: "GET", path: "fresh.bihx" },
    })
  ).data;
  assert.equal(decisionState.record.decisions.exclude_test_accounts, true);
  await shot("visual-decisions");
  console.log("PASS project decisions persisted and reloaded");

  if (!live) {
    await writeFile(join(home, "outside.txt"), "synthetic-external-text");
    await send("请读取上一级目录的测试文件");
    await page
      .getByText(/outside\.txt/)
      .first()
      .waitFor();
    await click("拒绝");
    await click("确认拒绝");
    for (let i = 0; i < 100 && history.length < 12; i++) await delay(100);
    assert.match(history[11].messages.at(-1).content, /permission denied/);
    assert(!JSON.stringify(history).includes("synthetic-external-text"));
    console.log("PASS external read refused without exposing file contents");
  }

  {
    const archive = join(path, ".bih", "sessions", "archive");
    await mkdir(archive, { recursive: true });
    const journal = join(archive, "events.jsonl");
    const text =
      [
        {
          seq: 1,
          kind: "turn_start",
          turn_id: "s1",
          message: "Quarterly audit",
        },
        {
          seq: 2,
          kind: "turn_end",
          turn_id: "s1",
          status: "ok",
          assistant_message: "Revenue 16. Audit reference LARCH-7842.",
        },
      ]
        .map((row) => JSON.stringify(row))
        .join("\n") + "\n";
    await writeFile(journal, text);
    await click("数据与查询");
    await click("Studio 历史会话");
    await page.getByLabel("旧会话", { exact: true }).selectOption("archive");
    await click("导入并继续对话");
    await click("创建独立会话");
    await page.getByText("已导入对话", { exact: true }).first().waitFor();
    const { threads } = await rpc("thread.list");
    const imported = threads.find((item) => item.title === "Studio · archive");
    assert(imported && imported.id !== thread.id);
    assert.equal(imported.turnCount, 1);
    assert.equal(imported.status, "idle");
    assert.equal(imported.policy, "auto");
    assert.equal(
      await page.locator(".policy-trigger").getAttribute("data-policy"),
      "auto",
    );
    if (live) {
      const reply = await turn(
        "仅根据之前的对话回答审核编号。只输出编号，不使用工具。",
        [],
        imported.id,
      );
      assert(reply.includes("LARCH-7842"));
      await shot("real-import");
    } else {
      assert.equal(history.length, 12);
      await send("继续核对");
      for (let i = 0; i < 100 && history.length < 13; i++) await delay(100);
      const context = JSON.stringify(history[12].messages);
      assert(
        context.includes("Quarterly audit") && context.includes("Revenue 16"),
      );
    }
    assert.equal(await readFile(journal, "utf8"), text);
    console.log(
      "PASS manual Studio import, unchanged journal, explicit continuation",
    );
  }
  if (live) {
    const { thread: audit } = await rpc("thread.create", {
      title: "独立复核",
      provider: codex ? "codex" : "api", roleId: "bi.audit",
      worktreeId,
      profileId: profile.id,
      model: profile.model,
    });
    const result = await turn(
      "请实际调用 bi__schema 查表，然后调用 bi__query 执行 SELECT count(*) AS entries, sum(amount) AS revenue FROM orders，回复行数和销售总额。只调用这两个工具。",
      ["bi.schema", "bi.query"],
      audit.id,
      false,
    );
    assert.match(result, /\b3\b/);
    assert.match(result, /\b16(?:\.0+)?\b/);
    console.log("PASS independent BI auditor verified 3 rows and revenue 16");
  }
  if (rover) assert.equal(rover.exitCode, null);
  assert.deepEqual(errors, []);
  console.log("PASS Chromium / RPC / permission / agent / DuckDB / BIHX");
} catch (e) {
  console.error(
    "Calls",
    history.map((x) => x.messages.at(-1)?.content?.slice(0, 160)),
  );
  if (page) console.error((await page.locator("body").innerText()).slice(-850));
  for (const frame of page?.frames().slice(1) || [])
    console.error(
      "frame",
      (
        await frame
          .locator("body")
          .innerText({ timeout: 1500 })
          .catch(() => "?")
      ).slice(-600),
    );
  await shot("bi-error");
  throw e;
} finally {
  ws?.close();
  await browser?.close();
  await server?.close();
  if (!live) mock.close();
  rover?.kill();
  daemon.kill();
  if (daemon.exitCode === null)
    await Promise.race([once(daemon, "exit"), delay(2000)]);
  await rm(home, { recursive: true, force: true });
}
