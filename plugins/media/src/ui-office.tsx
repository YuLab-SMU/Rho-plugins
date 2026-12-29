import { useMemo, useState, type CSSProperties, type ReactNode } from 'react';
import { Unzip, UnzipInflate } from 'fflate';
import { uiText } from '@rho-workspace/plugin-contracts/ui-language';

// Read only text-bearing OOXML parts. No HTML, embedded objects, formula
// execution, external relationships or files extracted onto disk.
const selected = /^(word\/document\.xml|xl\/(workbook\.xml|_rels\/workbook\.xml\.rels|sharedStrings\.xml|worksheets\/sheet\d+\.xml)|ppt\/(presentation\.xml|_rels\/presentation\.xml\.rels|slides\/slide\d+\.xml))$/;
const xmlBudget = 12 * 1024 * 1024;
class PreviewLimit extends Error {
  constructor() { super(uiText("Preview limit reached. Office files can contain up to 2,000 entries and 12 MiB of preview XML.")); }
}
const unreadable = () => new Error(uiText("Cannot read this Office file. Check the format or open the original in an Office application."));

function parts(bytes: Uint8Array) {
  const result = new Map<string, string>();
  let remaining = xmlBudget, count = 0, pending = 0;
  const zip = new Unzip(file => {
    if (++count > 2000) throw new PreviewLimit();
    if (!selected.test(file.name)) return;
    if (result.has(file.name)) throw unreadable();
    if ((file.originalSize ?? 0) > remaining) throw new PreviewLimit();
    result.set(file.name, '');
    pending++;
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let content = '';
    file.ondata = (error, chunk, final) => {
      if (error) throw error;
      remaining -= chunk.length;
      if (remaining < 0) throw new PreviewLimit();
      content += decoder.decode(chunk, { stream: !final });
      if (final) { result.set(file.name, content); pending--; }
    };
    file.start();
  });
  zip.register(UnzipInflate);
  // Bound individual inflation steps even when a ZIP omits expanded sizes.
  for (let i = 0; i < bytes.length; i += 4096) zip.push(bytes.subarray(i, i + 4096), i + 4096 >= bytes.length);
  if (pending || !result.size) throw unreadable();
  return result;
}

function parse(text?: string) {
  if (!text || /<!DOCTYPE|<!ENTITY/i.test(text)) throw unreadable();
  const xml = new DOMParser().parseFromString(text, 'application/xml');
  if (xml.getElementsByTagNameNS('*', 'parsererror').length) throw unreadable();
  return xml.documentElement;
}

const elements = (root: Element, name: string) => root.getElementsByTagNameNS('*', name);
const child = (root: Element, name: string) => elements(root, name).item(0);
const runs = (el: Element) => Array.from(elements(el, 't'), t => t.textContent).join('');
const cellStyle: CSSProperties = {
  border: '1px solid var(--color-hairline)', padding: '6px 12px', textAlign: 'left',
  whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', minWidth: 72, maxWidth: 440, verticalAlign: 'top',
};
const headingStyle: CSSProperties = { ...cellStyle, background: 'var(--color-well)', fontWeight: 500, minWidth: 30 };
const tableStyle: CSSProperties = { borderCollapse: 'collapse', fontSize: 13, lineHeight: 1.5, marginBottom: 18 };
const empty = () => <p>{uiText("No readable text or cells on this page. Open the original to view graphics and layout.")}</p>;

function word(root: Element) {
  const body = child(root, 'body');
  if (!body) throw unreadable();
  const blocks: ReactNode[] = [];
  let count = 0;
  for (const el of body.children) {
    if (count >= 4000) break;
    if (el.localName === 'tbl') {
      const rows: ReactNode[] = [];
      for (const row of elements(el, 'tr')) {
        const cells: ReactNode[] = [];
        for (const cell of elements(row, 'tc')) {
          if (count >= 4000) break;
          cells.push(<td key={count++} style={cellStyle}>{Array.from(elements(cell, 'p'), runs).join('\n')}</td>);
        }
        rows.push(<tr key={rows.length}>{cells}</tr>);
        if (count >= 4000) break;
      }
      blocks.push(<table style={tableStyle} key={blocks.length}><tbody>{rows}</tbody></table>);
    } else if (el.localName === 'p') {
      const text = Array.from(elements(el, '*'), item => {
        if (item.localName === 't') return item.textContent;
        if (item.localName === 'tab') return '\t';
        if (item.localName === 'br' || item.localName === 'cr') return '\n';
        return '';
      }).join('');
      if (!text.trim()) continue;
      const style = child(el, 'pStyle')?.getAttribute('w:val') ?? '';
      blocks.push(/^(title|heading1)$/i.test(style) ? <h2 key={blocks.length}>{text}</h2>
        : /^heading/i.test(style) ? <h3 key={blocks.length}>{text}</h3> : <p key={blocks.length} style={{ margin: '8px 0 14px' }}>{text}</p>);
      count++;
    }
  }
  return <article style={{ maxWidth: '72ch', margin: '0 auto', fontSize: 15, lineHeight: 1.7, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
    {blocks.length ? blocks : empty()}
    {count >= 4000 && <p role="status">{uiText("Preview limited to 4,000 paragraphs and table cells.")}</p>}
  </article>;
}

function columnName(index: number): string {
  return (index >= 26 ? columnName(Math.floor(index / 26) - 1) : '') + String.fromCharCode(65 + index % 26);
}

function worksheet(root: Element, shared: string[]) {
  const source = elements(root, 'row');
  const rows: { number: string; cells: string[] }[] = [];
  let width = 0, limited = source.length > 200;
  for (const row of source) {
    if (rows.length >= 200) break;
    const cells: string[] = [];
    for (const c of elements(row, 'c')) {
      const col = /^([A-Z]+)\d+$/.exec(c.getAttribute('r') ?? '')?.[1];
      const index = col ? Array.from(col).reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1 : cells.length;
      if (index >= 40) { limited = true; continue; }
      const type = c.getAttribute('t'), value = child(c, 'v')?.textContent, formula = child(c, 'f')?.textContent;
      let text = value ?? (formula ? '=' + formula : '');
      if (type === 'inlineStr') text = runs(c);
      else if (type === 's' && value) text = shared[Number(value)] ?? '';
      else if (type === 'b' && value) text = value === '1' ? 'TRUE' : 'FALSE';
      if (text.length > 2000) { limited = true; text = text.slice(0, 2000) + '…'; }
      cells[index] = text;
    }
    width = Math.max(width, cells.length);
    rows.push({ number: row.getAttribute('r') ?? String(rows.length + 1), cells });
  }
  const cols = Array.from({ length: width }, (_, i) => i);
  return <>
    {limited && <p role="status">{uiText("Showing up to 200 rows, 40 columns and 2,000 characters per cell.")}</p>}
    {width === 0 ? empty() : <table style={{ ...tableStyle, fontVariantNumeric: 'tabular-nums' }}>
      <thead style={{ position: 'sticky', top: 0 }}><tr><th style={headingStyle} />{cols.map(i => <th style={headingStyle} key={i}>{columnName(i)}</th>)}</tr></thead>
      <tbody>{rows.map(({ number, cells }, i) => <tr key={i}><th scope="row" style={headingStyle}>{number}</th>
        {cols.map(j => <td style={cellStyle} key={j}>{cells[j]}</td>)}</tr>)}</tbody>
    </table>}
  </>;
}

function slide(root: Element) {
  const paragraphs = elements(root, 'p');
  const lines = Array.from(paragraphs).slice(0, 1000).map(runs).filter(text => text.trim());
  return <article style={{ maxWidth: '64ch', margin: '0 auto', fontSize: 17, lineHeight: 1.6, overflowWrap: 'anywhere' }}>
    {lines.length ? lines.map((line, i) => i === 0 ? <h2 key={i}>{line}</h2> : <p key={i} style={{ margin: '10px 0' }}>{line}</p>) : empty()}
    {paragraphs.length > 1000 && <p role="status">{uiText("Showing the first 1,000 paragraphs on this slide.")}</p>}
  </article>;
}

type Page = { label: string; render: () => ReactNode };

function pages(files: Map<string, string>, mime: string): Page[] {
  if (mime.endsWith('wordprocessingml.document')) {
    const root = parse(files.get('word/document.xml'));
    return [{ label: 'DOCX', render: () => word(root) }];
  }
  const sheet = mime.endsWith('spreadsheetml.sheet');
  const dir = sheet ? 'xl/' : 'ppt/', base = sheet ? 'workbook.xml' : 'presentation.xml';
  const index = parse(files.get(dir + base));
  const relations = parse(files.get(dir + '_rels/' + base + '.rels'));
  const paths = new Map<string, string>();
  for (const rel of elements(relations, 'Relationship')) {
    const id = rel.getAttribute('Id'), target = rel.getAttribute('Target');
    if (!id || !target || rel.getAttribute('TargetMode') === 'External') continue;
    const key = target.startsWith('/') ? target.slice(1) : dir + target;
    if ((sheet ? /^xl\/worksheets\/sheet\d+\.xml$/ : /^ppt\/slides\/slide\d+\.xml$/).test(key)) paths.set(id, key);
  }
  const strings = sheet && files.get('xl/sharedStrings.xml');
  const shared = strings ? Array.from(elements(parse(strings), 'si'), runs) : [];
  const result: Page[] = [];
  for (const item of elements(index, sheet ? 'sheet' : 'sldId')) {
    const id = Array.from(item.attributes).find(a => a.localName === 'id' && a.namespaceURI)?.value;
    const path = id && paths.get(id);
    const label = sheet ? item.getAttribute('name') ?? String(result.length + 1) : uiText("Slide {0}", result.length + 1);
    result.push({ label, render: () => {
      const root = parse(path ? files.get(path) : undefined);
      return sheet ? worksheet(root, shared) : slide(root);
    } });
    if (result.length > 2000) throw new PreviewLimit();
  }
  if (!result.length) throw unreadable();
  return result;
}

function OfficePreview({ pages, label }: { pages: Page[]; label: string }) {
  const [index, setIndex] = useState(0);
  const content = useMemo(() => {
    try { return pages[index]!.render(); }
    catch { return <p role="status" data-rho-view-state="error">{unreadable().message}</p>; }
  }, [pages, index]);
  return <section className="rho-office" data-rho-view-state="ready" style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0, minWidth: 0, flex: 1 }}>
    <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8, padding: '7px 14px', borderBottom: '1px solid var(--color-hairline)', fontSize: 12, color: 'var(--color-muted)' }}>
      {pages.length > 1 && <>
        <button disabled={!index} aria-label={uiText("Previous page")} onClick={() => setIndex(index - 1)}>‹</button>
        <select style={{ maxWidth: '45%' }} aria-label={uiText("Sheet or slide")} value={index} onChange={e => setIndex(Number(e.target.value))}>
          {pages.map((page, i) => <option value={i} key={i}>{page.label}</option>)}
        </select>
        <button disabled={index === pages.length - 1} aria-label={uiText("Next page")} onClick={() => setIndex(index + 1)}>›</button>
        <span>{index + 1} / {pages.length}</span>
      </>}
      {pages.length === 1 && <strong>{pages[0]!.label}</strong>}
      <span>{label}</span>
    </div>
    <div data-scroll-region="" key={index} tabIndex={0} style={{ flex: 1, overflow: 'auto', padding: '12px 20px' }}>{content}</div>
  </section>;
}

export function readOffice(bytes: Uint8Array, mime: string) {
  try {
    const label = mime.endsWith('spreadsheetml.sheet') ? uiText("Read-only · raw values, formulas not recalculated")
      : uiText("Read-only text · layout and graphics omitted");
    return <OfficePreview pages={pages(parts(bytes), mime)} label={label} />;
  } catch (error) {
    if (error instanceof PreviewLimit) throw error;
    throw unreadable();
  }
}
