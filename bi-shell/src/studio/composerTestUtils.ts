import { act, fireEvent, screen } from '@testing-library/react';
import { EditorView } from '@codemirror/view';

export function installCodeMirrorPolyfills() {
  if (typeof Range !== 'undefined') {
    Range.prototype.getClientRects ??= () => document.body.getClientRects();
    Range.prototype.getBoundingClientRect ??= () => document.body.getBoundingClientRect();
  }
}

export function getComposerContent(): HTMLElement {
  return screen.getByRole('textbox', { name: '和BI Harness一起工作' });
}

export function queryComposerContent(): HTMLElement | null {
  return screen.queryByRole('textbox', { name: '和BI Harness一起工作' });
}

export async function findComposerContent(): Promise<HTMLElement> {
  return screen.findByRole('textbox', { name: '和BI Harness一起工作' });
}

export function getComposerView(): EditorView {
  const el = getComposerContent();
  const view = EditorView.findFromDOM(el);
  if (!view) throw new Error('CodeMirror EditorView not found on composer');
  return view;
}

export function getComposerText(): string {
  return getComposerView().state.doc.toString();
}

export function setComposerText(text: string, caret = text.length) {
  const view = getComposerView();
  act(() => {
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: text },
      selection: { anchor: Math.max(0, Math.min(caret, text.length)) },
    });
  });
}

export function setComposerSelection(start: number, end = start) {
  const view = getComposerView();
  act(() => {
    view.dispatch({
      selection: { anchor: start, head: end },
    });
  });
}

export function pressComposerKey(key: string, init: KeyboardEventInit = {}) {
  const el = getComposerContent();
  fireEvent.keyDown(el, { key, ...init });
}
