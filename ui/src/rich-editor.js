import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { TableKit } from "@tiptap/extension-table";

import Collaboration from "@tiptap/extension-collaboration";
import * as Y from "yjs";
import { IndexeddbPersistence } from "y-indexeddb";

function extensions(document) {
  return [
    StarterKit.configure({ link: { openOnClick: false }, underline: false, undoRedo: document ? false : undefined }),
    TableKit.configure({ table: { resizable: false } }),
    ...(document ? [Collaboration.configure({ document })] : []),
  ];
}

export function mountEditor(host, toolbar, html, onUpdate, documentState) {
  const actions = [];
  function updateToolbar(editor) {
    for (const { button, available, active } of actions) {
      button.disabled = available ? !available(editor) : false;
      if (active) button.setAttribute("aria-pressed", String(active(editor)));
    }
  }
  const editor = new Editor({
    element: host,
    extensions: extensions(documentState),
    injectCSS: false,
    content: documentState ? "" : html,
    editorProps: { attributes: { role: "textbox", "aria-label": "Page body", "aria-multiline": "true" } },
    onUpdate,
    onTransaction: ({ editor }) => updateToolbar(editor),
  });
  function button(label, command, active, available) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "quiet-button";
    button.textContent = label;
    button.addEventListener("pointerdown", event => event.preventDefault());
    button.addEventListener("click", command);
    actions.push({ button, available, active });
    toolbar.append(button);
  }

  const block = document.createElement("select");
  block.setAttribute("aria-label", "Text style");
  for (const [value, label] of [["p", "Paragraph"], ["1", "Heading 1"], ["2", "Heading 2"], ["3", "Heading 3"]]) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = label;
    block.append(option);
  }
  block.addEventListener("change", () => {
    const chain = editor.chain().focus();
    if (block.value === "p") chain.setParagraph().run();
    else chain.setHeading({ level: Number(block.value) }).run();
  });
  editor.on("transaction", () => {
    const level = editor.getAttributes("heading").level;
    block.value = editor.isActive("heading") && level <= 3 ? String(level) : "p";
  });
  toolbar.append(block);

  for (const [label, command, mark] of [
    ["Bold", "toggleBold", "bold"], ["Italic", "toggleItalic", "italic"],
    ["Strike", "toggleStrike", "strike"], ["Inline code", "toggleCode", "code"],
    ["Bullets", "toggleBulletList", "bulletList"], ["Numbered list", "toggleOrderedList", "orderedList"],
    ["Quote", "toggleBlockquote", "blockquote"], ["Code block", "toggleCodeBlock", "codeBlock"],
  ]) {
    button(label, () => editor.chain().focus()[command]().run(), instance => instance.isActive(mark),
      instance => instance.can()[command]());
  }
  button("Link", () => {
    const destination = window.prompt("Link URL. Leave it blank to remove the link.", editor.getAttributes("link").href ?? "");
    if (destination === null) return;
    const chain = editor.chain().focus().extendMarkRange("link");
    if (destination.trim()) chain.setLink({ href: destination.trim() }).run();
    else chain.unsetLink().run();
  }, instance => instance.isActive("link"), instance => !instance.state.selection.empty || instance.isActive("link"));
  button("Divider", () => editor.chain().focus().setHorizontalRule().run());
  button("Table", () => editor.chain().focus().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run());
  for (const [label, command] of [["Add row", "addRowAfter"], ["Add column", "addColumnAfter"], ["Delete row", "deleteRow"], ["Delete column", "deleteColumn"], ["Delete table", "deleteTable"]]) {
    button(label, () => editor.chain().focus()[command]().run(), undefined, instance => instance.can()[command]());
  }
  button("Undo", () => editor.chain().focus().undo().run(), undefined, instance => instance.can().undo());
  button("Redo", () => editor.chain().focus().redo().run(), undefined, instance => instance.can().redo());
  updateToolbar(editor);
  return editor;
}

const remoteOrigin = Symbol("server update");

function encode(bytes) {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  }
  return btoa(binary);
}

function decode(value) {
  return Uint8Array.from(atob(value), character => character.charCodeAt(0));
}

export async function openDraft(page, request, onStatus) {
  let remote = await request();
  if (!remote) {
    const seed = new Y.Doc();
    const editor = new Editor({ element: document.createElement("div"), extensions: extensions(seed), content: "" });
    try {
      editor.commands.setContent(page.html);
      seed.getText("title").insert(0, page.title);
      remote = await request({ update: encode(Y.encodeStateAsUpdate(seed)), version: page.version });
    } finally {
      editor.destroy();
      seed.destroy();
    }
  }
  const doc = new Y.Doc();
  let revision = remote.revision;
  Y.applyUpdate(doc, decode(remote.state), remoteOrigin);
  const persistence = new IndexeddbPersistence("hl7-draft:" + remote.epoch, doc);
  const recovered = await Promise.race([
    persistence.whenSynced.then(() => true).catch(() => false),
    new Promise(resolve => setTimeout(() => resolve(false), 2000)),
  ]);
  let pending = recovered ? [Y.encodeStateAsUpdate(doc)] : [];
  let disposed = false;
  let timer;
  let inflight;
  function changed(update, origin) {
    if (origin === remoteOrigin) return;
    pending.push(update);
    onStatus("Saving shared draft…");
    schedule(300);
  }
  function schedule(delay) {
    clearTimeout(timer);
    if (!disposed) timer = setTimeout(() => { void sync().catch(() => {}); }, delay);
  }
  doc.on("update", changed);
  function sync() {
    if (inflight) return inflight;
    const outgoing = pending;
    pending = [];
    inflight = (async () => {
      try {
        const response = await request(outgoing.length
          ? { epoch: remote.epoch, update: encode(Y.mergeUpdates(outgoing)) }
          : undefined, revision);
        if (!response || response.epoch !== remote.epoch) throw new Error("The draft identity changed. Reopen the page.");
        revision = response.revision;
        if (response.state) Y.applyUpdate(doc, decode(response.state), remoteOrigin);
        if (!pending.length) onStatus(recovered ? "Shared draft saved" : "Shared draft saved to server");
      } catch (error) {
        pending = outgoing.concat(pending);
        onStatus("Draft sync paused. " + error.message);
        throw error;
      } finally {
        inflight = null;
        schedule(pending.length ? 700 : 1800);
      }
    })();
    return inflight;
  }
  schedule(0);
  return {
    doc,
    epoch: remote.epoch,
    async flush() {
      do { await sync(); } while (pending.length);
      return revision;
    },
    async close() {
      disposed = true;
      clearTimeout(timer);
      doc.off("update", changed);
      try {
        if (inflight) await inflight;
        if (pending.length) await sync();
      } catch {
        // Browser persistence keeps unacknowledged edits for the next open.
      } finally {
        await persistence.destroy();
        doc.destroy();
      }
    },
  };
}

export function updateDraftTitle(text, value) {
  const previous = text.toString();
  let start = 0;
  while (start < previous.length && start < value.length && previous[start] === value[start]) start += 1;
  let suffix = 0;
  while (suffix < previous.length - start && suffix < value.length - start &&
    previous[previous.length - suffix - 1] === value[value.length - suffix - 1]) suffix += 1;
  text.doc.transact(() => {
    const removed = previous.length - start - suffix;
    if (removed) text.delete(start, removed);
    const inserted = value.slice(start, value.length - suffix);
    if (inserted) text.insert(start, inserted);
  });
}
