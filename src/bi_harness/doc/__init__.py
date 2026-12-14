"""Structured Dataset Documentation (`data-doc`) schema, manager, and single-file HTML renderer."""

from bi_harness.doc.manager import DataDocManager
from bi_harness.doc.renderer import render_data_doc_html
from bi_harness.doc.schemas import DataDocSpec

__all__ = ["DataDocManager", "DataDocSpec", "render_data_doc_html"]
