"""Fail-closed dependency analysis for packaging already materialized SQL results.

This is intentionally separate from the portable model's legacy dependency list:
opening v2 must still validate its original lineage, whereas sharing cannot trust
that list to cover scoped CTEs, table functions or SQL hidden inside macros.
"""

from __future__ import annotations

import re
from functools import lru_cache

import sqlglot
from sqlglot import exp
from sqlglot.optimizer.scope import traverse_scope

from bi_harness.core.macros import expand_date_macros


def _parse(sql):
    statements = [stmt for stmt in sqlglot.parse(sql, read="duckdb") if stmt is not None]
    return statements[0] if len(statements) == 1 else None


def _words(sql):
    return set(re.findall(r"[A-Za-z_]\w*", sql.lower()))


def _unknown_function(tree, macros):
    # An unrecognised function can be a dynamically loaded function or a macro.
    return any(fn.name.lower() not in macros for fn in tree.find_all(exp.Anonymous))


@lru_cache(maxsize=128)
def _unsafe_macros(macro_items):
    macros = dict(macro_items)
    unsafe = set()
    calls = {}
    for name, sql in macros.items():
        try:
            node = _parse(sql)
            body = node.args.get("expression") if isinstance(node, exp.Create) else None
            if body is None:
                unsafe.add(name)
                continue
            # SQLGlot represents the identifier in `CREATE MACRO name(...)`
            # as a Table node. Exclude that identifier, not parameter defaults.
            signature = node.this.this if isinstance(node.this, exp.UserDefinedFunction) else None
            if (
                any(table is not signature for table in node.find_all(exp.Table))
                or node.find(exp.Query, exp.Command) is not None
                or _unknown_function(node, macros)
            ):
                unsafe.add(name)
            calls[name] = (_words(body.sql(dialect="duckdb")) | _words(sql)) & (set(macros) - {name})
        except Exception:
            unsafe.add(name)
    # A pure-looking helper invoking an opaque macro is also opaque.
    while True:
        extra = {name for name, refs in calls.items() if refs & unsafe} - unsafe
        if not extra:
            return unsafe
        unsafe.update(extra)


@lru_cache(maxsize=1024)
def _inspect(sql, macro_items):
    macros = dict(macro_items)
    try:
        tree = _parse(sql)
        if not isinstance(tree, (exp.Select, exp.Union, exp.Subquery)):
            return frozenset(), True
        # Recursive CTEs can bind both a physical table and the virtual relation to
        # the same identifier in different branches of the recursive expression.
        opaque = (
            _unknown_function(tree, macros)
            or bool(_unsafe_macros(macro_items) & _words(sql))
            or any(node.args.get("recursive") for node in tree.find_all(exp.With))
        )
        direct, recognized = set(), set()
        for scope in traverse_scope(tree):
            for _, (node, source) in scope.selected_sources.items():
                if isinstance(node, exp.Table):
                    recognized.add(id(node))
                if isinstance(source, exp.Table):
                    recognized.add(id(source))
                    # query(), query_table(), table macros and catalogue introspection
                    # cannot be proven independent from a restricted relation here.
                    if not isinstance(source.this, exp.Identifier):
                        opaque = True
                    else:
                        direct.add(source.name.lower())
        if any(id(table) not in recognized for table in tree.find_all(exp.Table)):
            opaque = True
        return frozenset(direct), opaque
    except Exception:
        return frozenset(), True


def footprints(meta, data_date=None):
    """Return (actual static inputs, opaque) per view without modifying persisted models."""
    views = meta.get("views", {})
    folded = {n.lower(): n for n in meta["datasets"]}
    macros = tuple(sorted(meta.get("macros", {}).items()))
    result = {}
    for name, view in views.items():
        sql = expand_date_macros(view["sql_text"], data_date)
        direct, opaque = _inspect(sql, macros)
        # Keep contract dependencies as well. Any unknown scan may read board metadata.
        deps = set(view.get("dependencies", [])) | {folded[n] for n in direct if n in folded}
        result[name] = (deps, opaque or not direct <= folded.keys())
    return result


def dependencies(meta, data_date=None):
    names = set(meta["datasets"])
    return {
        name: (names - {name}) | deps if opaque else deps
        for name, (deps, opaque) in footprints(meta, data_date).items()
    }
