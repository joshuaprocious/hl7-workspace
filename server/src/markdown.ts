import TurndownService from "turndown";
import { gfm } from "turndown-plugin-gfm";
import MarkdownIt from "markdown-it";

const turndown = new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced" });
turndown.use(gfm);
turndown.addRule("strikethrough", {
  filter: ["del", "s", "strike"],
  replacement: text => "~~" + text + "~~",
});
turndown.remove(["script", "style", "iframe", "object", "embed", "template", "noscript"]);

turndown.addRule("confluence-code", {
  filter(node) { return node.nodeName === "AC:PLAIN-TEXT-BODY"; },
  replacement(text) {
    const body = text.replace(/^<!\[CDATA\[/, "").replace(/\]\]>$/, "");
    const longest = Math.max(2, ...Array.from(body.matchAll(/`+/g), match => match[0].length));
    const fence = "`".repeat(longest + 1);
    return "\n\n" + fence + "\n" + body + "\n" + fence + "\n\n";
  },
});
turndown.addRule("confluence-reference", {
  filter(node) { return ["RI:PAGE", "RI:ATTACHMENT", "RI:USER"].includes(node.nodeName); },
  replacement(_text, node) {
    const label = node.getAttribute("ri:content-title") ?? node.getAttribute("ri:filename") ?? node.getAttribute("ri:username") ?? "Confluence reference";
    return turndown.escape(label);
  },
});
const renderer = new MarkdownIt({ html: false }).disable("image");

export function normalizeHtml(html: string) {
  const tablesWithHeaders = html.replace(/<table\b[^>]*>[\s\S]*?<\/table>/gi, table =>
    table.replace(/<tr\b[^>]*>[\s\S]*?<\/tr>/i, firstRow =>
      /<th\b/i.test(firstRow) ? firstRow : firstRow.replace(/<(\/?)(td)(?=[\s>])/gi, "<$1th"),
    ),
  );
  return turndown.turndown(tablesWithHeaders.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, (_match, text: string) =>
    text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"),
  ));
}

export function renderMarkdown(markdown: string) {
  return renderer.render(markdown);
}
