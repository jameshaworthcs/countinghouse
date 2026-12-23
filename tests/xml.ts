// A small, strict XML reader for tests: it throws on anything that is not well formed (a tag not closed,
// or closed out of order; an attribute repeated, or not quoted; an entity not known; a stray < or &), so
// a test can say a file is well formed and then ask what is in it. Not for the app: it knows no DTDs.

export interface XmlElement {
  name: string;
  attributes: Record<string, string>;
  children: (XmlElement | string)[];
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const decode = (text: string): string => {
  if (/&(?!(?:[a-z]+|#\d+|#x[0-9a-f]+);)/i.test(text)) throw new Error(`A stray & in "${text.slice(0, 60)}"`);
  return text.replace(/&(#x?)?([0-9a-z]+);/gi, (whole, numeric: string | undefined, name: string) => {
    if (numeric) return String.fromCodePoint(parseInt(name, numeric.length === 2 ? 16 : 10));
    const known = ENTITIES[name];
    if (known === undefined) throw new Error(`${whole} is not one of XML's entities`);
    return known;
  });
};

export function parseXml(source: string): XmlElement {
  const declaration = /^<\?xml version="1\.0"(?: encoding="[^"]*")?\?>\s*/.exec(source);
  const text = declaration ? source.slice(declaration[0].length) : source;
  const root: XmlElement = { name: '#root', attributes: {}, children: [] };
  const open = [root];
  let at = 0;
  while (at < text.length) {
    const next = text.indexOf('<', at);
    const words = text.slice(at, next < 0 ? undefined : next);
    if (words) {
      if (open.length === 1 && words.trim()) throw new Error(`Text outside the root element: "${words.trim().slice(0, 40)}"`);
      if (open.length > 1) open.at(-1)!.children.push(decode(words));
    }
    if (next < 0) break;
    const tag = /^<(\/?)([A-Za-z_][\w.-]*(?::[A-Za-z_][\w.-]*)?)((?:\s+[A-Za-z_][\w:.-]*="[^"<]*")*)\s*(\/?)>/.exec(text.slice(next));
    if (!tag) throw new Error(`Not a tag: ${text.slice(next, next + 80)}`);
    const [whole, closing, name, attributes, empty] = tag as unknown as [string, string, string, string, string];
    if (closing) {
      const last = open.pop()!;
      if (last.name !== name) throw new Error(`</${name}> closes <${last.name}>`);
    } else {
      const element: XmlElement = { name, attributes: {}, children: [] };
      for (const [, key, value] of attributes.matchAll(/([\w:.-]+)="([^"]*)"/g)) {
        if (key! in element.attributes) throw new Error(`${key} is on <${name}> twice`);
        element.attributes[key!] = decode(value!);
      }
      open.at(-1)!.children.push(element);
      if (!empty) open.push(element);
    }
    at = next + whole.length;
  }
  if (open.length !== 1) throw new Error(`<${open.at(-1)!.name}> is not closed`);
  const elements = root.children.filter((c): c is XmlElement => typeof c !== 'string');
  if (elements.length !== 1) throw new Error(`${elements.length} root elements`);
  return elements[0]!;
}

/** Every element of a name at or under one, in order. */
export function findAll(from: XmlElement, name: string): XmlElement[] {
  return [...(from.name === name ? [from] : []), ...from.children.flatMap((c) => (typeof c === 'string' ? [] : findAll(c, name)))];
}
/** The text in an element, its children's too. */
export const textOf = (e: XmlElement): string => e.children.map((c) => (typeof c === 'string' ? c : textOf(c))).join('');
