import MarkdownIt from "markdown-it";
import { el } from "./dom.js";

const markdown = new MarkdownIt({ html: false, breaks: true });
// Reports can contain user-controlled Markdown. Display image captions without fetching external media.
markdown.renderer.rules.image = (tokens, index) => markdown.utils.escapeHtml(tokens[index]?.content ?? "");
markdown.renderer.rules.link_open = (tokens, index, options, _env, renderer) => {
  const token = tokens[index]!;
  const href = token.attrGet("href") ?? "";
  if (href.startsWith("https://") || href.startsWith("http://")) {
    token.attrSet("target", "_blank");
    token.attrSet("rel", "noopener noreferrer");
  } else {
    token.attrs = null;
  }
  return renderer.renderToken(tokens, index, options);
};

export function renderReportMarkdown(source: string): string {
  return markdown.render(source);
}

export function reportText(source: string, collapsible = false): HTMLElement {
  const article = el("div", "report-prose");
  article.innerHTML = renderReportMarkdown(source);
  for (const table of article.querySelectorAll("table")) {
    const scroll = el("div", "report-table");
    scroll.tabIndex = 0;
    scroll.setAttribute("role", "region");
    scroll.setAttribute("aria-label", "报告表格");
    table.replaceWith(scroll);
    scroll.append(table);
  }
  if (!collapsible || (source.length <= 320 && article.children.length <= 5 && !article.querySelector("pre, table"))) {
    return article;
  }

  const root = el("div", "report-excerpt");
  const lead = article.querySelector("p, li")?.textContent || article.textContent || source;
  const chars = Array.from(lead.trim());
  root.append(el("p", "report-preview", chars.length > 180 ? chars.slice(0, 180).join("") + "…" : lead));
  const details = el("details");
  const summary = el("summary");
  summary.append(el("span", "when-closed", "展开全文"), el("span", "when-open", "收起全文"));
  details.append(summary, article);
  root.append(details);
  return root;
}
