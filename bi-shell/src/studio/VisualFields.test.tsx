// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { useState } from "react";
import { BoardSettings, prepare } from "./BoardSettings";
import { LibraryEditor, Decisions } from "./LibraryEditor";
import { Buffered, ChartOptions, Controls, Tags } from "./VisualFields";
import type { CatalogData, PageSpec } from "../types";
const page: PageSpec = {
  version: 1,
  title: "Report",
  project_id: "test",
  template: "monitor",
  theme: "exec_brief",
  global_filters: [],
  widgets: [],
  insights: {},
};
const catalog: CatalogData = {
  custom_themes: [],
  builtin_themes: [],
  custom_templates: [],
  builtin_templates: [],
  components: [],
  modules: [],
};
afterEach(cleanup);
const click = (name: string) =>
  fireEvent.click(screen.getByRole("button", { name }));
const fill = (name: string, value: string) =>
  fireEvent.change(screen.getByLabelText(name), { target: { value } });
test("invalid identifiers, duplicated options, dates and unsafe URLs stay in the form", () => {
  const filter = { id: "region", label: "区域" };
  expect(() => prepare("global_filters", [filter, filter], page)).toThrow(
    /重复/,
  );
  expect(() =>
    prepare(
      "global_filters",
      [{ ...filter, options: [{ value: 1 }, { value: "1" }] }],
      page,
    ),
  ).toThrow(/重复/);
  expect(() =>
    prepare(
      "section_controls",
      {
        area: [
          {
            ...filter,
            type: "date_range",
            default: { start: "2026-02-01", end: "2026-01-01" },
          },
        ],
      },
      page,
    ),
  ).toThrow(/开始日期/);
  expect(() =>
    prepare(
      "meta",
      {
        title: "demo",
        header_links: [{ label: "go", url: "javascript:alert(1)" }],
      },
      page,
    ),
  ).toThrow(/链接/);
  expect(prepare("meta", { title: "Report", subtitle: "new" }, page)).toEqual({
    subtitle: "new",
  });
});
test("rejects stale settings without losing a draft", async () => {
  const apply = vi.fn(),
    props = {
      page,
      fields: [],
      tree: null,
      busy: false,
      apply,
      legacy: vi.fn(),
      dirty: vi.fn(),
    };
  const ui = render(<BoardSettings {...props} />);
  click("＋ 添加筛选");
  fill("显示名称", "本地修改");
  ui.rerender(
    <BoardSettings
      {...props}
      page={{
        ...page,
        global_filters: [{ label: "另一个编辑", id: "x", type: "select" }],
      }}
    />,
  );
  click("应用设置");
  expect((await screen.findByRole("alert")).textContent).toContain("已更改");
  expect(apply).not.toHaveBeenCalled();
  expect(screen.getByDisplayValue("本地修改")).toBeTruthy();
  click("重置");
  expect(screen.getByDisplayValue("另一个编辑")).toBeTruthy();
});
test("changing a metric ID updates families and preserves optional fields", async () => {
  const apply = vi.fn();
  render(
    <BoardSettings
      page={page}
      tree={{
        meta: { title: "demo" },
        metrics: { old: { name: "营收", id: "old", extra: 71 } },
        groups: [{ id: "one", families: [{ name: "财务", ids: ["old"] }] }],
      }}
      apply={apply}
      fields={[]}
      legacy={vi.fn()}
      dirty={vi.fn()}
      busy={false}
    />,
  );
  click("指标树");
  fill("指标标识", "next");
  click("改为next");
  click("应用设置");
  await waitFor(() => expect(apply).toHaveBeenCalled());
  const t = apply.mock.calls[0][0].metric_tree;
  expect(t.metrics.next).toMatchObject({ id: "next", extra: 71 });
  expect(t.groups[0].families[0].ids).toEqual(["next"]);
});
test("multi-select keeps typed values and removes stale selections", () => {
  const save = vi.fn();
  const items = [
    {
      type: "multi_select",
      id: "x",
      label: "A",
      options: [{ label: "西部", value: 4 }],
      default: [],
    },
  ];
  function Example() {
    const [v, set] = useState(items);
    return (
      <Controls
        items={v}
        set={(next) => {
          save(next);
          set(next);
        }}
      />
    );
  }
  render(<Example />);
  fireEvent.click(screen.getByLabelText("西部"));
  expect(save.mock.lastCall?.[0][0].default).toEqual([4]);
  click("移除选项");
  expect(save.mock.lastCall?.[0][0].default).toEqual([]);
});
test("catalog can create a component with nested content", async () => {
  const save = vi.fn();
  render(
    <LibraryEditor
      page={page}
      catalog={catalog}
      busy={false}
      save={save}
      dirty={vi.fn()}
    />,
  );
  fireEvent.click(screen.getByText("添加或更新项目资源"));
  fill("资源类型", "component");
  fill("资源标识", "total");
  fill("资源名称", "总计");
  fill("元素", "grid");
  click("＋ 添加子元素");
  fill("文字模板", "累计");
  click("保存到项目库");
  await waitFor(() => expect(save).toHaveBeenCalled());
  expect(save.mock.calls[0][0].spec.layout.children[0].template).toBe("累计");
});
test("chart edits are batched until Apply and preserve unrelated options", () => {
  const save = vi.fn();
  render(
    <Buffered value={{ legend: { show: true } }} save={save}>
      {(v, set) => <ChartOptions value={v} set={set} />}
    </Buffered>,
  );
  click("＋ 添加图表系列");
  click("＋ 添加数据点");
  fill("数值", "16");
  expect(save).not.toHaveBeenCalled();
  click("应用修改");
  expect(save.mock.calls[0][0]).toMatchObject({
    legend: { show: true },
    series: [{ type: "bar", data: [16] }],
  });
});
test("typed decisions and individual arguments preserve spaces", () => {
  const set = vi.fn();
  const ui = render(<Decisions value={{}} set={set} />);
  click("＋ 排除测试账号");
  expect(set).toHaveBeenCalledWith({ exclude_test_accounts: true });
  ui.rerender(<Decisions value={{ exclude_test_accounts: true }} set={set} />);
  fireEvent.click(screen.getByLabelText("统计时排除测试账号"));
  expect(set).toHaveBeenLastCalledWith({ exclude_test_accounts: false });
  ui.rerender(<Tags value={["one", "two"]} title="命令参数" set={set} />);
  fireEvent.change(screen.getAllByLabelText("命令参数")[1], {
    target: { value: "folder with spaces" },
  });
  expect(set).toHaveBeenLastCalledWith(["one", "folder with spaces"]);
});
