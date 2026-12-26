// Selected UI modules in a browser window share one language. There is no
// React, DOM, storage or network dependency in the headless contracts entry.
type Catalog = typeof import('./zh-CN.js').zhCN;
let active: Catalog | undefined;

export function setPluginMessages(messages?: Catalog) {
  active = messages;
}

// Only pass product-authored labels here. Never pass document or cell contents,
// user names, Agent replies, operation IDs, command strings or protocol data.
export function presentationText(source: string): string {
  return active && Object.hasOwn(active, source) ? active[source as keyof Catalog] : source;
}

export function uiLocale() {
  return active ? 'zh-CN' : 'en-US';
}

export function formatLabel(template: string, values: readonly unknown[]) {
  return values.length ? template.replace(/\{(\d+)\}/g, (_, index) => String(values[Number(index)])) : template;
}

export function uiText(source: keyof Catalog, ...values: unknown[]): string {
  return formatLabel(presentationText(source), values);
}
