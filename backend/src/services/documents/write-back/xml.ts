/**
 * A minimal, lossless XML tree for editing Office parts. Every node keeps its original text (open tags with their
 * attributes, entities, comments, processing instructions), so serialising an untouched tree returns the input byte
 * for byte, and an edit changes only the nodes it touches.
 */

export interface XRaw { kind: "raw"; text: string }
export interface XElement {
  kind: "el";
  name: string;
  /** The open tag exactly as written (for a self-closing element, the whole element). */
  open: string;
  selfClosing: boolean;
  children: XNode[];
}
export type XNode = XElement | XRaw;

export class XmlError extends Error {}

export function parseXml(xml: string): XNode[] {
  const root: XNode[] = [];
  const stack: XElement[] = [];
  const add = (node: XNode) => (stack.length ? stack[stack.length - 1]!.children : root).push(node);
  const until = (from: number, end: string) => {
    const at = xml.indexOf(end, from);
    if (at < 0) throw new XmlError("Unterminated markup");
    return at + end.length;
  };
  let i = 0;
  while (i < xml.length) {
    const lt = xml.indexOf("<", i);
    if (lt < 0) { add({ kind: "raw", text: xml.slice(i) }); break; }
    if (lt > i) add({ kind: "raw", text: xml.slice(i, lt) });
    let next: number;
    if (xml.startsWith("<!--", lt)) next = until(lt + 4, "-->");
    else if (xml.startsWith("<![CDATA[", lt)) next = until(lt + 9, "]]>");
    else if (xml.startsWith("<?", lt)) next = until(lt + 2, "?>");
    else if (xml.startsWith("<!", lt)) next = until(lt + 2, ">");
    else next = -1;
    if (next >= 0) { add({ kind: "raw", text: xml.slice(lt, next) }); i = next; continue; }

    let j = lt + 1;
    let quote: string | null = null;
    for (; j < xml.length; j++) {
      const ch = xml[j];
      if (quote) { if (ch === quote) quote = null; } else if (ch === "\"" || ch === "'") quote = ch; else if (ch === ">") break;
    }
    if (j >= xml.length) throw new XmlError("Unterminated tag");
    const tag = xml.slice(lt, j + 1);
    i = j + 1;
    if (tag[1] === "/") {
      const name = tag.slice(2, -1).trim();
      const top = stack.pop();
      if (!top || top.name !== name) throw new XmlError(`Mismatched closing tag </${name}>`);
      continue;
    }
    const name = /^<([^\s/>]+)/.exec(tag)?.[1];
    if (!name) throw new XmlError("Tag without a name");
    const element: XElement = { kind: "el", name, open: tag, selfClosing: tag.endsWith("/>"), children: [] };
    add(element);
    if (!element.selfClosing) stack.push(element);
  }
  if (stack.length) throw new XmlError(`Unclosed <${stack[stack.length - 1]!.name}>`);
  return root;
}

export function serialize(nodes: XNode[]): string {
  let out = "";
  const write = (node: XNode) => {
    if (node.kind === "raw") { out += node.text; return; }
    if (node.selfClosing) { out += node.open; return; }
    out += node.open;
    for (const child of node.children) write(child);
    out += `</${node.name}>`;
  };
  for (const node of nodes) write(node);
  return out;
}

const escapeAttr = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");
export const escapeText = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const NAMED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'" };
export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (whole, ref: string) => {
    if (ref[0] === "#") {
      const code = ref[1] === "x" || ref[1] === "X" ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
    }
    return NAMED[ref.toLowerCase()] ?? whole;
  });
}

export function element(name: string, attributes: Record<string, string>, children: XNode[] = []): XElement {
  const attrs = Object.entries(attributes).map(([key, value]) => ` ${key}="${escapeAttr(value)}"`).join("");
  return children.length
    ? { kind: "el", name, open: `<${name}${attrs}>`, selfClosing: false, children }
    : { kind: "el", name, open: `<${name}${attrs}/>`, selfClosing: true, children: [] };
}

export const textNode = (text: string): XRaw => ({ kind: "raw", text: escapeText(text) });

export function attribute(el: XElement, name: string): string | null {
  const m = new RegExp(`\\s${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(el.open);
  return m ? decodeEntities(m[1] ?? m[2] ?? "") : null;
}

/** The decoded character data directly inside an element. */
export function innerText(el: XElement): string {
  return el.children.map(c => c.kind === "raw" && !c.text.startsWith("<") ? decodeEntities(c.text) : "").join("");
}

/** A deep copy (for duplicating run properties). */
export function clone<T extends XNode>(node: T): T {
  return structuredClone(node);
}

export const elements = (nodes: XNode[]) => nodes.filter((n): n is XElement => n.kind === "el");

export function findFirst(nodes: XNode[], name: string): XElement | null {
  for (const node of nodes) {
    if (node.kind !== "el") continue;
    if (node.name === name) return node;
    const inner = findFirst(node.children, name);
    if (inner) return inner;
  }
  return null;
}
