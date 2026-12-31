// A document just big enough for React to draw a component into and for its handlers to be called, with no browser.

type Props = Record<string, unknown>;

/** What React needs of a node to draw into it. */
export class FakeNode {
  childNodes: FakeNode[] = [];
  parentNode: FakeNode | null = null;
  style = { setProperty: () => undefined };
  namespaceURI = 'http://www.w3.org/1999/xhtml';
  private own = '';
  constructor(
    readonly nodeType: number,
    readonly nodeName: string,
    readonly ownerDocument: FakeNode | null,
  ) {}
  get tagName() {
    return this.nodeName;
  }
  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null;
  }
  get lastChild(): FakeNode | null {
    return this.childNodes.at(-1) ?? null;
  }
  get nextSibling(): FakeNode | null {
    const beside = this.parentNode?.childNodes ?? [];
    return beside[beside.indexOf(this) + 1] ?? null;
  }
  get nodeValue() {
    return this.own;
  }
  set nodeValue(text: string) {
    this.own = text;
  }
  get textContent(): string {
    return this.own + this.childNodes.map((c) => c.textContent).join('');
  }
  set textContent(text: string) {
    this.childNodes = [];
    this.own = text;
  }
  /** A <select>'s choices. */
  get options() {
    return this.all().filter((n) => n.nodeName === 'OPTION');
  }
  appendChild(child: FakeNode) {
    return this.insertBefore(child, null);
  }
  insertBefore(child: FakeNode, before: FakeNode | null) {
    child.parentNode?.removeChild(child);
    this.childNodes.splice(before ? this.childNodes.indexOf(before) : this.childNodes.length, 0, child);
    child.parentNode = this;
    return child;
  }
  removeChild(child: FakeNode) {
    this.childNodes = this.childNodes.filter((n) => n !== child);
    child.parentNode = null;
    return child;
  }
  setAttribute() {}
  removeAttribute() {}
  addEventListener() {}
  removeEventListener() {}
  /** What was last given the focus. */
  static focused: FakeNode | undefined;
  focus() {
    FakeNode.focused = this;
  }
  /** Only a field marked as wrong is ever found. */
  querySelector(selector: string): FakeNode | null {
    return selector === '[aria-invalid="true"]' ? (this.all().find((n) => n.props['aria-invalid'] === true) ?? null) : null;
  }
  all(): FakeNode[] {
    return [this, ...this.childNodes.flatMap((c) => c.all())];
  }
  /** What the component gave it: its handlers among them. */
  get props(): Props {
    const key = Object.keys(this).find((k) => k.startsWith('__reactProps'));
    return key ? (this as unknown as Record<string, Props>)[key]! : {};
  }
}
export const page = Object.assign(new FakeNode(9, '#document', null), {
  createElement: (tag: string) => new FakeNode(1, tag.toUpperCase(), page),
  createElementNS: (_: string, tag: string) => new FakeNode(1, tag, page),
  createTextNode: (text: string) => Object.assign(new FakeNode(3, '#text', page), { nodeValue: text }),
  documentElement: new FakeNode(1, 'HTML', null),
  defaultView: globalThis,
  activeElement: null,
}) as FakeNode & { createElement: (tag: string) => FakeNode };
