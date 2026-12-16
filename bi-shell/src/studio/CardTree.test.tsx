// @vitest-environment jsdom
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { StudioCanvas, cardPlacement } from "./StudioCanvas";
import { PageCanvas } from "../components/PageCanvas";
import { isContainer } from "../components/CardNodes";
import { WidgetInspector } from "./WidgetInspector";
import { clearCanvas, setCanvas, useCanvas } from "./canvasStore";
import type { PageSpec, WidgetSpec } from "../types";

const outer: WidgetSpec = {
  id: "outer",
  type: "card",
  title: "Parent",
  style: { padding: 0, margin: 8 },
};
const inner: WidgetSpec = {
  id: "inner",
  type: "layout",
  title: "Container",
  parent_id: "outer",
  layout: "stack",
};
const child: WidgetSpec = {
  id: "child",
  type: "text",
  title: "Leaf",
  parent_id: "inner",
  text: "Click here",
};
const aside: WidgetSpec = { id: "aside", type: "text", title: "Outside" };
const input: WidgetSpec = {
  id: "filter",
  type: "input",
  title: "Search",
  parent_id: "outer",
  input_type: "text",
};
const page: PageSpec = {
  project_id: "p",
  version: 1,
  template: "monitor",
  theme: "exec_brief",
  title: "Sales",
  global_filters: [],
  insights: {},
  widgets: [outer, aside, inner, child, input],
};
const hero: WidgetSpec = {
  id: "__bih_hero_1",
  type: "card",
  hero_card: true,
  title: "收入差异分析",
  subtitle: "实际与预算",
  style: { padding: 24, background: "#ffffff" },
};
const heroPage: PageSpec = {
  ...page,
  title: hero.title,
  subtitle: "实际与预算",
  global_filters: [
    {
      id: "region",
      label: "大区",
      type: "select",
      options: [{ label: "华东", value: "east" }],
    },
  ],
  widgets: [
    { ...outer, id: "__bih_hero", title: "已有同名 ID 的普通卡片" },
    { ...outer, id: "section-a", section_card: true, section: "01", title: "概览" },
    { ...outer, id: "section-b", section_card: true, section: "02", title: "明细" },
    hero,
  ],
};
function loadHero() {
  setCanvas({
    page: heroPage,
    byId: Object.fromEntries(heroPage.widgets.map((w) => [w.id, w])),
    revisions: { [hero.id]: "v1" },
  });
}
const props = {
  inspect: vi.fn(),
  reference: vi.fn(),
  catalog: vi.fn(),
  custom: {},
};
const node = (id: string) =>
  document.querySelector<HTMLElement>(`[data-widget-id="${id}"]`)!;
beforeEach(() => {
  setCanvas({
    pid: "p",
    page,
    byId: Object.fromEntries(page.widgets.map((w) => [w.id, w])),
  });
  vi.stubGlobal("CSS", { escape: (value: string) => value });
  Element.prototype.scrollIntoView ??= vi.fn();
});
afterEach(() => {
  cleanup();
  clearCanvas();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.clearAllMocks();
});
test("raw view shares the interactive tree without editor chrome or duplicate ids", () => {
  setCanvas({
    editing: true,
    focus: true,
    selected: "outer",
    loading: new Set(["child"]),
  });
  render(<StudioCanvas {...props} />);
  expect(document.querySelectorAll("[data-widget-id]")).toHaveLength(5);
  expect(screen.getByRole("heading", { level: 1, name: page.title })).toBeTruthy();
  expect(
    document.querySelector(
      "[data-editor-only],.studio-frame,.frame-tools,.bih-preview-hold-frame,.bih-reference-hold,.canvas-tools,.bih-loading-badge",
    ),
  ).toBeNull();
  expect(node("outer").contains(node("inner"))).toBe(true);
  expect(node("outer").style.padding).toBe("8px");
  expect(node("outer").style.margin).toBe("8px");
  expect(node("child").style.margin).toBe("");
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "north" } });
  expect(useCanvas.getState().filters).toEqual({ filter: "north" });
});
test("raw presentation starts without controls and reveals the card reference action after a hold", () => {
  vi.useFakeTimers();
  setCanvas({ focus: true, editing: true, selected: "outer" });
  render(<StudioCanvas {...props} />);

  expect(screen.queryByRole("button", { name: "引用卡片 Leaf" })).toBeNull();
  expect(
    document.querySelector(
      "[data-editor-only],.studio-frame,.frame-tools,.canvas-tools",
    ),
  ).toBeNull();
  fireEvent.pointerDown(node("child"), {
    pointerId: 17,
    pointerType: "touch",
    isPrimary: true,
    button: 0,
    clientX: 20,
    clientY: 20,
  });
  act(() => vi.advanceTimersByTime(520));
  const referenceButton = screen.getByRole("button", { name: "引用卡片 Leaf" });
  fireEvent.pointerUp(window, { pointerId: 17 });
  fireEvent.click(referenceButton);
  expect(props.reference).toHaveBeenCalledWith(child);
});
test("holding a card in normal preview reveals a reference button; movement and early release cancel it", () => {
  vi.useFakeTimers();
  render(<StudioCanvas {...props} />);

  fireEvent.pointerDown(node("child"), {
    pointerId: 7,
    pointerType: "touch",
    isPrimary: true,
    button: 0,
    clientX: 20,
    clientY: 20,
  });
  fireEvent.pointerMove(window, { pointerId: 7, clientX: 36, clientY: 20 });
  act(() => vi.advanceTimersByTime(600));
  expect(screen.queryByRole("button", { name: "引用卡片 Leaf" })).toBeNull();
  fireEvent.pointerUp(window, { pointerId: 7 });

  fireEvent.pointerDown(node("child"), {
    pointerId: 8,
    pointerType: "touch",
    isPrimary: true,
    button: 0,
    clientX: 20,
    clientY: 20,
  });
  fireEvent.pointerUp(window, { pointerId: 8 });
  act(() => vi.advanceTimersByTime(600));
  expect(screen.queryByRole("button", { name: "引用卡片 Leaf" })).toBeNull();

  fireEvent.pointerDown(node("child"), {
    pointerId: 9,
    pointerType: "touch",
    isPrimary: true,
    button: 0,
    clientX: 20,
    clientY: 20,
  });
  act(() => vi.advanceTimersByTime(520));
  const referenceButton = screen.getByRole("button", { name: "引用卡片 Leaf" });
  fireEvent.pointerUp(window, { pointerId: 9 });
  fireEvent.click(referenceButton);
  expect(props.reference).toHaveBeenCalledWith(child);
});
test("zero-padding parent containers reserve a referenceable hit area", () => {
  vi.useFakeTimers();
  render(<StudioCanvas {...props} />);
  expect(node("outer").style.padding).toBe("8px");
  fireEvent.pointerDown(node("outer"), {
    pointerId: 21,
    pointerType: "touch",
    isPrimary: true,
    button: 0,
    clientX: 4,
    clientY: 4,
  });
  act(() => vi.advanceTimersByTime(520));
  const button = screen.getByRole("button", { name: "引用卡片 Parent" });
  fireEvent.pointerUp(window, { pointerId: 21 });
  fireEvent.click(button);
  expect(props.reference).toHaveBeenCalledWith(outer);
});
test("editing selects deepest card; breadcrumb selects descendants even with no padding", () => {
  render(<StudioCanvas {...props} />);
  fireEvent.click(screen.getByText("Click here"));
  expect(useCanvas.getState().selected).toBeNull();
  fireEvent.keyDown(window, { key: "e", ctrlKey: true });
  fireEvent.click(screen.getByText("Click here"));
  expect(useCanvas.getState().selected).toBe("child");
  expect(node("outer").classList.contains("chosen")).toBe(false);
  expect(document.querySelectorAll(".frame-tools")).toHaveLength(1);
  fireEvent.click(within(node("child")).getByRole("button", { name: "引用卡片" }));
  expect(props.reference).toHaveBeenCalledWith(child);
  const path = screen.getByRole("navigation", { name: "卡片路径" });
  fireEvent.click(within(path).getByText("Parent"));
  expect(useCanvas.getState().selected).toBe("outer");
  expect(node("child").classList.contains("in-selection")).toBe(true);
  expect(node("inner").classList.contains("in-selection")).toBe(true);
  expect(node("aside").classList.contains("in-selection")).toBe(false);
  fireEvent.click(screen.getByText("完成编辑"));
  expect(document.querySelector(".frame-tools")).toBeNull();
});
test("a narrow layout keeps the toolbar outside its children and the actions outside the scroller", () => {
  const compact: WidgetSpec = {
    ...inner,
    layout: "flex",
    style: { max_width: 96 },
  };
  const widgets = [outer, compact, child];
  setCanvas({
    page: { ...page, widgets },
    byId: Object.fromEntries(widgets.map((w) => [w.id, w])),
    editing: true,
    selected: compact.id,
  });
  render(<StudioCanvas {...props} />);

  const card = node(compact.id);
  const toolbar = within(card).getByRole("toolbar", { name: "编辑 Container" });
  expect(card.firstElementChild).toBe(toolbar);
  expect(card.querySelector(".bih-card-flex")?.contains(node(child.id))).toBe(true);
  const buttons = within(toolbar).getAllByRole("button");
  expect(buttons[0].getAttribute("aria-label")).toBe("拖动排序或放入容器");
  const more = within(toolbar).getByRole("button", { name: "卡片操作" });
  expect(buttons.at(-1)).toBe(more);
  fireEvent.click(more);
  const first = screen.getByRole("button", { name: "导出 PNG" });
  expect(card.contains(first)).toBe(false);
  expect(document.activeElement).toBe(first);
  fireEvent.keyDown(first, { key: "End" });
  const last = screen.getByRole("button", { name: "删除卡片" });
  expect(document.activeElement).toBe(last);
  fireEvent.keyDown(last, { key: "Escape" });
  expect(more.getAttribute("aria-expanded")).toBe("false");
  expect(document.activeElement).toBe(more);
  expect(useCanvas.getState().selected).toBe(compact.id);
});
test.each([false, true])("the actual page heading is a single, hold-to-reference card (raw=%s)", (focus) => {
  vi.useFakeTimers();
  loadHero();
  setCanvas({ focus });
  render(<StudioCanvas {...props} />);

  const heading = screen.getByRole("heading", { level: 1, name: heroPage.title });
  const frame = node(hero.id);
  expect(heading.closest("header.bih-hero-card")).toBe(frame);
  expect(document.querySelectorAll("[data-hero-card]")).toHaveLength(1);
  expect(document.querySelectorAll("[data-widget-id]")).toHaveLength(heroPage.widgets.length);
  expect(frame.classList.contains("bih-node-card")).toBe(false);
  expect(frame.parentElement?.firstElementChild).toBe(frame);
  expect(frame.nextElementSibling).toBe(screen.getByRole("navigation", { name: "章节导航" }));
  expect(frame.style.padding).toBe("24px");
  expect(frame.style.backgroundImage).toBe("none");
  expect(frame.querySelector("[data-editor-only]")).toBeNull();
  expect(node("__bih_hero").textContent).toContain("已有同名 ID 的普通卡片");
  fireEvent.click(within(frame).getByRole("button", { name: "华东" }));
  expect(useCanvas.getState().filters.region).toBe("east");
  fireEvent.pointerDown(heading, { pointerId: 42, button: 0 });
  act(() => vi.advanceTimersByTime(520));
  fireEvent.pointerUp(window, { pointerId: 42 });
  fireEvent.click(within(frame).getByRole("button", { name: "引用卡片 收入差异分析" }));
  expect(props.reference).toHaveBeenCalledWith(hero);
  expect(frame.querySelector("[data-editor-only]")).toBeNull();
});
test("the fixed heading is first in layers and offers inspection, reference and capture, not tree edits", () => {
  loadHero();
  setCanvas({ editing: true });
  render(<StudioCanvas {...props} />);
  fireEvent.click(screen.getByRole("combobox", { name: "卡片层级" }));
  const layer = screen.getAllByRole("option")[1];
  expect(layer.getAttribute("data-value")).toBe(hero.id);
  fireEvent.click(layer);
  expect(useCanvas.getState().selected).toBe(hero.id);
  expect(isContainer(hero)).toBe(false);
  fireEvent.click(screen.getByRole("heading", { level: 2, name: "概览" }));
  expect(useCanvas.getState().selected).toBe("section-a");
  fireEvent.click(screen.getByRole("heading", { level: 1, name: heroPage.title }));
  expect(useCanvas.getState().selected).toBe(hero.id);
  const tools = within(node(hero.id)).getByRole("toolbar");
  expect(node(hero.id).querySelector(".grip, .frame-resize")).toBeNull();
  expect(within(tools).queryByText(/子项/)).toBeNull();
  fireEvent.click(within(tools).getByText("属性"));
  expect(props.inspect).toHaveBeenCalledWith(hero);
  fireEvent.click(within(tools).getByText("引用卡片"));
  expect(props.reference).toHaveBeenCalledWith(hero);
  fireEvent.click(within(tools).getByRole("button", { name: "卡片操作" }));
  expect(screen.getByText("导出 PNG")).toBeTruthy();
  expect(screen.getByText("附到对话")).toBeTruthy();
  expect(screen.queryByText(/复制卡片|删除卡片/)).toBeNull();
});
test("header properties patch the fixed ID and refresh just the heading without a generic card schema", async () => {
  loadHero();
  setCanvas({ editing: true, selected: hero.id });
  const updated = { ...hero, title: "收入差异复盘" };
  const styled = { ...updated, style: { ...updated.style, padding: 12 } };
  const http = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ widget: updated, revision: "v2" }))
    .mockResolvedValueOnce(Response.json({ widget: styled, revision: "v3" }));
  vi.stubGlobal("fetch", http);
  render(
    <>
      <StudioCanvas {...props} />
      <WidgetInspector relations={[]} reference={props.reference} componentIds={[]} />
    </>,
  );
  const inspector = within(document.querySelector<HTMLElement>(".inspector")!);
  expect(inspector.getByText(hero.id)).toBeTruthy();
  expect(inspector.queryByText(/所属容器|组件类型|高级配置/)).toBeNull();
  for (const label of ["副标题", "组织标识", "数据周期说明", "口径说明", "内边距", "外边距"])
    expect(inspector.getByLabelText(label)).toBeTruthy();
  const title = inspector.getByLabelText("标题");
  fireEvent.change(title, { target: { value: updated.title } });
  fireEvent.blur(title);
  await screen.findByRole("heading", { level: 1, name: updated.title });
  const padding = inspector.getByLabelText("内边距");
  expect(padding.getAttribute("min")).toBe("8");
  fireEvent.change(padding, { target: { value: "12" } });
  await act(async () => {
    fireEvent.blur(padding);
  });
  expect(node(hero.id).style.padding).toBe("12px");
  const patches = http.mock.calls.map(([url, init]) => {
    expect(url).toBe(`/api/projects/p/widgets/${hero.id}`);
    expect(init?.method).toBe("PATCH");
    return JSON.parse(String(init?.body));
  });
  expect(patches).toMatchObject([
    { revision: "v1", patch: { title: updated.title }, replace: false },
    { revision: "v2", patch: { style: { padding: 12 } }, replace: false },
  ]);
});
test("the offline renderer does not add an empty content grid for a header-only page", () => {
  render(
    <PageCanvas
      page={{ ...heroPage, widgets: [hero] }}
      activeFilters={{}}
      widgetData={{}}
      onApplyFilters={vi.fn()}
    />,
  );
  expect(node(hero.id).tagName).toBe("HEADER");
  expect(node(hero.id).nextElementSibling).toBeNull();
  expect(screen.getAllByText(heroPage.title)).toHaveLength(1);
  expect(document.querySelector(".bih-grid, .bih-section-card, [data-editor-only]")).toBeNull();
});
test("section headings are selectable, referenceable card nodes with stable IDs", () => {
  const section: WidgetSpec = {
    id: "__bih_section_demo",
    type: "card",
    title: "收入差异分析",
    section: "00",
    section_card: true,
    style: { padding: 16 },
  };
  const content: WidgetSpec = {
    id: "actual-vs-budget",
    type: "text",
    title: "收入差异",
    parent_id: section.id,
  };
  const sectionPage = { ...page, widgets: [section, content, aside] };
  setCanvas({
    page: sectionPage,
    byId: Object.fromEntries(sectionPage.widgets.map((w) => [w.id, w])),
    editing: true,
  });
  render(<StudioCanvas {...props} />);

  expect(node(section.id).id).toBe("section-00");
  expect(node(section.id).contains(node(content.id))).toBe(true);
  expect(node("aside")).toBeDefined();
  expect(node(section.id).contains(node("aside"))).toBe(false);
  fireEvent.click(
    within(node(section.id)).getByRole("heading", { name: "收入差异分析" }),
  );
  expect(useCanvas.getState().selected).toBe(section.id);
  fireEvent.click(within(node(section.id)).getByRole("button", { name: "引用卡片" }));
  expect(props.reference).toHaveBeenCalledWith(section);
});
test("unavailable data replaces only the disconnected child, not its siblings", () => {
  render(<StudioCanvas {...props} />);
  act(() =>
    setCanvas({
      results: {
        child: { widget_id: "child", kind: "missing", error: "待重连：销售表" },
      },
    }),
  );
  expect(within(node("child")).getByText("待重连：销售表")).toBeDefined();
  expect(screen.getByText("Outside")).toBeDefined();
  expect(screen.getByRole("textbox")).toBeDefined();
});

test("drop edges sort siblings while the center nests cards only in containers", () => {
  const at = (clientY: number, target: WidgetSpec) =>
    cardPlacement(
      {
        activatorEvent: new MouseEvent("mousedown", { clientY }),
        delta: { x: 0, y: 0 },
        over: {
          id: target.id,
          disabled: false,
          data: { current: {} },
          rect: {
            top: 20,
            left: 0,
            right: 100,
            bottom: 120,
            width: 100,
            height: 100,
          },
        },
      },
      target,
    );
  expect(at(25, outer)).toBe("before");
  expect(at(69, outer)).toBe("inside");
  expect(at(115, outer)).toBe("after");
  expect(at(69, child)).toBe("before");
  expect(at(79, child)).toBe("after");
  expect(at(69, hero)).toBe("");
});

test("right-click opens card reference menu without entering edit mode in preview and raw mode", () => {
  render(<StudioCanvas {...props} />);
  expect(useCanvas.getState().editing).toBe(false);
  fireEvent.contextMenu(node("child"), { clientX: 40, clientY: 30 });
  const refBtn = screen.getByRole("button", { name: "引用卡片 Leaf" });
  expect(screen.getByRole("button", { name: "引用并截图 Leaf" })).toBeDefined();
  fireEvent.click(refBtn);
  expect(props.reference).toHaveBeenCalledWith(child);
  expect(useCanvas.getState().editing).toBe(false);

  cleanup();
  props.reference.mockClear();
  setCanvas({ focus: true, editing: false });
  render(<StudioCanvas {...props} />);
  fireEvent.contextMenu(node("child"), { clientX: 40, clientY: 30 });
  fireEvent.click(screen.getByRole("button", { name: "引用卡片 Leaf" }));
  expect(props.reference).toHaveBeenCalledWith(child);
});

test("single default 00 section wrapping a full-width HtmlCard hides 00 核心概览 header automatically", () => {
  const htmlSection: WidgetSpec = {
    id: "__bih_section_00",
    type: "card",
    title: "核心概览",
    section: "00",
    section_card: true,
    show_title: false,
  };
  const htmlWidget: WidgetSpec = {
    id: "deal_html",
    type: "html",
    title: "成交看板",
    span: 12,
    html: "<div>demo</div>",
    parent_id: "__bih_section_00",
  };
  setCanvas({
    page: { ...page, widgets: [hero, htmlSection, htmlWidget] },
    byId: { [hero.id]: hero, [htmlSection.id]: htmlSection, [htmlWidget.id]: htmlWidget },
  });
  render(<StudioCanvas {...props} />);
  expect(document.querySelector(".bih-section-header")).toBeNull();
});
