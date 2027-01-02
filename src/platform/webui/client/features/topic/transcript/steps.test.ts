import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { renderWebToolLines } from '../../../../../web-markdown.js';
import { toolGlyph } from '../../../../icons.js';
import { setLocale } from '../../../i18n/index.js';
import { foldSteps, readSteps, stepsSaid } from './steps.js';
import type { TranscriptIcons } from './types.js';

const ICONS: TranscriptIcons = { icon: {}, mark: {}, reaction: {} };
/** As the room stores a bubble: the server's own markup, so this breaks when that changes. */
const drawn = (...lines: string[]): string => renderWebToolLines(lines.join('\n'), toolGlyph);

describe('steps', () => {
  beforeEach(() => setLocale('en'));
  afterEach(() => setLocale('en'));

  it('reads each row back: its tool, what it was called with, and how it ended', () => {
    const steps = readSteps(
      drawn('📖 Read: "src/a.ts" ✓ 3ms', '💻 Bash: Run the tests · "npx vitest" ✗ 1.2s', '↳ fix tests · ✏️ Edit: "b.ts"', '🦀 Cargo: "build" ✓ 2ms', '~~~thought', 'hm: a ✗ b', '~~~'),
    );
    expect(steps.map((s) => [s.name, s.done, s.failed, s.thought])).toEqual([
      ['Read', true, false, false],
      ['Bash', true, true, false],
      ['Edit', false, false, false],
      ['Cargo', true, false, false],
      ['', false, false, true],
    ]);
    // A bubble kept from before the glyphs were icons.
    expect(readSteps(renderWebToolLines('📖 Read: "a" ✗ 3ms'))).toMatchObject([{ name: 'Read', failed: true }]);
  });

  it('counts files once however often they were read or edited, and commands each time', () => {
    const steps = readSteps(
      drawn('📖 Read: "a" ✓ 1ms', '📖 Read: "a" ✓ 1ms', '📖 Read: "b" ✓ 1ms', '✏️ Edit: "a" ✓ 1ms', '📝 Write: "a" ✓ 1ms', '💻 Bash: "ls" ✓ 1ms', '💻 Bash: "ls" ✓ 1ms', '🔍 Grep: "x" ✓ 1ms', '⚙️ schedule: "y" ✓ 1ms'),
    );
    expect(stepsSaid(steps)).toBe('read 2 files, 1 search, edited 1 file, ran 2 commands, 1 other step');
    setLocale('zh-CN');
    expect(stepsSaid(steps)).toBe('读 2 个文件，搜索 1 次，改 1 个文件，运行 2 个命令，其他 1 步');
  });

  it('leaves a run of one as its row, and keeps every call still going in view', () => {
    expect(foldSteps('k', drawn('💻 Bash: "ls" ✓ 1ms'), undefined, false, ICONS)).toMatchObject({ head: '', open: false });
    const going = foldSteps('k', drawn('💻 Bash: "one"', '💻 Bash: "two" ✓ 1ms', '💻 Bash: "three" ✓ 1ms'), undefined, true, ICONS);
    expect(going.body).toContain('one');
    expect(going.body).not.toContain('two');
    expect(going.body).toContain('three');
    expect(going.head).toContain('ran 1 command');
  });

  it('puts nothing of a command into its markup unescaped', () => {
    const { body } = foldSteps('k', drawn('💻 Bash: "<img src=x>" ✓ 1ms', '💻 Bash: <b>note</b> · "ls" ✓ 1ms'), { all: false, lines: {}, steps: true }, false, ICONS);
    expect(body).not.toContain('<img');
    expect(body).not.toContain('<b>note');
  });

  it('shows spinner and Working while live, and Done with optional duration once finished', () => {
    const html = drawn('📖 Read: "a.ts" ✓ 1ms', '💻 Bash: "npm test"');
    const liveEn = foldSteps('k', html, undefined, true, ICONS);
    expect(liveEn.head).toContain('class="sa-spin"');
    expect(liveEn.head).toContain('<b>Working</b>');
    expect(liveEn.head).not.toContain('<b>Done</b>');

    setLocale('zh-CN');
    const liveZh = foldSteps('k', html, undefined, true, ICONS);
    expect(liveZh.head).toContain('class="sa-spin"');
    expect(liveZh.head).toContain('<b>处理中</b>');
    expect(liveZh.head).not.toContain('<b>已处理</b>');

    const doneZh = foldSteps('k', drawn('📖 Read: "a.ts" ✓ 1ms', '💻 Bash: "npm test" ✓ 2s'), undefined, false, ICONS, '12s');
    expect(doneZh.head).not.toContain('sa-spin');
    expect(doneZh.head).toContain('<b>已处理</b>');
    expect(doneZh.head).toContain('12s');

    // Legacy message without duration must not fabricate one.
    const legacyZh = foldSteps('k', drawn('📖 Read: "a.ts" ✓ 1ms', '💻 Bash: "npm test" ✓ 2s'), undefined, false, ICONS);
    expect(legacyZh.head).toContain('<b>已处理</b>');
    expect(legacyZh.head).not.toContain('steps-dur');
    expect(legacyZh.head).not.toContain('·');
  });
});
