import { describe, expect, it } from 'vitest';

import { projectPath } from './project-path.js';

describe('projectPath', () => {
  it.each([
    ['src/lab', 'src/lab'],
    [' ./src//lab/ ', 'src/lab'],
    ['app/[id]/page.ts', 'app/[id]/page.ts'],
    ['研究/日志.md', '研究/日志.md'],
  ])('takes %j for %s', (text, at) => expect(projectPath(text)).toBe(at));

  it.each(['', ' ', '.', './', '/', '/src', '~/src', '..', '../other', 'src/../..', 'src/./a', 'src/*', 'src/a?.ts', 'src\\a', 'a\nb'])('refuses %j', (text) =>
    expect(projectPath(text)).toBeUndefined()
  );
});
