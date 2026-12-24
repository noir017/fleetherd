import { describe, expect, it } from 'vitest';
import { newIteration, type HandIn, type Iteration, type LinePhase, type Role } from './iterate.js';
import {
  handInBlock,
  handInBlocks,
  JUDGEMENT_CHARS,
  listRefusal,
  notYetText,
  pageBlock,
  pageRefusal,
  parseHandIn,
  refusalOf,
  takenNow,
  tookListText,
  withoutNotes,
} from './iterate-hand-in.js';
import type { EntryBase, EntrySource, EntryState } from './iterate-list.js';
import { reduce } from './iterate-reduce.js';

const NOW = Date.UTC(2026, 0, 5, 2);
const JOB = 'what: a\nevidence: b\ndone: c\nverify: d';
const PARTS = { what: 'a', evidence: 'b', done: 'c', verify: 'd' };

const taken = (words: string[], body = ''): HandIn => {
  const r = parseHandIn(words, body);
  if (!r.ok) throw new Error(`${words.join(' ')}: ${r.error}`);
  return r.hand;
};
const error = (words: string[], body = '', locale: 'en' | 'zh-CN' = 'en'): string => {
  const r = parseHandIn(words, body, locale);
  if (r.ok) throw new Error(`${words.join(' ')} was taken`);
  return r.error;
};

describe('a job that is handed in', () => {
  it('may name the entry it writes out, and says nothing of one when it does not', () => {
    expect(taken(['next'], JOB)).toEqual({ kind: 'next', ...PARTS });
    expect(taken(['next', '12'], JOB)).toEqual({ kind: 'next', n: 12, ...PARTS });
    expect(taken(['next', '#12'], JOB)).toEqual({ kind: 'next', n: 12, ...PARTS });
    // As a command written out whole in a block has it.
    expect(taken(['next', '-', "<<'EOF'"], JOB)).toEqual({ kind: 'next', ...PARTS });
    expect(taken(['next', '12', '-', '<<', "'EOF'"], JOB)).toEqual({ kind: 'next', n: 12, ...PARTS });
    for (const word of ['twelve', '0', '1.5', '-3', '123456']) expect(error(['next', word], JOB), word).toContain(`"${word}"`);
  });

  it('says where it will change something, one a line or by commas, however they are dressed up', () => {
    const touches = (value: string, name = 'touches'): unknown => (taken(['next'], `${JOB}\n${name}: ${value}`) as Extract<HandIn, { kind: 'next' }>).touches;
    expect(touches('src/a.ts, src/core/')).toEqual(['src/a.ts', 'src/core/']);
    expect(touches('\n- `src/a.ts` (the parser)\n- ./src//core/\n\n3. docs/a b.md')).toEqual(['src/a.ts', 'src/core/', 'docs/a b.md']);
    expect(touches('src/a.ts、src/b.ts，src/a.ts（解析）', '会改哪里')).toEqual(['src/a.ts', 'src/b.ts']);
    expect(touches('app/(shop)/page.tsx')).toEqual(['app/(shop)/page.tsx']);
    // A pattern stands for the directory it is in.
    expect(touches('src/core/*.ts, src/**/x.ts')).toEqual(['src/core/', 'src/']);
    for (const none of ['', 'none', '无', '不确定', 'unknown']) expect(touches(none), none).toBeUndefined();
    // Anywhere among the parts, and none of it in the one before.
    expect(taken(['next'], 'touches: src/a.ts\nwhat: a\nevidence: b\ndone: c\nverify: d')).toEqual({ kind: 'next', ...PARTS, touches: ['src/a.ts'] });
  });

  it('is measured with the rest of it', () => {
    const many = Array.from({ length: 900 }, (_, i) => `src/file-${i}.ts`).join(', ');
    for (const word of ['next', 'add']) expect(error([word], `${JOB}\ntouches: ${many}`), word).toMatch(/^touches is \d+ characters long/);
  });

  it.each([
    ['src/{a,b}.ts', ['src/a.ts', 'src/b.ts']],
    ['`src/{a, b}.ts`, lib/c.ts', ['src/a.ts', 'src/b.ts']],
    ['src/a.ts src/b.ts', ['src/a.ts', 'src/b.ts']],
    ['src/core src/a.ts', ['src/core', 'src/a.ts']],
    ['README.md package.json', ['README.md', 'package.json']],
    ['src/a.ts 和 src/b.ts', ['src/a.ts', 'src/b.ts']],
    ['src/a.ts和src/core/', ['src/a.ts', 'src/core/']],
    ['src/a.ts and src/b.ts', ['src/a.ts', 'src/b.ts']],
    ['src/a.ts - 解析', ['src/a.ts']],
    ['src/a.ts — the parser, src/b.ts', ['src/a.ts', 'src/b.ts']],
    ['src/a.ts：解析', ['src/a.ts']],
    ['src/a.ts Makefile', ['src/a.ts', 'Makefile']],
    ['src/a.ts 和 Dockerfile、LICENSE', ['src/a.ts', 'Dockerfile', 'LICENSE']],
    ['src/{a,b}/{c,d}.ts', ['src/a/c.ts', 'src/a/d.ts', 'src/b/c.ts', 'src/b/d.ts']],
    ['src/a.ts - as in lib/b.ts', ['src/a.ts']],
    ['src/a.ts 的解析部分', ['src/a.ts']],
    // Names that have such things in them.
    ['docs/a b.md', ['docs/a b.md']],
    ['研究/调和.md', ['研究/调和.md']],
    ['src/a-b - c.ts', ['src/a-b - c.ts']],
  ])('reads %j as the places it names', (value, touches) => {
    expect(taken(['next'], `${JOB}\ntouches: ${value}`)).toMatchObject({ touches });
  });

  it('names a place that is none of the project\'s', () => {
    for (const place of ['/home/me/x.ts', '../x.ts', '.', '*.ts', '~/x']) expect(error(['next'], `${JOB}\ntouches: src/a.ts, ${place}`), place).toContain(`"${place}"`);
    expect(error(['next'], `${JOB}\n会改哪里：/abs/x.ts`, 'zh-CN')).toBe('会改哪里：「/abs/x.ts」不是项目里的文件或目录。从项目根目录写起，比如 src/a.ts、src/core/；说不准就不写这一项');
  });
});

describe('a word that is no command', () => {
  it('is refused, whatever else it is the name of', () => {
    for (const word of ['resume', 'constructor', 'toString', '__proto__', '']) {
      expect(error([word], 'x'), word).toContain(`not "${word.toLowerCase()}"`);
      expect(error(['verdict', word], 'x'), word).toContain(`not "${word.toLowerCase()}"`);
    }
  });
});

describe('what is not to be done', () => {
  it('is an entry with the reason, or something looked at, its first line the name', () => {
    expect(taken(['decline', '7'], 'it is mended\nsince 3.1')).toEqual({ kind: 'decline', n: 7, why: 'it is mended\nsince 3.1' });
    expect(taken(['decline'], '# **The queue** loses a line\n\nIt does not:\nseen three times')).toEqual({ kind: 'decline', title: 'The queue loses a line', why: 'It does not:\nseen three times' });
    const long = `The queue ${'really '.repeat(12)}loses a line`;
    expect(taken(['decline'], `${long}\nno`)).toMatchObject({ why: `${long}\nno` });
    // A title that is only the first sentence of its line: the others are part of the reason.
    const first = '换图表库走不通。离线用不了，体积也会大三倍，而且现在用的这个还在更新，上个月刚修过我们碰到的那个毛病，所以没有什么理由要把它换掉';
    expect(taken(['decline'], `${first}\n量过两次`)).toEqual({ kind: 'decline', title: '换图表库走不通', why: `${first}\n量过两次` });
    // Dressed up or not, one that is the title whole is not said twice.
    expect(taken(['decline'], '- **换图表库**走不通。\n量过两次')).toEqual({ kind: 'decline', title: '换图表库走不通。', why: '量过两次' });
    expect(error(['decline'], 'The queue loses a line')).toMatch(/first line.*below/);
    expect(error(['decline', '7'], ' ')).toContain('nothing was written');
  });

  it('is the job under way, when its worker finds nothing to change', () => {
    expect(taken(['unneeded'], 'it was mended in 3.1')).toEqual({ kind: 'unneeded', why: 'it was mended in 3.1' });
    expect(error(['unneeded'])).toContain('nothing was written');
  });
});

describe('what the chat does to the list', () => {
  it('adds a sentence as it stands, and a job when all four parts are there', () => {
    expect(taken(['add'], 'The queue should show its length')).toEqual({ kind: 'add', text: 'The queue should show its length' });
    expect(taken(['add'], `${JOB}\ntouches: src/a.ts`)).toEqual({ kind: 'add', job: { ...PARTS, touches: ['src/a.ts'] } });
    // Not all of a job is a rough one, and nothing of it is lost.
    expect(taken(['add'], 'what: a\nevidence: b')).toEqual({ kind: 'add', text: 'what: a\nevidence: b' });
    expect(error(['add'])).toContain('nothing was written');
  });

  it('moves one to an end or before another', () => {
    expect(taken(['move', '12', 'first'])).toEqual({ kind: 'move', n: 12, to: 'first' });
    expect(taken(['move', '#12', 'LAST'])).toEqual({ kind: 'move', n: 12, to: 'last' });
    expect(taken(['move', '12', 'before', '#7'])).toEqual({ kind: 'move', n: 12, to: { before: 7 } });
    for (const words of [['move'], ['move', '12'], ['move', '12', 'up'], ['move', '12', 'before'], ['move', '12', 'before', 'x'], ['move', '12', 'before', '12'], ['move', 'x', 'first'], ['move', '12', 'first', '7']]) {
      expect(error(words), words.join(' ')).toContain('iterate move 12 before 7');
    }
  });

  it('pauses with a reason or without, on the same line or below', () => {
    expect(taken(['pause'])).toEqual({ kind: 'pause' });
    expect(taken(['pause'], 'until Friday')).toEqual({ kind: 'pause', why: 'until Friday' });
    expect(taken(['pause', 'Until', 'Friday'])).toEqual({ kind: 'pause', why: 'Until Friday' });
    expect(taken(['pause', '-', "<<'EOF'"], 'until Friday')).toEqual({ kind: 'pause', why: 'until Friday' });
  });
});

describe('the small things in a verdict', () => {
  const notes = (body: string): string[] => (taken(['verdict', 'pass'], body) as Extract<HandIn, { kind: 'verdict' }>).notes;

  it('are one a line, in either language, wherever the column stands', () => {
    expect(notes('Reason: fine\nDone: opened it → it shows → a.png\nNotes:\n- the title is cut\n- "Sav" for "Save"')).toEqual(['the title is cut', '"Sav" for "Save"']);
    expect(notes('理由：可以\n小毛病：标题被截断\n按钮没对齐\n做过：打开 → 看到 → a.png')).toEqual(['标题被截断', '按钮没对齐']);
    // One that goes on under its own bullet.
    expect(notes('Notes:\n1. the title is cut\n   on a phone\n2. no hover')).toEqual(['the title is cut on a phone', 'no hover']);
  });

  it('are none where it says so, or has no such column', () => {
    for (const none of ['none', 'None.', '无', '“无”', '没有。', '- 无', 'n/a', '']) expect(notes(`Reason: fine\nNotes: ${none}`), none).toEqual([]);
    expect(notes('It works.')).toEqual([]);
    expect(notes('小毛病：没有更新日志')).toEqual(['没有更新日志']);
  });

  it('are none where the check says so in more words, and are where a word like that only begins one', () => {
    for (const none of ['无明显问题', '没有发现问题。', '暂无', '没发现其他问题', '无异常', 'no issues', 'No obvious problems found.', 'nothing to report', 'none found', 'No other small things', '未发现问题', '未见异常', '没有其他问题了', '没了', 'nothing else', 'Nothing else found.']) {
      expect(notes(`Reason: fine\nNotes: ${none}`), none).toEqual([]);
      expect(notes(`Reason: fine\nNotes:\n- ${none}`), none).toEqual([]);
    }
    for (const note of ['没有错误提示', '无法用键盘关闭', '没有问题编号', 'no error is shown', 'nothing happens on a second click', 'no issues link', '未保存时没有提示', 'nothing else than the title is shown']) expect(notes(`Notes: ${note}`), note).toEqual([note]);
  });

  it('end where a paragraph begins that is none: what stays with the rest is not on the list as well', () => {
    const verdict = (under: string): string => `理由：按钮点不到\n小毛病：${under}\n\n改成什么样算过：390 宽点得到`;
    expect(notes(verdict('无'))).toEqual([]);
    expect(notes(verdict('\n- 标签是灰的\n- 页脚有错别字'))).toEqual(['标签是灰的', '页脚有错别字']);
    for (const under of ['无', '\n- 标签是灰的\n- 页脚有错别字']) expect(withoutNotes(verdict(under))).toBe('理由：按钮点不到\n\n改成什么样算过：390 宽点得到');
    // Bullets with room between them are one list, and so is what is written as YAML has it.
    expect(notes('Notes:\n\n- the title is cut\n\n  on a phone\n\n- no hover')).toEqual(['the title is cut on a phone', 'no hover']);
    expect(notes('Notes: |\n  the title is cut\n\n  no hover')).toEqual(['the title is cut', 'no hover']);
  });

  it('are left out for whoever goes by the rest, wherever they stand, and nothing that is not one of them', () => {
    expect(withoutNotes('理由：按钮点不到\n做过：点了 → 没反应 → a.png\n小毛病：\n- 标签是灰的\n  在手机上\n\n- 页脚有错别字')).toBe('理由：按钮点不到\n做过：点了 → 没反应 → a.png');
    expect(withoutNotes('Reason: it jumps\nNotes: the title is cut\nno hover\nDone: opened it')).toBe('Reason: it jumps\nDone: opened it');
    expect(withoutNotes('Reason: it jumps\n\n## Notes\n\n- the title is cut\n- no hover')).toBe('Reason: it jumps');
    // What stands apart below them may be what has to change.
    expect(withoutNotes('Reason: it jumps\nNotes: none\n\nTo pass: keep the list where it is')).toBe('Reason: it jumps\n\nTo pass: keep the list where it is');
    for (const whole of ['It jumps.\n\nMore of it.', 'Notes: the title is cut', '小毛病：\n- 标签是灰的']) expect(withoutNotes(whole)).toBe(whole);
  });

  it('stay in the reason too, which goes on record as it was handed in', () => {
    const body = 'Reason: it jumps\nNotes: the title is cut';
    expect(taken(['verdict', 'redo'], body)).toEqual({ kind: 'verdict', verdict: 'redo', reason: body, notes: ['the title is cut'] });
  });
});

describe('several blocks at the end of a reply', () => {
  const block = (first: string, body = ''): string => `\`\`\`\n${first}\n${body}${body && '\n'}\`\`\``;

  it('are as many hand-ins, in their order, whatever stands between them', () => {
    const reply = `Three things.\n\n${block('iterate next 4', JOB)}\n\nAnd a new one:\n${block('iterate next', JOB)}\n${block('iterate decline 7', 'mended')}`;
    expect(handInBlocks(reply)).toMatchObject({ hands: [{ kind: 'next', n: 4 }, { kind: 'next' }, { kind: 'decline', n: 7, why: 'mended' }], wrong: [], last: true });
  });

  it('take none of the good ones down with a bad one, and say which it is and what is wrong with it', () => {
    const reply = [block('iterate next', JOB), block('iterate next', 'what: only this'), block('iterate move 3 up')].join('\n\n');
    const { hands, wrong } = handInBlocks(reply);
    expect(hands).toEqual([{ kind: 'next', ...PARTS }]);
    expect(wrong).toHaveLength(2);
    expect(wrong[0]).toMatch(/^Block 2 of 3 \(`iterate next`, "what: only this"\) was not taken: missing: evidence, done, verify/);
    expect(wrong[1]).toMatch(/^Block 3 of 3 \(`iterate move 3 up`\) was not taken: /);
    // A single one needs no telling apart.
    expect(handInBlocks(block('iterate next', 'what: only this')).wrong).toEqual([error(['next'], 'what: only this')]);
    expect(handInBlocks(reply, 'zh-CN').wrong[0]).toMatch(/^第 2 块（共 3 块，`iterate next`，「what: only this」）没有收：缺：evidence, done, verify/);
  });

  it('keep the blocks inside a part, and tell one whose closing fence is missing from them', () => {
    const quoting = 'what: a\nevidence:\n```\nfleetherd iterate decline 3\n```\ndone: c\nverify: d';
    expect(handInBlocks(`${block('iterate next', quoting)}\n${block('iterate decline 7', 'x')}`).hands).toEqual([
      { kind: 'next', what: 'a', evidence: '```\nfleetherd iterate decline 3\n```', done: 'c', verify: 'd' },
      { kind: 'decline', n: 7, why: 'x' },
    ]);
    // The first one was never closed: the second is not a part of it.
    const open = `\`\`\`\niterate next\n${JOB}\n\n${block('iterate next', JOB)}\n${block('iterate decline 7', 'x')}`;
    expect(handInBlocks(open).hands).toEqual([{ kind: 'next', ...PARTS }, { kind: 'next', ...PARTS }, { kind: 'decline', n: 7, why: 'x' }]);
  });

  it('are known by the word beside the fence, inside it, or by the part they begin with', () => {
    const reply = `\`\`\`iterate next\n${JOB}\n\`\`\`\n${block("fleetherd iterate decline - <<'EOF'", 'The queue\nit works\nEOF')}\n\`\`\`text\n${JOB}\n\`\`\``;
    expect(handInBlocks(reply).hands).toEqual([{ kind: 'next', ...PARTS }, { kind: 'decline', title: 'The queue', why: 'it works' }, { kind: 'next', ...PARTS }]);
  });

  it('are said not to be the end of a reply that goes on, which may only show somebody the command', () => {
    expect(handInBlocks(`You could write:\n${block('iterate pause')}\nThen it stops.`)).toMatchObject({ hands: [{ kind: 'pause' }], last: false });
    expect(handInBlocks('Nothing to hand in.\n```\nnpm test\n```')).toEqual({ hands: [], wrong: [], last: true });
  });

  it('are cut off with the turn that broke in the last one', () => {
    const reply = `${block('iterate next', JOB)}\n\`\`\`\niterate next\nwhat: a\nevid`;
    expect(handInBlocks(reply, 'en', true)).toEqual({ hands: [{ kind: 'next', ...PARTS }], wrong: [], last: true });
    expect(handInBlocks(reply).wrong).toHaveLength(1);
    expect(handInBlocks(block('iterate next', JOB), 'en', true).hands).toHaveLength(1);
  });

  it('stand beside the page, which has a block of its own', () => {
    const reply = `${block('iterate next', JOB)}\n${block('iterate page', '# Now\nit works')}\n${block('iterate none', 'nothing else')}`;
    const { page, rest } = pageBlock(reply);
    expect(page?.body).toBe('# Now\nit works');
    expect(handInBlocks(rest).hands).toEqual([{ kind: 'next', ...PARTS }, { kind: 'none', looked: 'nothing else' }]);
  });
});

describe('every command', () => {
  const COMMANDS: Array<[command: string, body: string]> = [
    ['next', JOB],
    ['next 12', `${JOB}\ntouches: src/a.ts`],
    ['decline 12', 'mended'],
    ['decline', 'The queue\nit works'],
    ['none', 'looked around'],
    ['ask', 'question: which?\noptions:\n- a'],
    ['add', 'show the length'],
    ['add', JOB],
    ['move 12 first', ''],
    ['move 12 before 7', ''],
    ['pause', 'until Friday'],
    ['pause', ''],
    ['unneeded', 'mended'],
    ['verdict pass', 'Reason: fine\nNotes: none'],
  ];

  it.each(COMMANDS)('`iterate %s` is the same from a block as from the command line', (command, body) => {
    const direct = taken(command.split(' '), body);
    for (const reply of [`\`\`\`\niterate ${command}\n${body}\n\`\`\``, `\`\`\`iterate ${command}\n${body}\n\`\`\``, `\`\`\`\nfleetherd iterate ${command} - <<'EOF'\n${body}\nEOF\n\`\`\``]) {
      const block = handInBlock(reply)!;
      expect(taken(block.words, block.body), reply).toEqual(direct);
      expect(handInBlocks(reply).hands, reply).toEqual([direct]);
    }
  });
});

describe('a text that begins on the line of its command', () => {
  // As `fleetherd iterate add 搜索框漏字` is taken by the command line (ipc/commands.ts).
  it('is a part of it, with what stands below', () => {
    const block = (text: string): HandIn[] => {
      const { hands, wrong } = handInBlocks(`\`\`\`\n${text}\n\`\`\``);
      expect(wrong, text).toEqual([]);
      const one = handInBlock(`\`\`\`\n${text}\n\`\`\``)!;
      if (hands.length === 1) expect(taken(one.words, one.body), text).toEqual(hands[0]);
      return hands;
    };
    expect(block('iterate add 搜索框漏字')).toEqual([{ kind: 'add', text: '搜索框漏字' }]);
    expect(block('iterate decline 7 已经修好')).toEqual([{ kind: 'decline', n: 7, why: '已经修好' }]);
    expect(block('iterate decline 7 已经修好\n见 3.1')).toEqual([{ kind: 'decline', n: 7, why: '已经修好\n见 3.1' }]);
    expect(block('iterate decline 队列会丢一行\n试了三次都没丢')).toEqual([{ kind: 'decline', title: '队列会丢一行', why: '试了三次都没丢' }]);
    expect(block('iterate unneeded 已经修好')).toEqual([{ kind: 'unneeded', why: '已经修好' }]);
    expect(block('iterate none looked around\nand found nothing')).toEqual([{ kind: 'none', looked: 'looked around\nand found nothing' }]);
    expect(block('iterate ask Should it go?')).toEqual([{ kind: 'ask', question: 'Should it go?', options: [] }]);
    expect(block('iterate verdict pass 理由：能用\n小毛病：标题被截断')).toEqual([{ kind: 'verdict', verdict: 'pass', reason: '理由：能用\n小毛病：标题被截断', notes: ['标题被截断'] }]);
    expect(block('iterate next what: a\nevidence: b\ndone: c\nverify: d')).toEqual([{ kind: 'next', ...PARTS }]);
    // In the quotes a shell wants, or behind the dash that stands for the text.
    expect(block('iterate add "搜索框 漏字"')).toEqual([{ kind: 'add', text: '搜索框 漏字' }]);
    expect(block("iterate decline 7 '已经修好\n见 3.1'")).toEqual([{ kind: 'decline', n: 7, why: '已经修好\n见 3.1' }]);
    expect(block('iterate decline 7 "已经修好"\n见 3.1')).toEqual([{ kind: 'decline', n: 7, why: '已经修好\n见 3.1' }]);
    expect(block('iterate pause - 等周五')).toEqual([{ kind: 'pause', why: '等周五' }]);
    expect(block('iterate add 搜索框 - 漏字')).toEqual([{ kind: 'add', text: '搜索框 - 漏字' }]);
  });

  it.each(['12', '#12', '12:', '12：', '#12:', '12，', '12.', '12、', '12号', '第12条', '第 12 条', '第12条：', '(12)', '（12）', '[12]', 'job 12', 'Job #12:', 'no. 12', '12 号'])('names the entry when it is written %s', (at) => {
    for (const line of [`iterate next ${at}`, `fleetherd iterate next ${at} - <<'EOF'`]) {
      expect(handInBlocks(`\`\`\`\n${line}\n${JOB}\n\`\`\``), line).toEqual({ hands: [{ kind: 'next', n: 12, ...PARTS }], wrong: [], last: true });
    }
    expect(handInBlocks(`\`\`\`\niterate decline ${at}\n已经修好\n\`\`\``).hands).toEqual([{ kind: 'decline', n: 12, why: '已经修好' }]);
    expect(handInBlocks(`\`\`\`\niterate decline ${at} 已经修好\n见 3.1\n\`\`\``).hands).toEqual([{ kind: 'decline', n: 12, why: '已经修好\n见 3.1' }]);
  });

  it('never makes a new job of one that was meant for an entry', () => {
    expect(taken(['decline', '12：已经修好'])).toEqual({ kind: 'decline', n: 12, why: '已经修好' });
    for (const at of ['第十二条', 'twelve:', '12a', '十二', '1,000', '搜索框那件', 'the search box', '123456', '#0', '0:']) expect(error(['next', ...at.split(' ')], JOB), at).toMatch(/is no number of a job/);
    for (const at of ['第十二条', 'twelve', '12a']) expect(error(['decline', at], 'mended'), at).toContain(`"${at}"`);
    // Numbers that are part of what was looked at.
    for (const line of ['1.5 倍速没用', '12:30 的任务没跑', '1,000 行导入慢', '3个用例没跑', '12-15 行有错']) expect(taken(['decline', ...line.split(' ')], '试过了'), line).toEqual({ kind: 'decline', title: line, why: '试过了' });
  });

  it('is not lost beside a number, where a job has it in none of its parts', () => {
    expect(error(['next', '12', '顺便改首页'], JOB)).toMatch(/"顺便改首页".*#12.*`what:`/);
    expect(taken(['next', '12', 'what:', 'a'], 'evidence: b\ndone: c\nverify: d')).toEqual({ kind: 'next', n: 12, ...PARTS });
  });

  it('is no number where one is meant, and none where a file was to be read', () => {
    for (const word of ['twelve', '0', '1.5']) expect(error(['next', word], JOB), word).toContain(`"${word}"`);
    expect(error(['decline', '0', 'mended'])).toContain('"0"');
    // Alone it is the text, and too little of one.
    expect(error(['decline', 'mended'])).toMatch(/first line.*below/);
    expect(error(['add', '-', '<', 'job.md'])).toContain('nothing was written');
  });
});

describe('several commands in one block', () => {
  const inOne = (text: string, broke = false): ReturnType<typeof handInBlocks> => handInBlocks(`\`\`\`\n${text}\n${broke ? '' : '```'}`, 'en', broke);
  const here = (command: string, body: string): string => `fleetherd iterate ${command} - <<'EOF'\n${body}\nEOF`;

  it('are all taken, written out for a shell or line by line', () => {
    expect(inOne(`${here('next', JOB)}\n\n${here('next 12', JOB)}\n${here('decline 7', 'mended')}`)).toEqual({ hands: [{ kind: 'next', ...PARTS }, { kind: 'next', n: 12, ...PARTS }, { kind: 'decline', n: 7, why: 'mended' }], wrong: [], last: true });
    expect(inOne('iterate move 12 first\niterate pause\niterate move 7 last')).toEqual({ hands: [{ kind: 'move', n: 12, to: 'first' }, { kind: 'pause' }, { kind: 'move', n: 7, to: 'last' }], wrong: [], last: true });
    expect(inOne('iterate decline 7 mended\niterate decline 8 mended too').hands).toEqual([{ kind: 'decline', n: 7, why: 'mended' }, { kind: 'decline', n: 8, why: 'mended too' }]);
    expect(inOne('iterate add one thing\n\niterate add another').hands).toEqual([{ kind: 'add', text: 'one thing' }, { kind: 'add', text: 'another' }]);
    // A job that is whole, and a line that is all command with a job under it.
    expect(inOne(`iterate next\n${JOB}\n\niterate next 12\n${JOB}`)).toEqual({ hands: [{ kind: 'next', ...PARTS }, { kind: 'next', n: 12, ...PARTS }], wrong: [], last: true });
  });

  it('are none where a text only speaks of one: nothing it names is done, and nothing of it is lost', () => {
    const said = 'iterate pause 之后还在派活';
    for (const parts of [{ evidence: said }, { evidence: `b\n${said}\nand more` }, { verify: `d\n${said}` }, { what: `a\n${said}` }]) {
      const job = { ...PARTS, ...parts };
      const text = `iterate next\nwhat: ${job.what}\nevidence:\n${job.evidence}\ndone: ${job.done}\nverify: ${job.verify}`;
      expect(inOne(text), text).toEqual({ hands: [{ kind: 'next', ...job }], wrong: [], last: true });
    }
    for (const word of ['redo', 'pass']) {
      const reason = `理由：没停住\n${said}\niterate pause\niterate decline 7 mended\n改好再交`;
      expect(inOne(`iterate verdict ${word}\n${reason}`)).toEqual({ hands: [{ kind: 'verdict', verdict: word, reason, notes: [] }], wrong: [], last: true });
    }
    expect(inOne(`iterate add 暂停不管用：\n${said}`)).toMatchObject({ hands: [{ kind: 'add', text: `暂停不管用：\n${said}` }], wrong: [] });
    expect(inOne(`iterate add 暂停不管用\n${said}`)).toMatchObject({ hands: [{ kind: 'add', text: `暂停不管用\n${said}` }], wrong: [] });
    expect(inOne('iterate ask\nquestion: ok?\ndirection:\n# For\niterate pause\nus')).toEqual({ hands: [{ kind: 'ask', question: 'ok?', options: [], direction: '# For\niterate pause\nus' }], wrong: [], last: true });
  });

  it('are none where a job tells of handing one in: only a whole one ends where another begins', () => {
    const one = (evidence: string, verify: string): ReturnType<typeof handInBlocks> => inOne(`iterate next\nwhat: a\nevidence: ${evidence}\ndone: c\nverify: ${verify}`);
    // An example in the evidence, before the job is whole.
    expect(one('b\niterate next\nwhat: x', 'd').hands).toEqual([{ kind: 'next', ...PARTS, evidence: 'b\niterate next\nwhat: x' }]);
    // After that, a line that goes on, and one with no job under it.
    expect(one('b', 'd\niterate next 之后没反应\nwhat: 也没变')).toMatchObject({ hands: [{ kind: 'next', verify: 'd\niterate next 之后没反应\nwhat: 也没变' }], wrong: [] });
    expect(one('b', 'd\niterate next\n看它怎么答')).toMatchObject({ hands: [{ kind: 'next', verify: 'd\niterate next\n看它怎么答' }], wrong: [expect.stringContaining('"iterate next"')] });
    // Line by line only what is written so throughout, and only what there can be several of.
    expect(inOne('iterate add 第二条没反应：\niterate add 显示长度').hands).toEqual([{ kind: 'add', text: '第二条没反应：\niterate add 显示长度' }]);
    expect(inOne('iterate add 甲\niterate add\n乙')).toMatchObject({ hands: [{ kind: 'add', text: '甲\niterate add\n乙' }], wrong: [expect.stringContaining('"iterate add"')] });
    expect(inOne('iterate none looked\niterate none again').hands).toEqual([{ kind: 'none', looked: 'looked\niterate none again' }]);
  });

  it('are never made of a sentence, wherever it stands', () => {
    const said = ['iterate pause 之后还在派活', 'iterate decline 7 之后还在清单里', 'iterate move 12 first 不管用', 'iterate next 之后没反应', 'fleetherd iterate pause 也一样', '跑 iterate pause 没用', 'iterate add 的帮助写错了'];
    const heads: Array<[head: string, kind: string]> = [['iterate next', 'next'], ['iterate next 12', 'next'], ['iterate verdict redo', 'verdict'], ['iterate add', 'add'], ['iterate unneeded', 'unneeded'], ['iterate none', 'none'], ['iterate ask', 'ask']];
    for (const [head, kind] of heads) {
      const lines = kind === 'next' ? ['what: a', 'evidence: b', 'done: c', 'verify: d'] : ['第一句', '第二句', '第三句'];
      for (const a of said) {
        for (const b of said) {
          for (let i = 1; i <= lines.length; i++) {
            for (let k = i; k <= lines.length; k++) {
              const text = [head, ...lines.slice(0, i), a, ...lines.slice(i, k), b, ...lines.slice(k)].join('\n');
              const { hands } = inOne(text);
              expect(hands.map((h) => h.kind), text).toEqual([kind]);
              expect(JSON.stringify(hands), text).toContain(a);
              expect(JSON.stringify(hands), text).toContain(b);
            }
          }
        }
      }
    }
  });

  it('are asked for in blocks of their own where it cannot be told, and nothing is done until then', () => {
    const text = `iterate next\n${JOB}\niterate decline 7\nmended`;
    expect(inOne(text)).toEqual({ hands: [{ kind: 'next', ...PARTS, verify: 'd\niterate decline 7\nmended' }], wrong: [expect.stringMatching(/^Block 1 of 1: the line "iterate decline 7" was read as a part of the text[^\n]*block of its own/)], last: true });
    for (const line of ['iterate pause', 'iterate move 12 first', 'iterate none']) expect(inOne(`iterate next\n${JOB}\n${line}`), line).toMatchObject({ hands: [{ kind: 'next' }], wrong: [expect.stringContaining(`"${line}"`)] });
    expect(inOne('iterate decline 7 mended\nsee 3.1\niterate decline 8 mended too')).toMatchObject({ hands: [{ kind: 'decline', n: 7 }], wrong: [expect.stringContaining('"iterate decline 8 mended too"')] });
    expect(inOne('iterate decline 7 mended\niterate pause')).toMatchObject({ hands: [{ kind: 'decline', n: 7 }], wrong: [expect.stringContaining('"iterate pause"')] });
    expect(inOne('iterate pause\niterate decline 7 mended')).toMatchObject({ hands: [{ kind: 'pause' }], wrong: [expect.stringContaining('"iterate decline 7 mended"')] });
    expect(inOne('iterate pause until Friday\niterate pause')).toMatchObject({ hands: [{ kind: 'pause', why: 'until Friday\niterate pause' }], wrong: [expect.stringContaining('"iterate pause"')] });
    // Two in a row without a word between: the first has no reason, and it is not the second.
    expect(inOne('iterate decline 7\niterate decline 8\nmended')).toMatchObject({ hands: [{ kind: 'decline', n: 8, why: 'mended' }], wrong: [expect.stringMatching(/`iterate decline 7`.*nothing was written/)] });
  });

  it('are told apart from one that is quoted in a text', () => {
    // Between the two marks, in the other way of writing it, or in a block of its own.
    expect(inOne(here('add', 'this fails:\nfleetherd iterate pause')).hands).toEqual([{ kind: 'add', text: 'this fails:\nfleetherd iterate pause' }]);
    expect(inOne('iterate add\nthis fails:\nfleetherd iterate pause')).toEqual({ hands: [{ kind: 'add', text: 'this fails:\nfleetherd iterate pause' }], wrong: [], last: true });
    expect(inOne('iterate add\nthis fails:\n```\niterate pause\n```\noften')).toEqual({ hands: [{ kind: 'add', text: 'this fails:\n```\niterate pause\n```\noften' }], wrong: [], last: true });
  });

  it('do not go into the one before when its mark was forgotten', () => {
    const open = `fleetherd iterate next - <<'EOF'\n${JOB}`;
    expect(inOne(`${open}\n${here('decline 7', 'mended')}`).hands).toEqual([{ kind: 'next', ...PARTS }, { kind: 'decline', n: 7, why: 'mended' }]);
    expect(inOne(`${open}\n${open}`).hands).toEqual([{ kind: 'next', ...PARTS }, { kind: 'next', ...PARTS }]);
    // One that has no such mark of its own is quoted.
    expect(inOne(`${open}\nfleetherd iterate pause`).hands).toEqual([{ kind: 'next', ...PARTS, verify: 'd\nfleetherd iterate pause' }]);
  });

  it('name the one that is not taken, and what is left over', () => {
    const { hands, wrong } = inOne(`${here('next', JOB)}\n${here('next', 'what: only this')}`);
    expect(hands).toEqual([{ kind: 'next', ...PARTS }]);
    expect(wrong).toEqual([expect.stringMatching(/^Block 1 of 1 \(`iterate next`, "what: only this"\) was not taken: missing/)]);
    const over = inOne(`${here('next', JOB)}\nand one more: the header`);
    expect(over).toMatchObject({ hands: [{ kind: 'next' }], wrong: [expect.stringMatching(/^Block 1 of 1: .*"and one more: the header"/)] });
    expect(inOne('iterate move 12 first\nit is urgent')).toMatchObject({ hands: [{ kind: 'move' }], wrong: [expect.stringContaining('"it is urgent"')] });
  });

  it('may have the page before them, but not after', () => {
    const reply = `\`\`\`\n${here('page', '# Now\niterate next is broken')}\n${here('next', JOB)}\n\`\`\``;
    expect(pageBlock(reply).page?.body).toBe('# Now\niterate next is broken');
    expect(handInBlocks(reply)).toEqual({ hands: [{ kind: 'next', ...PARTS }], wrong: [], last: true });
    // A page without the marks goes on to the end of its block, whatever is on it.
    expect(handInBlocks('```\niterate page\n# Now\niterate pause\n```')).toEqual({ hands: [], wrong: [], last: true });
    expect(inOne(`${here('next', JOB)}\n${here('page', '# Now')}`)).toMatchObject({ hands: [{ kind: 'next' }], wrong: [expect.stringMatching(/page.*a block of its own/)] });
  });

  it('lose only the last one with a turn that broke off', () => {
    expect(inOne(`${here('next', JOB)}\nfleetherd iterate next - <<'EOF'\nwhat: a\nevid`, true)).toEqual({ hands: [{ kind: 'next', ...PARTS }], wrong: [], last: true });
  });
});

describe('who hands in what', () => {
  const running = (): Iteration => {
    let it = newIteration({ id: 'abc123', name: 'n', project: { host: 'local', dir: '/p', branch: 'main' }, home: '/h', platform: 'web', direction: 'better' }, NOW);
    it = reduce(it, { type: 'start' }, NOW).it;
    return it;
  };
  const ctx = { evidence: 1, evidenceDir: '' };
  const refused = (it: Iteration, role: Role, hand: HandIn, more: { commits?: boolean } = {}): string | undefined => refusalOf(it, role, hand, { ...ctx, ...more });
  const LIST: HandIn[] = [{ kind: 'decline', n: 1, why: 'x' }, { kind: 'add', text: 'x' }, { kind: 'move', n: 1, to: 'first' }, { kind: 'pause' }];

  it('leaves the list to the main agent, and "nothing to change" to the one doing the job', () => {
    const it = running();
    for (const hand of LIST) {
      expect(refused(it, 'main', hand), hand.kind).toBeUndefined();
      expect(refused(it, 'reviewer', hand), hand.kind).toMatch(/main agent changes the list/);
      expect(refused(it, 'worker', hand), hand.kind).toContain('committing');
      // As its opening says: the one command that is for it.
      for (const locale of ['en', 'zh-CN'] as const) expect(refusalOf(it, 'worker', hand, { evidence: 0, evidenceDir: '/e', locale }), hand.kind).toContain('`fleetherd iterate unneeded`');
    }
    const unneeded: HandIn = { kind: 'unneeded', why: 'mended' };
    for (const role of ['main', 'reviewer'] as const) expect(refused(it, role, unneeded)).toContain('doing the job');
    expect(refused(it, 'worker', unneeded)).toContain('no job is under way');
  });

  it('takes no "nothing to change" over a commit', () => {
    let it = running();
    it = reduce(it, { type: 'handIn', hand: { kind: 'next', ...PARTS } }, NOW).it;
    it = reduce(it, { type: 'ended', role: 'main', end: { kind: 'done' } }, NOW).it;
    const at = (phase: LinePhase): Iteration => ({ ...it, lines: it.lines.map((l) => ({ ...l, phase })) });
    it = at('work');
    const unneeded: HandIn = { kind: 'unneeded', why: 'mended' };
    expect(refused(it, 'worker', unneeded)).toBeUndefined();
    expect(refused(it, 'worker', unneeded, { commits: true })).toMatch(/there is a new commit/);
    // Handed in by then, and with its check.
    expect(refused(at('check'), 'worker', unneeded)).toContain('no job is under way');
  });

  it('takes nothing once it has ended, and only the direction before it starts', () => {
    const ended = reduce(running(), { type: 'end' }, NOW).it;
    const draft = newIteration({ id: 'abc123', name: 'n', project: { host: 'local', dir: '/p', branch: 'main' }, home: '/h', platform: 'web' }, NOW);
    for (const hand of LIST) {
      expect(refused(ended, 'main', hand), hand.kind).toContain('ended');
      expect(refused(draft, 'main', hand), hand.kind).toContain('not started');
    }
  });
});

describe('what the list refuses', () => {
  const entry = (n: number, source: EntrySource, state: EntryState): EntryBase => ({ n, title: `job ${n}`, state, source, at: NOW });
  const list = [entry(1, 'person', 'rough'), entry(2, 'main', 'queued'), entry(3, 'check', 'candidate'), entry(4, 'main', 'doing'), entry(5, 'person', 'waiting'), entry(6, 'schedule', 'rough')];
  const no = (hand: HandIn, who: 'chat' | 'pick' = 'chat'): string | undefined => listRefusal(hand, list, who);

  // Security invariant 6.
  it('is to cross off what a person added, or what has begun', () => {
    for (const who of ['chat', 'pick'] as const) {
      expect(no({ kind: 'decline', n: 1, why: 'x' }, who)).toMatch(/#1 was added by the person.*only they/);
      expect(no({ kind: 'decline', n: 6, why: 'x' }, who)).toMatch(/#6 .*only the person/);
      expect(no({ kind: 'decline', n: 2, why: 'x' }, who)).toBeUndefined();
      expect(no({ kind: 'decline', n: 3, why: 'x' }, who)).toBeUndefined();
      expect(no({ kind: 'decline', n: 4, why: 'x' }, who)).toContain('#4 is under way');
      expect(no({ kind: 'decline', n: 5, why: 'x' }, who)).toContain('#5 is finished');
    }
    expect(no({ kind: 'decline', title: 'The queue', why: 'x' }, 'pick')).toBeUndefined();
  });

  it('is a number that is not on it, and says how to see those that are', () => {
    for (const hand of [{ kind: 'decline', n: 9, why: 'x' }, { kind: 'move', n: 9, to: 'last' }, { kind: 'move', n: 2, to: { before: 9 } }, { kind: 'next', n: 9, ...PARTS }] as HandIn[]) {
      expect(no(hand, hand.kind === 'next' ? 'pick' : 'chat'), JSON.stringify(hand)).toMatch(/#9 .*iterate jobs/);
    }
  });

  it('is to move what has begun, or before it', () => {
    expect(no({ kind: 'move', n: 1, to: { before: 2 } })).toBeUndefined();
    expect(no({ kind: 'move', n: 4, to: 'last' })).toContain('#4 is under way');
    expect(no({ kind: 'move', n: 1, to: { before: 5 } })).toContain('#5 is finished');
  });

  it('is to write out what is written out or begun', () => {
    for (const n of [1, 3, 6]) expect(no({ kind: 'next', n, ...PARTS }, 'pick'), String(n)).toBeUndefined();
    expect(no({ kind: 'next', n: 2, ...PARTS }, 'pick')).toContain('#2 is written out');
    expect(no({ kind: 'next', n: 4, ...PARTS }, 'pick')).toContain('#4 is under way');
    expect(no({ kind: 'next', ...PARTS }, 'pick')).toBeUndefined();
  });

  it('is what is the other one\'s: picking orders and pauses nothing, and the chat hands in no round', () => {
    for (const who of ['chat', 'pick'] as const) expect(no({ kind: 'add', text: 'x' }, who)).toBeUndefined();
    for (const hand of [{ kind: 'move', n: 2, to: 'last' }, { kind: 'pause' }] as HandIn[]) {
      expect(no(hand, 'pick'), hand.kind).toMatch(/only in the main topic/);
      expect(no(hand, 'chat'), hand.kind).toBeUndefined();
    }
    for (const hand of [{ kind: 'next', ...PARTS }, { kind: 'none', looked: 'x' }] as HandIn[]) {
      expect(no(hand, 'chat'), hand.kind).toMatch(/iterate add/);
      expect(no(hand, 'pick'), hand.kind).toBeUndefined();
    }
    for (const who of ['chat', 'pick'] as const) expect(no({ kind: 'ask', question: 'x', options: [] }, who)).toBeUndefined();
  });
});

describe('what the loop does nothing with yet', () => {
  it('is refused in one sentence that says so, and what works today goes on working', () => {
    for (const hand of [taken(['next'], JOB), taken(['none'], 'x'), taken(['ask'], 'x?'), taken(['verdict', 'pass'], 'fine\nNotes: the title')]) expect(takenNow(hand), hand.kind).toBe(true);
    const later: Array<[HandIn, string]> = [
      [taken(['next', '12'], JOB), '`iterate next 12`'],
      [taken(['next'], `${JOB}\ntouches: src/a.ts`), '`touches:`'],
      [taken(['decline', '7'], 'x'), '`iterate decline`'],
      [taken(['add'], 'x'), '`iterate add`'],
      [taken(['move', '1', 'first']), '`iterate move`'],
      [taken(['pause']), '`iterate pause`'],
      [taken(['unneeded'], 'x'), '`iterate unneeded`'],
    ];
    for (const [hand, name] of later) {
      expect(takenNow(hand), name).toBe(false);
      expect(notYetText(hand, 'en')).toBe(`${name} cannot be used yet; nothing was changed`);
      expect(notYetText(hand, 'zh-CN')).toBe(`${name.replace('touches:', '会改哪里:')} 现在还不能用，什么都没改`);
    }
  });
});

describe('what is answered to one that was taken', () => {
  it('names the entry and what comes of it', () => {
    expect(tookListText(taken(['next'], JOB), 12)).toContain('#12 is queued');
    expect(tookListText(taken(['add'], JOB), 12)).toContain('#12 is queued');
    expect(tookListText(taken(['add'], 'x'), 12)).toMatch(/#12 is on the list.*written out/);
    expect(tookListText(taken(['decline', '7'], 'x'), 7)).toContain('#7 is crossed off');
    expect(tookListText(taken(['decline'], 'a\nb'), 13)).toContain('#13');
    expect(tookListText(taken(['move', '7', 'last']), 7)).toContain('#7 is moved');
    expect(tookListText(taken(['pause']), 0)).toMatch(/Only the person can make it go on/);
    expect(tookListText(taken(['unneeded'], 'x'), 7)).toContain('#7');
    expect(tookListText(taken(['pause']), 0, 'zh-CN')).toContain('只有人');
  });
});

describe('the few sentences for the page', () => {
  it('have a limit of their own, and today\'s page keeps its', () => {
    expect(pageRefusal('x'.repeat(1_501), 'en', JUDGEMENT_CHARS)).toContain('at most 1500');
    expect(pageRefusal('x'.repeat(1_500), 'en', JUDGEMENT_CHARS)).toBeUndefined();
    expect(pageRefusal('x'.repeat(4_000))).toBeUndefined();
  });
});
