/** 控制台 UI 的轻量 DOM 构建工具，统一层级类名，避免各组件手写重复结构。 */

export type Tone = "info" | "ok" | "warn" | "danger";

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function button(label: string, className = "btn"): HTMLButtonElement {
  const btn = el("button", className, label);
  btn.type = "button";
  return btn;
}

/** 用 <label> 包裹控件，使标签与控件自动关联。 */
export function field(labelText: string, control: HTMLElement): HTMLLabelElement {
  const wrap = el("label", "field");
  wrap.append(el("span", "field-label", labelText), control);
  return wrap;
}

export function checkbox(
  labelText: string,
  checked: boolean,
  onChange: (checked: boolean) => void
): HTMLLabelElement {
  const label = el("label", "checkbox-row");
  const input = el("input");
  input.type = "checkbox";
  input.checked = checked;
  input.addEventListener("change", () => onChange(input.checked));
  label.append(input, el("span", undefined, labelText));
  return label;
}

/** L2 语义提示块：纯底色区分语气，不加边框。 */
export function callout(tone: Tone, label: string, body: string | Node): HTMLElement {
  const box = el("div", `callout tone-${tone}`);
  const content = el("div");
  if (typeof body === "string") {
    content.textContent = body;
  } else {
    content.append(body);
  }
  box.append(el("strong", "callout-label", label), content);
  return box;
}

export function panelTitle(title: string, count?: number): HTMLHeadingElement {
  const h = el("h2", "panel-title", title);
  if (count !== undefined) h.append(el("span", "count", String(count)));
  return h;
}

export function sectionHead(title: string, count?: number, aside?: string): HTMLElement {
  const head = el("div", "section-head");
  const h = el("h3", "section-title", title);
  if (count !== undefined) h.append(el("span", "count", String(count)));
  head.append(h);
  if (aside) head.append(el("span", "muted mono", aside));
  return head;
}

/** 检查挂载点内是否正在操作表单控件，避免后台轮询打断输入与下拉选择。 */
export function containsActiveControl(root: HTMLElement): boolean {
  const active = document.activeElement;
  if (!active || !root.contains(active)) return false;
  return active.matches("input, textarea, select, button, summary");
}
