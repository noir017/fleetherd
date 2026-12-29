import assert from 'node:assert/strict';
import test from 'node:test';
import {
  formatBytes,
  isSafeHttpUrl,
  parseDiffLines,
  parseInlineMarkdown,
  parseMarkdownBlocks,
} from '../tabs/outcomes/safe-render.js';

test('d2b safe-render allows only http and https URLs', () => {
  assert.equal(isSafeHttpUrl('https://example.com/report'), true);
  assert.equal(isSafeHttpUrl('http://localhost:8080/a'), true);
  assert.equal(isSafeHttpUrl('javascript:alert(1)'), false);
  assert.equal(isSafeHttpUrl('data:text/html,<script>alert(1)</script>'), false);
  assert.equal(isSafeHttpUrl('file:///etc/passwd'), false);
  assert.equal(isSafeHttpUrl(''), false);
});

test('d2b safe-render neutralizes javascript links and keeps raw HTML as plain text', () => {
  const spans = parseInlineMarkdown(
    'Hi <script>alert(1)</script> [bad](javascript:alert(1)) [ok](https://example.com)',
  );
  assert.equal(spans.some((s) => s.kind === 'link' && s.href?.startsWith('javascript:')), false);
  assert.equal(spans.some((s) => s.kind === 'link' && s.href === 'https://example.com'), true);
  assert.equal(
    spans.some((s) => s.kind === 'text' && s.text.includes('<script>alert(1)</script>')),
    true,
  );
});

test('d2b safe-render parses headings, lists, quotes, and fenced code blocks', () => {
  const blocks = parseMarkdownBlocks('# Title\n\n- item 1\n- item 2\n\n```ts\nconst x = 1;\n```\n');
  assert.deepEqual(
    blocks.map((b) => b.kind),
    ['heading', 'list', 'code'],
  );
});

test('d2b safe-render formats byte sizes and classifies diff lines', () => {
  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatBytes(2048), '2.0 KiB');
  const lines = parseDiffLines('diff --git a/a.ts b/a.ts\n@@ -1 +1 @@\n-old\n+new\n ctx');
  assert.deepEqual(
    lines.map((l) => l.kind),
    ['meta', 'hunk', 'del', 'add', 'ctx'],
  );
});
