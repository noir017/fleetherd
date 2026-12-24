import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import { removeDir, useTempDirs } from './temp-dir.test-helpers.js';

const tmp = useTempDirs();

it('a temporary directory goes though another process is still writing into it', async () => {
  const dir = tmp();
  const inside = path.join(dir, 'a');
  fs.mkdirSync(inside);
  // Enough of them that the writer adds more while they are deleted.
  for (let i = 0; i < 1_500; i++) fs.writeFileSync(path.join(inside, `f${i}`), '');
  const writes = `const fs = require('node:fs'); const end = Date.now() + 400; console.log('up');
    try { for (let i = 0; Date.now() < end; i++) fs.writeFileSync(process.argv[1] + '/w' + i, ''); } catch {}`;
  const writer = spawn(process.execPath, ['-e', writes, inside], { stdio: ['ignore', 'pipe', 'ignore'] });
  const over = once(writer, 'exit');
  await once(writer.stdout, 'data');
  removeDir(dir);
  await over;
  expect(fs.existsSync(dir)).toBe(false);
});
