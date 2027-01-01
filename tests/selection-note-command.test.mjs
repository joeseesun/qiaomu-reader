import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { parse } from "acorn";
import { createReaderSelectionLifecycle } from "../src/reader-selection.js";
import { highlightBacklink } from "../src/highlight-navigation.js";
import { appendReadingNoteExcerpts } from "../src/reading-note.js";

const source = fs.readFileSync(new URL("../src/main.js", import.meta.url), "utf8");
const helpers = new Set([
  "clearReaderSelection", "bookNoteLinkFor", "resolveBookNote", "normalizeHlText", "splitExportedHighlights",
  "collectHighlightGroups", "backlinkLabel", "flattenSelectionText", "hlMark", "writeNoteText", "exportHighlightsToBookNote",
]);
const code = parse(source, { ecmaVersion: "latest", sourceType: "module" }).body
  .filter(node => node.type === "FunctionDeclaration" && helpers.has(node.id.name))
  .map(node => source.slice(node.start, node.end)).join("\n");
const registration = source.slice(source.indexOf("  _registerCommandsAndSettings()"), source.indexOf("  _registerPdfFileMenu()"));
const settle = () => new Promise(resolve => setImmediate(resolve));

function setup() {
  const commands = [], notices = [];
  const book = { path: "Books/夜航 (1).epub" };
  const selection = { text: "星光落在\n小船上。", cfi: "epubcfi(/6/2!/4/2,/1:0,/1:8)" };
  const view = {
    file: book, bookHtml: "loaded", _pendingSel: selection,
    _currentHl() { return this._pendingSel; },
    _hideHlPopup() { this._pendingSel = null; },
  };
  class TFile {}
  const note = Object.assign(new TFile(), { path: "Notes/夜航.md", basename: "夜航", extension: "md" });
  const state = { text: "# 笔记\n\n## Excerpts\n\n> 旧摘录\n\n## My notes\n\n手写内容\n", writes: 0 };
  const app = {
    workspace: { getActiveViewOfType: () => view },
    vault: {
      getName: () => "Test vault",
      getAbstractFileByPath: path => path === note.path ? note : null,
      read: async () => state.text,
      async process(file, edit) { assert.equal(file, note); state.text = edit(state.text); state.writes++; },
    },
  };
  const plugin = {
    app, settings: { bookNoteLinks: { [book.path]: note.path }, bookNoteAppendPromptSeen: false },
    addCommand: command => commands.push(command), addSettingTab() {},
  };
  const register = vm.runInNewContext(code + "\n({" + registration + "})._registerCommandsAndSettings", {
    TFile, SettingsTab: class {}, ReaderView: class {}, appendReadingNoteExcerpts, highlightBacklink,
    qiaomuReaderTranslate: key => key === "excerpts" ? "## Excerpts" : key, qiaomuReaderPath: path => path,
    Notice: class { constructor(message) { notices.push(message); } }, selOf: () => null,
    bookNoteFromFrontmatter: () => "", HL_COLORS: [],
  });
  register.call(plugin);
  const command = commands.find(c => c.id === "send-selection-to-book-note");
  assert.ok(command);
  return { command, app, plugin, selection, view, state, notices };
}

test("the selection command appends once with an EPUB backlink and leaves the reader open", async () => {
  const { command, app, plugin, selection, view, state, notices } = setup();
  assert.equal(command.hotkeys, undefined);
  assert.equal(command.checkCallback(true), true);
  assert.equal(state.writes, 0);
  assert.equal(view._pendingSel, selection);
  assert.equal(command.checkCallback(false), true);
  assert.equal(command.checkCallback(false), false);
  await settle();
  const uri = highlightBacklink(app.vault.getName(), view.file.path, selection);
  assert.equal(state.text, "# 笔记\n\n## Excerpts\n\n> 旧摘录\n\n> 星光落在 小船上。 [↩](" + uri + ")\n\n## My notes\n\n手写内容\n");
  assert.equal(plugin.settings.bookNoteAppendPromptSeen, false);
  assert.deepEqual(notices, ["quotes-added-to-0-1"]);
  view._pendingSel = selection;
  command.checkCallback(false);
  await settle();
  assert.equal(state.writes, 1);
  assert.equal(notices.at(-1), "that-quote-is-already-in-0");
});

test("inactive selections cannot be sent and a missing book note gets a notice", async () => {
  for (const state of [{ _closed: true }, { _openingBook: {} }, { _commentEditing: true }, { _selectionDragging: true }, { _pendingSel: null }, { _pendingSel: { text: " " } }]) {
    const x = setup();
    Object.assign(x.view, state);
    assert.equal(x.command.checkCallback(true), false);
    assert.equal(x.command.checkCallback(false), false);
    assert.equal(x.state.writes, 0);
    assert.deepEqual(x.notices, []);
  }
  for (const path of ["", "Notes/Missing.md"]) {
    const x = setup();
    x.plugin.settings.bookNoteLinks[x.view.file.path] = path;
    x.command.checkCallback(false);
    await settle();
    assert.equal(x.state.writes, 0);
    assert.deepEqual(x.notices, [path ? "book-note-not-found-0" : "no-note-is-linked-to-this-book-set-it-in-settings"]);
  }
});

test("a trusted chapter shortcut reaches the host keymap only for the selected frame", () => {
  function document() {
    const listeners = new Map();
    return {
      listeners,
      addEventListener: (name, fn) => listeners.set(name, fn),
      removeEventListener: name => listeners.delete(name),
      defaultView: { frameElement: { isConnected: true }, clearTimeout() {},
        KeyboardEvent: class { constructor(type, { key, ctrlKey }) { Object.assign(this, { type, key, ctrlKey }); } } },
    };
  }
  const host = document(), chapter = document(), other = document(), forwarded = [];
  const view = { _selectionDoc: chapter, _pendingSel: { text: "Harbour" },
    areaEl: { ownerDocument: host, dispatchEvent(event) { forwarded.push(event); return event.key !== "E"; } } };
  const lifecycle = createReaderSelectionLifecycle(view);
  lifecycle.bind(chapter, 0);
  lifecycle.bind(other, 1);
  let prevented = 0;
  const press = (doc, options = {}) => doc.listeners.get("keydown")({
    isTrusted: true, ctrlKey: true, key: "E", getModifierState: key => key === "Control",
    preventDefault() { prevented++; }, ...options,
  });
  press(host);
  press(other);
  for (const options of [{ isTrusted: false }, { isComposing: true }, { defaultPrevented: true },
    { repeat: true }, { key: "Control" }, { ctrlKey: false, key: "e" }, { ctrlKey: false, key: "ArrowRight" }]) {
    press(chapter, options);
  }
  assert.equal(forwarded.length, 0);
  press(chapter, { key: "c" });
  assert.equal(prevented, 0);
  press(chapter);
  assert.equal(prevented, 1);
  press(chapter, { ctrlKey: false, key: "F8" });
  view._pendingSel = null;
  press(chapter);
  assert.deepEqual(forwarded.map(e => [e.type, e.key, e.ctrlKey]), [
    ["keydown", "c", true], ["keydown", "E", true], ["keydown", "F8", false],
  ]);
  lifecycle.dispose();
  assert.equal(chapter.listeners.has("keydown"), false);
});
