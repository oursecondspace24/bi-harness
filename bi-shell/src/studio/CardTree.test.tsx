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
});
