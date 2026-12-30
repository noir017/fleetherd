import assert from 'node:assert/strict';
import test from 'node:test';
import { renderKeyed } from './keyed.js';

/** Just enough of a DOM for keyed rows: children in order, moves counted. */
class FakeNode {
  parent: FakeNode | null = null;
  children: FakeNode[] = [];
  dataset: Record<string, string> = {};
  className = '';
  content: unknown = null;
  moves = 0;
  constructor(readonly ownerDocument: { createElement(tag: string): FakeNode }) {}
  get firstChild(): FakeNode | null {
    return this.children[0] ?? null;
  }
  get nextSibling(): FakeNode | null {
    if (!this.parent) return null;
    const i = this.parent.children.indexOf(this);
    return this.parent.children[i + 1] ?? null;
  }
  remove(): void {
    if (!this.parent) return;
    this.parent.children.splice(this.parent.children.indexOf(this), 1);
    this.parent = null;
  }
  insertBefore(node: FakeNode, ref: FakeNode | null): void {
    if (node.parent) {
      node.remove();
      this.moves++;
    }
    const at = ref ? this.children.indexOf(ref) : this.children.length;
    this.children.splice(at, 0, node);
    node.parent = this;
  }
}

function setup() {
  const doc = { createElement: () => new FakeNode(doc) };
  const host = new FakeNode(doc);
  const ui = { render: (value: unknown, el: HTMLElement | DocumentFragment): unknown => ((el as unknown as FakeNode).content = value) };
  const draw = (ids: string[]) =>
    renderKeyed(ui, host as unknown as HTMLElement, ids, (id) => id, (id) => `row ${id}`, doc as unknown as Document);
  return { host, draw };
}

test('rows are kept by key: news redraws them in place and never rebuilds the ones that stay', () => {
  const { host, draw } = setup();
  draw(['S1', 'S2', 'S3']);
  const [s1, s2, s3] = host.children;
  draw(['S1', 'S2', 'S3']);
  assert.deepEqual(host.children, [s1, s2, s3]);
  assert.equal(host.moves, 0);
});

test('a row that goes away moves none of the rows below it', () => {
  const { host, draw } = setup();
  draw(['S1', 'S2', 'S3', 'S4']);
  const [, s2, s3, s4] = host.children;
  draw(['S2', 'S3', 'S4']);
  assert.deepEqual(host.children, [s2, s3, s4]);
  assert.equal(host.moves, 0);
});

test('a reordered or new row is placed, the same element keeps its content', () => {
  const { host, draw } = setup();
  draw(['S1', 'S2']);
  const [s1, s2] = host.children;
  draw(['S2', 'S0', 'S1']);
  assert.equal(host.children[0], s2);
  assert.equal(host.children[2], s1);
  assert.equal(host.children[1]?.dataset.key, 'S0');
  assert.equal(s1?.content, 'row S1');
});
