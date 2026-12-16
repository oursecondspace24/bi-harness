"""Single-file zero-dependency HTML renderer for Dataset Documentation (`data-doc`).

Replicates the exact visual system of the ToB DataAgent dataset doc layout:
- Blue gradient header (#1d4ed8 -> #2563eb)
- Sticky 220px left sidebar with 8 section tabs
- Clean white card body with data tables, info/warn callouts, 3-column SVG lineage graph,
  grouped field dictionary, multi-tab copyable dark code blocks, and changelog.
"""

from __future__ import annotations

import html
import re
import xml.etree.ElementTree as ET
from html.parser import HTMLParser
from typing import Iterable

from bi_harness.doc.schemas import CalloutSpec, DataDocSpec, LineageSpec

_ALLOWED_RICH_TAGS = frozenset({"code", "b", "strong", "i", "em", "br", "span", "sub", "sup", "small", "a"})
_VOID_RICH_TAGS = frozenset({"br"})
_SAFE_CLASS_RE = re.compile(r"^[a-zA-Z0-9 _-]{1,64}$")
_SAFE_HREF_RE = re.compile(r"^(?:https?://|mailto:|#)", re.IGNORECASE)


class _RichTextSanitizer(HTMLParser):
    """Strict allowlist HTML sanitizer for documentation rich-text cells."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=False)
        self.parts: list[str] = []
        self.stack: list[str] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        t = tag.lower()
        if t not in _ALLOWED_RICH_TAGS:
            return
        safe_attrs: list[str] = []
        if t == "span":
            for k, v in attrs:
                if k.lower() == "class" and v and _SAFE_CLASS_RE.fullmatch(v.strip()):
                    safe_attrs.append(f' class="{html.escape(v.strip(), quote=True)}"')
                    break
        elif t == "a":
            href = next((v.strip() for k, v in attrs if k.lower() == "href" and v), "")
            if href and _SAFE_HREF_RE.match(href):
                safe_attrs.append(f' href="{html.escape(href, quote=True)}"')
                safe_attrs.append(' target="_blank" rel="noopener noreferrer"')
            else:
                return
        self.parts.append(f"<{t}{''.join(safe_attrs)}>")
        if t not in _VOID_RICH_TAGS:
            self.stack.append(t)

    def handle_startendtag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        t = tag.lower()
        if t == "br":
            self.parts.append("<br>")

    def handle_endtag(self, tag: str) -> None:
        t = tag.lower()
        if t in self.stack:
            while self.stack:
                top = self.stack.pop()
                self.parts.append(f"</{top}>")
                if top == t:
                    break

    def handle_data(self, data: str) -> None:
        self.parts.append(html.escape(data, quote=True))

    def handle_entityref(self, name: str) -> None:
        self.parts.append(f"&{html.escape(name, quote=True)};")

    def handle_charref(self, name: str) -> None:
        self.parts.append(f"&#{html.escape(name, quote=True)};")

    def finish(self) -> str:
        while self.stack:
            self.parts.append(f"</{self.stack.pop()}>")
        return "".join(self.parts)


def _safe_rich(text: str) -> str:
    """Permit only safe inline documentation markup while escaping all other tags and attributes."""
    if not text:
        return ""
    parser = _RichTextSanitizer()
    parser.feed(text)
    parser.close()
    return parser.finish()


_ALLOWED_SVG_TAGS = {
    "svg": "svg",
    "g": "g",
    "defs": "defs",
    "marker": "marker",
    "rect": "rect",
    "circle": "circle",
    "ellipse": "ellipse",
    "line": "line",
    "polyline": "polyline",
    "polygon": "polygon",
    "path": "path",
    "text": "text",
    "tspan": "tspan",
    "title": "title",
    "desc": "desc",
    "lineargradient": "linearGradient",
    "radialgradient": "radialGradient",
    "stop": "stop",
}
_DANGEROUS_SVG_VAL_RE = re.compile(r"(?:javascript|vbscript|data)\s*:|expression\s*\(|url\s*\(\s*['\"]?\s*https?:", re.IGNORECASE)


def _sanitize_svg_raw(svg_raw: str) -> str | None:
    """Validate and rebuild inline SVG using a strict tag/attribute allowlist."""
    raw = (svg_raw or "").strip()
    if not raw.startswith("<svg") or "<!DOCTYPE" in raw.upper() or "<!ENTITY" in raw.upper():
        return None
    try:
        root = ET.fromstring(raw)
    except ET.ParseError:
        return None

    def _clean(el: ET.Element) -> ET.Element | None:
        local = el.tag.rsplit("}", 1)[-1].lower() if isinstance(el.tag, str) else ""
        canonical = _ALLOWED_SVG_TAGS.get(local)
        if not canonical:
            return None
        clean_attrs: dict[str, str] = {}
        for k, v in el.attrib.items():
            attr_local = k.rsplit("}", 1)[-1].lower()
            if attr_local.startswith("on") or attr_local in ("href", "src", "formaction"):
                continue
            val = str(v or "")
            if _DANGEROUS_SVG_VAL_RE.search(val):
                continue
            clean_attrs[k.rsplit("}", 1)[-1]] = val
        out = ET.Element(canonical, clean_attrs)
        out.text = el.text
        for child in el:
            cleaned_child = _clean(child)
            if cleaned_child is not None:
                cleaned_child.tail = child.tail
                out.append(cleaned_child)
        return out

    sanitized = _clean(root)
    if sanitized is None or sanitized.tag != "svg":
        return None
    return ET.tostring(sanitized, encoding="unicode")


def _esc(text: str | None) -> str:
    return html.escape(text or "", quote=True)


ICON_DB_HEADER = (
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" '
    'style="width:24px;height:24px">'
    '<ellipse cx="12" cy="5" rx="9" ry="3"></ellipse>'
    '<path d="M3 5v14c0 1.66 4 3 9 3s9-1.34 9-3V5"></path>'
    '<path d="M3 12c0 1.66 4 3 9 3s9-1.34 9-3"></path>'
    "</svg>"
)

SECTION_ICONS = {
    "overview": (
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">'
        '<rect x="3" y="3" width="18" height="18" rx="2"></rect>'
        '<line x1="3" y1="9" x2="21" y2="9"></line>'
        '<line x1="3" y1="15" x2="21" y2="15"></line></svg>'
    ),
    "define": (
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">'
        '<path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"></path>'
        '<path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"></path></svg>'
    ),
    "metrics": (
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">'
        '<line x1="12" y1="1" x2="12" y2="23"></line>'
        '<path d="M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6"></path></svg>'
    ),
    "rules": (
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">'
        '<path d="M9 11l3 3L22 4"></path>'
        '<path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"></path></svg>'
    ),
    "lineage": (
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">'
        '<line x1="6" y1="3" x2="6" y2="15"></line>'
        '<circle cx="18" cy="6" r="3"></circle>'
        '<circle cx="6" cy="18" r="3"></circle>'
        '<path d="M18 9a9 9 0 0 1-9 9"></path></svg>'
    ),
    "fields": (
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">'
        '<polygon points="12 2 2 7 12 12 22 7 12 2"></polygon>'
        '<polyline points="2 17 12 22 22 17"></polyline>'
        '<polyline points="2 12 12 17 22 12"></polyline></svg>'
    ),
    "sql": (
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">'
        '<polyline points="16 18 22 12 16 6"></polyline>'
        '<polyline points="8 6 2 12 8 18"></polyline></svg>'
    ),
    "changelog": (
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">'
        '<circle cx="12" cy="12" r="10"></circle>'
        '<polyline points="12 6 12 12 16 14"></polyline></svg>'
    ),
}

ICON_INFO = (
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">'
    '<circle cx="12" cy="12" r="10"></circle>'
    '<line x1="12" y1="16" x2="12" y2="12"></line>'
    '<line x1="12" y1="8" x2="12.01" y2="8"></line></svg>'
)

ICON_WARN = (
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">'
    '<path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"></path>'
    '<line x1="12" y1="9" x2="12" y2="13"></line>'
    '<line x1="12" y1="17" x2="12.01" y2="17"></line></svg>'
)

BASE_CSS = """  * { margin: 0; padding: 0; box-sizing: border-box; }
  body {
    font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif;
    background: #f3f4f6;
    color: #1f2937;
    line-height: 1.6;
  }

  /* 顶部Header */
  .header {
    background: linear-gradient(135deg, #1d4ed8 0%, #2563eb 100%);
    color: white;
    padding: 20px 16px;
  }
  .header-inner { max-width: 1200px; margin: 0 auto; }
  .header h1 {
    font-size: 18px;
    font-weight: 600;
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .header .subtitle {
    margin-top: 6px;
    font-size: 14px;
    color: #bfdbfe;
  }

  /* 主体布局 */
  .main {
    max-width: 1200px;
    margin: 16px auto;
    padding: 0 12px;
    display: flex;
    gap: 16px;
    align-items: flex-start;
  }

  /* 侧边栏 */
  .sidebar {
    width: 220px;
    flex-shrink: 0;
    position: sticky;
    top: 12px;
    background: white;
    border-radius: 12px;
    padding: 8px;
    box-shadow: 0 1px 3px rgba(0,0,0,0.1);
  }
  .nav-item {
    display: flex;
    align-items: center;
    gap: 8px;
    width: 100%;
    padding: 10px 8px;
    border: none;
    background: transparent;
    text-align: left;
    font-size: 14px;
    color: #4b5563;
    cursor: pointer;
    border-radius: 8px;
    transition: all 0.2s;
  }
  .nav-item:hover { background: #f3f4f6; }
  .nav-item.active {
    background: #dbeafe;
    color: #1d4ed8;
    font-weight: 500;
  }
  .nav-item svg { width: 16px; height: 16px; flex-shrink: 0; }

  /* 主内容区 */
  .content {
    flex: 1;
    min-width: 0;
    background: white;
    border-radius: 12px;
    padding: 20px;
    box-shadow: 0 1px 3px rgba(0,0,0,0.1);
  }
  .section { display: none; }
  .section.active { display: block; }

  /* 章节标题 */
  .section-title {
    display: flex;
    align-items: center;
    gap: 8px;
    border-bottom: 2px solid #2563eb;
    padding-bottom: 8px;
    margin-bottom: 12px;
  }
  .section-title svg { width: 20px; height: 20px; color: #2563eb; }
  .section-title h2 {
    font-size: 16px;
    font-weight: 600;
    color: #111827;
  }

  /* 标签 */
  .tag {
    display: inline-block;
    padding: 2px 8px;
    border-radius: 4px;
    font-size: 12px;
  }
  .tag-blue { background: #dbeafe; color: #1d4ed8; }
  .tag-green { background: #dcfce7; color: #15803d; }
  .tag-amber { background: #fef3c7; color: #92400e; }
  .tag-gray { background: #f3f4f6; color: #4b5563; }
  .tag-purple { background: #ede9fe; color: #6b21a8; }

  /* 提示框 */
  .callout {
    display: flex;
    gap: 8px;
    border-radius: 8px;
    padding: 12px;
    margin: 12px 0;
  }
  .callout-info {
    background: #eff6ff;
    border: 1px solid #bfdbfe;
    color: #1e40af;
  }
  .callout-warn {
    background: #fffbeb;
    border: 1px solid #fde68a;
    color: #92400e;
  }
  .callout svg { width: 16px; height: 16px; flex-shrink: 0; margin-top: 2px; }
  .callout .title { font-weight: 500; font-size: 14px; margin-bottom: 4px; }
  .callout .body { font-size: 14px; }

  /* 数据表格 */
  .data-table {
    width: 100%;
    border-collapse: collapse;
    font-size: 14px;
    margin: 12px 0;
  }
  .data-table th {
    background: #f9fafb;
    border-bottom: 1px solid #e5e7eb;
    padding: 8px 12px;
    text-align: left;
    font-weight: 500;
    color: #4b5563;
    white-space: nowrap;
  }
  .data-table td {
    border-bottom: 1px solid #f3f4f6;
    padding: 8px 12px;
    color: #374151;
    vertical-align: top;
  }
  .data-table tr:hover td { background: #f9fafb; }

  /* 代码块 */
  .code-block {
    border-radius: 8px;
    overflow: hidden;
    margin: 12px 0;
  }
  .code-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    background: #2d2d2d;
    padding: 6px 12px;
  }
  .code-header .lang {
    font-family: monospace;
    font-size: 12px;
    color: #9ca3af;
  }
  .code-header .copy-btn {
    display: flex;
    align-items: center;
    gap: 4px;
    padding: 2px 8px;
    border: none;
    background: transparent;
    color: #d1d5db;
    font-size: 12px;
    cursor: pointer;
    border-radius: 4px;
  }
  .code-header .copy-btn:hover { background: rgba(255,255,255,0.1); }
  .code-body {
    background: #1e1e1e;
    padding: 12px;
    max-height: 420px;
    overflow: auto;
  }
  .code-body code {
    font-family: "SF Mono", Monaco, monospace;
    font-size: 13px;
    line-height: 1.6;
    color: #e5e7eb;
    white-space: pre;
  }

  /* SQL标签页 */
  .sql-tabs {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
    margin-bottom: 8px;
  }
  .sql-tab {
    padding: 6px 12px;
    border: none;
    border-radius: 6px;
    background: #f3f4f6;
    color: #4b5563;
    font-size: 14px;
    cursor: pointer;
    transition: all 0.2s;
  }
  .sql-tab:hover { background: #e5e7eb; }
  .sql-tab.active {
    background: #2563eb;
    color: white;
  }
  .sql-content { display: none; }
  .sql-content.active { display: block; }

  /* 血缘图 */
  .lineage-container {
    border-radius: 12px;
    border: 1px solid #e5e7eb;
    background: linear-gradient(to bottom, #f8fafc, white);
    padding: 8px;
    overflow-x: auto;
    margin: 12px 0;
  }
  .lineage-svg { width: 100%; min-width: 720px; height: auto; }

  /* 卡片网格 */
  .card-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(280px, 1fr));
    gap: 12px;
    margin: 12px 0;
  }
  .card {
    border-radius: 8px;
    padding: 12px;
  }
  .card-blue {
    background: #eff6ff;
    border: 1px solid #bfdbfe;
  }
  .card-green {
    background: #f0fdf4;
    border: 1px solid #bbf7d0;
  }
  .card .card-title {
    font-weight: 500;
    font-size: 14px;
    margin-bottom: 4px;
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .card .card-title svg { width: 16px; height: 16px; }
  .card .card-table-name {
    font-family: monospace;
    font-size: 14px;
    margin-bottom: 4px;
    word-break: break-all;
  }
  .card-blue .card-table-name { color: #1d4ed8; }
  .card-green .card-table-name { color: #15803d; }
  .card .card-desc {
    font-size: 14px;
    color: #4b5563;
  }

  /* 响应式 */
  @media (max-width: 768px) {
    .main { flex-direction: column; }
    .sidebar { width: 100%; position: static; }
  }"""


def _render_callout(c: CalloutSpec) -> str:
    cls = "callout-warn" if c.tone == "warn" else "callout-info"
    icon = ICON_WARN if c.tone == "warn" else ICON_INFO
    return (
        f'<div class="callout {cls}">\n'
        f"  {icon}\n"
        f'  <div><div class="title">{_safe_rich(c.title)}</div>'
        f'<div class="body">{_safe_rich(c.body)}</div></div>\n'
        f"</div>"
    )


def _render_callouts(items: Iterable[CalloutSpec]) -> str:
    return "\n".join(_render_callout(c) for c in items)


def _render_lineage_svg(lin: LineageSpec, default_table_name: str) -> str:
    if lin.svg_raw and (safe_svg := _sanitize_svg_raw(lin.svg_raw)):
        return f'<div class="lineage-container">\n{safe_svg}\n</div>'

    up_nodes = lin.upstream_nodes
    cte_steps = lin.cte_steps
    down_nodes = lin.downstream_nodes

    # Compute left column geometry
    up_y = 42
    up_positions: list[tuple[int, int]] = []
    for idx, _ in enumerate(up_nodes):
        h = 44 if idx == 0 else 40
        up_positions.append((up_y, h))
        up_y += h + 8
    left_bottom = up_y + 12

    # Compute center CTE box geometry
    cte_line_h = 22
    cte_h = max(140, 32 + len(cte_steps) * cte_line_h)
    # Compute right column geometry (target box + downstream boxes)
    target = lin.target_box
    name_lines = target.name_lines if target else [default_table_name]
    bullets = target.bullets if target else []
    target_h = 24 + len(name_lines) * 16 + (20 if (target and target.subtitle) else 0) + len(bullets) * 16 + 16
    target_h = max(target_h, 110)

    down_total_h = len(down_nodes) * 48
    right_total_h = target_h + (18 + down_total_h if down_nodes else 0)

    content_h = max(left_bottom - 42, cte_h, right_total_h)
    svg_h = max(320, int(content_h + 70))

    # Vertically center CTE box and right stack relative to content_h
    cte_y = 42 + max(0, (content_h - cte_h) // 2)
    right_top = 42 + max(0, (content_h - right_total_h) // 2)
    # Avoid pushing target too high if left has many nodes; keep clean visual balance
    if up_nodes and right_top > 180 and right_total_h + 168 <= svg_h:
        right_top = min(right_top, 168)

    parts: list[str] = [
        '<div class="lineage-container">',
        f'<svg class="lineage-svg" viewBox="0 0 1040 {svg_h}" xmlns="http://www.w3.org/2000/svg">',
        '<defs><marker id="ar" markerWidth="8" markerHeight="8" refX="6" refY="3" orient="auto">'
        '<path d="M0,0 L6,3 L0,6 z" fill="#94a3b8"></path></marker></defs>',
        f'<text x="16" y="24" font-size="12" fill="#64748b">{_esc(lin.upstream_title)}</text>',
        f'<text x="404" y="24" font-size="12" fill="#64748b">{_esc(lin.cte_title)}</text>',
        f'<text x="700" y="24" font-size="12" fill="#64748b">{_esc(lin.target_title)}</text>',
    ]

    # Upstream nodes + connectors to CTE box
    n_up = len(up_nodes)
    for i, node in enumerate(up_nodes):
        y, h = up_positions[i]
        is_warn = node.kind in ("afs", "csv")
        fill = "#fef2f2" if is_warn else "#eff6ff"
        stroke = "#fecaca" if is_warn else "#bfdbfe"
        tcolor = "#b91c1c" if is_warn else "#1d4ed8"
        parts.append(
            f'<rect x="16" y="{y}" width="316" height="{h}" rx="7" fill="{fill}" stroke="{stroke}"></rect>'
        )
        parts.append(
            f'<text x="28" y="{y + 18}" font-size="11" font-family="monospace" fill="{tcolor}">'
            f"{_esc(node.name)}</text>"
        )
        if node.desc:
            parts.append(
                f'<text x="28" y="{y + h - 8}" font-size="10" fill="#64748b">{_esc(node.desc)}</text>'
            )
        # Connector path to CTE box
        src_y = y + h // 2
        if n_up == 1:
            dst_y = cte_y + cte_h // 2
        else:
            frac = i / max(1, n_up - 1)
            dst_y = int(cte_y + 18 + frac * max(20, cte_h - 36))
        parts.append(f'<path d="M332 {src_y} L398 {dst_y}" stroke="#cbd5e1" stroke-width="1"></path>')

    # CTE processing box
    parts.append(
        f'<rect x="400" y="{cte_y}" width="236" height="{cte_h}" rx="8" fill="#dbeafe" stroke="#93c5fd"></rect>'
    )
    cy = cte_y + 24
    for step in cte_steps:
        if step.tone == "danger":
            color, fsize = "#ef4444", "10"
        elif step.tone == "muted":
            color, fsize = "#64748b", "10"
        else:
            color, fsize = "#1e3a8a", "11"
        parts.append(
            f'<text x="518" y="{cy}" font-size="{fsize}" fill="{color}" text-anchor="middle">'
            f"{_esc(step.text)}</text>"
        )
        cy += cte_line_h

    # Arrow from CTE box to Target box
    mid_y = max(right_top + 24, min(right_top + target_h - 24, cte_y + cte_h // 2))
    parts.append(
        f'<path d="M638 {mid_y} L682 {mid_y}" stroke="#94a3b8" stroke-width="1.5" marker-end="url(#ar)"></path>'
    )

    # Target output box
    parts.append(
        f'<rect x="686" y="{right_top}" width="330" height="{target_h}" rx="8" fill="#dbeafe" stroke="#60a5fa"></rect>'
    )
    ty = right_top + 22
    for nl in name_lines:
        parts.append(
            f'<text x="698" y="{ty}" font-size="11" font-family="monospace" fill="#1e3a8a">{_esc(nl)}</text>'
        )
        ty += 16
    if target and target.subtitle:
        ty += 4
        parts.append(f'<text x="698" y="{ty}" font-size="10" fill="#64748b">{_esc(target.subtitle)}</text>')
        ty += 20
    for b in bullets:
        bcolor = "#ef4444" if b.tone == "danger" else "#64748b"
        parts.append(f'<text x="698" y="{ty}" font-size="10" fill="{bcolor}">{_esc(b.text)}</text>')
        ty += 16

    # Downstream boxes
    dy = right_top + target_h + 18
    prev_bottom = right_top + target_h
    for dn in down_nodes:
        parts.append(
            f'<path d="M851 {prev_bottom} L851 {dy}" stroke="#86efac" stroke-width="1.2" marker-end="url(#ar)"></path>'
        )
        parts.append(
            f'<rect x="686" y="{dy}" width="330" height="40" rx="7" fill="#f0fdf4" stroke="#bbf7d0"></rect>'
        )
        parts.append(f'<text x="698" y="{dy + 18}" font-size="11" fill="#15803d">{_esc(dn.name)}</text>')
        if dn.desc:
            parts.append(f'<text x="698" y="{dy + 33}" font-size="10" fill="#64748b">{_esc(dn.desc)}</text>')
        prev_bottom = dy + 40
        dy += 48

    parts.append("</svg></div>")
    return "\n".join(parts)


def render_data_doc_html(doc: DataDocSpec) -> str:
    """Render a validated DataDocSpec into a single self-contained HTML string."""
    page_title = doc.page_title or f"{doc.table_name} · 数据文档"

    # 1. Overview section
    ov_rows = ['<table class="data-table">', '<tbody><tr><th style="width:160px">项目</th><th>内容</th></tr>']
    for r in doc.overview_rows:
        ov_rows.append(f"<tr><td>{_safe_rich(r.label)}</td><td>{_safe_rich(r.value)}</td></tr>")
    ov_rows.append("</tbody></table>")
    overview_html = "\n".join(ov_rows)
    if doc.overview_callouts:
        overview_html += "\n\n" + _render_callouts(doc.overview_callouts)

    # 2. Definitions section
    def_parts: list[str] = []
    for idx, blk in enumerate(doc.definitions):
        mt = "12px" if idx == 0 else "16px"
        def_parts.append(f'<h3 style="font-size:15px;margin:{mt} 0 6px;color:#1d4ed8">{_safe_rich(blk.heading)}</h3>')
        if blk.intro:
            def_parts.append(f'<p style="font-size:14px;color:#4b5563">{_safe_rich(blk.intro)}</p>')
        if blk.columns and blk.rows:
            ths = []
            for col in blk.columns:
                w = f' style="width:{_esc(col.width)}"' if col.width else ""
                ths.append(f"<th{w}>{_safe_rich(col.label)}</th>")
            tbl = ['<table class="data-table">', f'<tbody><tr>{"".join(ths)}</tr>']
            for row in blk.rows:
                tds = "".join(f"<td>{_safe_rich(cell)}</td>" for cell in row)
                tbl.append(f"<tr>{tds}</tr>")
            tbl.append("</tbody></table>")
            def_parts.append("\n".join(tbl))
        if blk.note:
            def_parts.append(f'<p style="font-size:14px;color:#4b5563;margin-top:8px">{_safe_rich(blk.note)}</p>')
        if blk.callout:
            def_parts.append(_render_callout(blk.callout))
    define_html = "\n\n".join(def_parts)

    # 3. Metrics section
    m_rows = [
        '<table class="data-table">',
        '<tbody><tr><th style="width:190px">指标</th><th style="width:430px">口径</th><th>备注</th></tr>',
    ]
    for m in doc.metrics:
        m_rows.append(
            f"<tr><td>{_safe_rich(m.name)}</td><td>{_safe_rich(m.definition)}</td><td>{_safe_rich(m.note)}</td></tr>"
        )
    m_rows.append("</tbody></table>")
    metrics_html = "\n".join(m_rows)
    if doc.metrics_callouts:
        metrics_html += "\n\n" + _render_callouts(doc.metrics_callouts)

    # 4. Rules section
    r_rows = [
        '<table class="data-table">',
        '<tbody><tr><th style="width:40px">#</th><th style="width:250px">规则</th><th>说明与依据</th></tr>',
    ]
    for i, rule in enumerate(doc.rules, 1):
        title_html = f"<b>{_safe_rich(rule.title)}</b>" if rule.highlight else _safe_rich(rule.title)
        r_rows.append(f"<tr><td>{i}</td><td>{title_html}</td><td>{_safe_rich(rule.detail)}</td></tr>")
    r_rows.append("</tbody></table>")
    rules_html = "\n".join(r_rows)
    if doc.rules_callouts:
        rules_html += "\n\n" + _render_callouts(doc.rules_callouts)

    # 5. Lineage section
    lin_parts = [_render_lineage_svg(doc.lineage, doc.table_name)]
    if doc.lineage.upstream_table:
        lin_parts.append('<h3 style="font-size:15px;margin:14px 0 6px;color:#1d4ed8">上游清单</h3>')
        ut = [
            '<table class="data-table"><tbody>',
            '<tr><th style="width:340px">表 / 视图</th><th style="width:170px">角色</th><th>内容</th></tr>',
        ]
        for row in doc.lineage.upstream_table:
            ut.append(
                f'<tr><td style="font-family:monospace;font-size:12.5px">{_esc(row.name)}</td>'
                f"<td>{_safe_rich(row.role)}</td><td>{_safe_rich(row.desc)}</td></tr>"
            )
        ut.append("</tbody></table>")
        lin_parts.append("".join(ut))
    if doc.lineage.downstream_table:
        lin_parts.append('<h3 style="font-size:15px;margin:14px 0 6px;color:#1d4ed8">下游消费方</h3>')
        dt = [
            '<table class="data-table"><tbody>',
            '<tr><th style="width:340px">对象</th><th style="width:170px">角色</th><th>用途</th></tr>',
        ]
        for row in doc.lineage.downstream_table:
            dt.append(
                f'<tr><td style="font-family:monospace;font-size:12.5px">{_esc(row.name)}</td>'
                f"<td>{_safe_rich(row.role)}</td><td>{_safe_rich(row.desc)}</td></tr>"
            )
        dt.append("</tbody></table>")
        lin_parts.append("".join(dt))
    lineage_html = "\n".join(lin_parts)

    # 6. Field dictionary section
    total_f, biz_f, part_f = doc.field_counts()
    summary = doc.fields_summary or (
        f"共 {total_f} 列：{biz_f} 个业务字段 + {part_f} 个分区字段。"
        f"按业务语义分 {len(doc.field_groups)} 组，序号与最终 SELECT 的列序一致，便于逐列对照。"
    )
    f_parts = [
        f'<div style="font-size:13.5px;color:#4b5563;margin-bottom:8px">{_safe_rich(summary)}</div>',
        '<table class="data-table"><tbody>',
        '<tr><th style="width:40px">#</th><th style="width:240px">字段名</th><th>说明</th></tr>',
    ]
    seq = 0
    for grp in doc.field_groups:
        f_parts.append(
            f'<tr><td colspan="3" style="background:#eef4ff;font-weight:600;color:#1d4ed8">'
            f"{_safe_rich(grp.title)}</td></tr>"
        )
        for fld in grp.fields:
            seq += 1
            f_parts.append(
                f"<tr><td>{seq}</td>"
                f'<td style="font-family:monospace;font-size:12.5px">{_esc(fld.name)}</td>'
                f"<td>{_safe_rich(fld.desc)}</td></tr>"
            )
    f_parts.append("</tbody></table>")
    fields_html = "\n".join(f_parts)

    # 7. SQL section
    sql_btns: list[str] = []
    sql_panels: list[str] = []
    for idx, tab in enumerate(doc.sql_tabs):
        active_cls = " active" if idx == 0 else ""
        sql_btns.append(f'  <button class="sql-tab{active_cls}" data-tab="{_esc(tab.id)}">{_esc(tab.label)}</button>')
        callout_str = f"\n  {_render_callout(tab.callout)}" if tab.callout else ""
        sql_panels.append(
            f'<div class="sql-content{active_cls}" id="{_esc(tab.id)}">\n'
            f'  <div class="code-block">\n'
            f'    <div class="code-header"><span class="lang">{_esc(tab.lang)}</span>'
            f'<button class="copy-btn">复制</button></div>\n'
            f'    <div class="code-body"><code>{_esc(tab.code)}</code></div>\n'
            f"  </div>{callout_str}\n"
            f"</div>"
        )
    sql_html = (
        '<div class="sql-tabs">\n'
        + "\n".join(sql_btns)
        + "\n</div>\n"
        + "\n".join(sql_panels)
    )

    # 8. Changelog section
    cl_rows = [
        '<table class="data-table">',
        '<tbody><tr><th style="width:70px">版本</th><th style="width:110px">日期</th><th>变更内容</th></tr>',
    ]
    for entry in doc.changelog:
        v_html = f"<b>{_esc(entry.version)}</b>" if entry.version not in ("待定", "规划中") else _esc(entry.version)
        cl_rows.append(
            f"<tr><td>{v_html}</td><td>{_esc(entry.date)}</td><td>{_safe_rich(entry.content)}</td></tr>"
        )
    cl_rows.append("</tbody></table>")
    changelog_html = "\n".join(cl_rows)
    if doc.closing_callout:
        changelog_html += "\n\n" + _render_callout(doc.closing_callout)

    return f"""<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>{_esc(page_title)}</title>
<style>
{BASE_CSS}
</style>
</head>
<body>

<!-- 顶部Header -->
<div class="header">
  <div class="header-inner">
    <h1>
      {ICON_DB_HEADER}
      {_esc(doc.title)}
    </h1>
    <p class="subtitle">{_esc(doc.subtitle)}</p>
  </div>
</div>

<!-- 主体 -->
<div class="main">

  <!-- 侧边栏 -->
  <div class="sidebar">
    <button class="nav-item active" data-target="overview">
      {SECTION_ICONS["overview"]}
      一、表概述
    </button>
    <button class="nav-item" data-target="define">
      {SECTION_ICONS["define"]}
      二、关键业务定义
    </button>
    <button class="nav-item" data-target="metrics">
      {SECTION_ICONS["metrics"]}
      三、关键指标口径
    </button>
    <button class="nav-item" data-target="rules">
      {SECTION_ICONS["rules"]}
      四、业务规则与注意
    </button>
    <button class="nav-item" data-target="lineage">
      {SECTION_ICONS["lineage"]}
      五、上下游依赖
    </button>
    <button class="nav-item" data-target="fields">
      {SECTION_ICONS["fields"]}
      六、字段字典
    </button>
    <button class="nav-item" data-target="sql">
      {SECTION_ICONS["sql"]}
      七、完整 SQL
    </button>
    <button class="nav-item" data-target="changelog">
      {SECTION_ICONS["changelog"]}
      八、版本变更记录
    </button>
  </div>

  <!-- 主内容区 -->
  <div class="content">

    <!-- 一、表概述 -->
    <div class="section active" id="overview">
      <div class="section-title">
        {SECTION_ICONS["overview"]}
        <h2>一、表概述</h2>
      </div>
{overview_html}
    </div>

    <!-- 二、关键业务定义 -->
    <div class="section" id="define">
      <div class="section-title">
        {SECTION_ICONS["define"]}
        <h2>二、关键业务定义</h2>
      </div>
{define_html}
    </div>

    <!-- 三、关键指标口径 -->
    <div class="section" id="metrics">
      <div class="section-title">
        {SECTION_ICONS["metrics"]}
        <h2>三、关键指标口径</h2>
      </div>
{metrics_html}
    </div>

    <!-- 四、业务规则与注意事项 -->
    <div class="section" id="rules">
      <div class="section-title">
        {SECTION_ICONS["rules"]}
        <h2>四、业务规则与注意事项</h2>
      </div>
{rules_html}
    </div>

    <!-- 五、上下游依赖 -->
    <div class="section" id="lineage">
      <div class="section-title">
        {SECTION_ICONS["lineage"]}
        <h2>五、上下游依赖</h2>
      </div>
{lineage_html}
    </div>

    <!-- 六、字段字典 -->
    <div class="section" id="fields">
      <div class="section-title">
        {SECTION_ICONS["fields"]}
        <h2>六、字段字典</h2>
      </div>
{fields_html}
    </div>

    <!-- 七、完整 SQL -->
    <div class="section" id="sql">
      <div class="section-title">
        {SECTION_ICONS["sql"]}
        <h2>七、完整 SQL</h2>
      </div>
{sql_html}
    </div>

    <!-- 八、版本变更记录 -->
    <div class="section" id="changelog">
      <div class="section-title">
        {SECTION_ICONS["changelog"]}
        <h2>八、版本变更记录</h2>
      </div>
{changelog_html}
    </div>

  </div>
</div>

<script>
  // 导航切换
  document.querySelectorAll('.nav-item').forEach(btn => {{
    btn.addEventListener('click', () => {{
      const target = btn.dataset.target;
      document.querySelectorAll('.nav-item').forEach(b => b.classList.remove('active'));
      document.querySelectorAll('.section').forEach(s => s.classList.remove('active'));
      btn.classList.add('active');
      document.getElementById(target).classList.add('active');
    }});
  }});

  // 代码复制（兼容 https 与本地 file:// 场景）
  function copyText(text) {{
    if (navigator.clipboard && window.isSecureContext) {{
      return navigator.clipboard.writeText(text);
    }}
    return new Promise((resolve, reject) => {{
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      try {{
        document.execCommand('copy');
        resolve();
      }} catch (err) {{
        reject(err);
      }} finally {{
        document.body.removeChild(ta);
      }}
    }});
  }}
  document.querySelectorAll('.copy-btn').forEach(btn => {{
    btn.addEventListener('click', () => {{
      const code = btn.closest('.code-block').querySelector('code').textContent;
      copyText(code).then(() => {{
        btn.textContent = '已复制';
        setTimeout(() => {{ btn.textContent = '复制'; }}, 1500);
      }});
    }});
  }});

  // SQL标签页切换
  document.querySelectorAll('.sql-tab').forEach(tab => {{
    tab.addEventListener('click', () => {{
      const target = tab.dataset.tab;
      document.querySelectorAll('.sql-tab').forEach(t => t.classList.remove('active'));
      document.querySelectorAll('.sql-content').forEach(c => c.classList.remove('active'));
      tab.classList.add('active');
      document.getElementById(target).classList.add('active');
    }});
  }});
</script>
</body>
</html>
"""
