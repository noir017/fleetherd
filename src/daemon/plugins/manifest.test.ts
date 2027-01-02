import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { loadSinglePlugin } from '../../platform/webui/plugins/loader.js';
import {
  GATEWAY_PLUGIN_MANIFEST_FILENAME,
  parseGatewayPluginManifest,
  parseGatewayVersionRange,
  satisfiesGatewayVersionRange,
  validateGatewayPluginDir,
  validateGatewayPluginDirs,
} from './manifest.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '../../..');

const tmpDirs: string[] = [];

function mkTmpDir(prefix = 'fleetherd-gw-plugin-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function writeFile(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

function makePluginDir(
  manifest: Record<string, unknown>,
  entryRelPath = 'dist/index.mjs',
  entryContent = '// entry\n'
): string {
  const dir = mkTmpDir();
  writeFile(path.join(dir, GATEWAY_PLUGIN_MANIFEST_FILENAME), JSON.stringify(manifest, null, 2));
  if (entryRelPath) {
    writeFile(path.join(dir, ...entryRelPath.split('/')), entryContent);
  }
  return dir;
}

function minimalManifest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'sample-plugin',
    name: 'Sample Plugin',
    version: '1.0.0',
    apiVersion: 1,
    entry: {
      runtime: 'node',
      path: 'dist/index.mjs',
    },
    ...overrides,
  };
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('gateway version range matching', () => {
  it('parses and evaluates >=, <, and ^ comparators', () => {
    expect(parseGatewayVersionRange('>=4.1.0 <5.0.0')).toHaveLength(2);
    expect(satisfiesGatewayVersionRange('4.1.0', '>=4.1.0 <5.0.0')).toBe(true);
    expect(satisfiesGatewayVersionRange('4.9.9', '>=4.1.0 <5.0.0')).toBe(true);
    expect(satisfiesGatewayVersionRange('4.0.9', '>=4.1.0 <5.0.0')).toBe(false);
    expect(satisfiesGatewayVersionRange('5.0.0', '>=4.1.0 <5.0.0')).toBe(false);
    expect(satisfiesGatewayVersionRange('4.1.0-rc.1', '>=4.1.0 <5.0.0')).toBe(false);

    expect(satisfiesGatewayVersionRange('4.1.0', '^4.1.0')).toBe(true);
    expect(satisfiesGatewayVersionRange('4.9.0', '^4.1.0')).toBe(true);
    expect(satisfiesGatewayVersionRange('5.0.0', '^4.1.0')).toBe(false);
    expect(satisfiesGatewayVersionRange('0.2.5', '^0.2.3')).toBe(true);
    expect(satisfiesGatewayVersionRange('0.3.0', '^0.2.3')).toBe(false);
    expect(satisfiesGatewayVersionRange('0.0.3', '^0.0.3')).toBe(true);
    expect(satisfiesGatewayVersionRange('0.0.4', '^0.0.3')).toBe(false);
  });

  it('rejects unsupported operators and incomplete versions', () => {
    for (const bad of ['', '   ', 'banana', '4.1.0', '~4.1.0', '<=5.0.0', '>4.0.0', '>=4.1', '^4', '>=v4.1.0', '>=4.1.0 || >=5.0.0', '>=4.1.0-alpha.1']) {
      expect(parseGatewayVersionRange(bad), bad).toBeUndefined();
    }
  });
});

describe('parseGatewayPluginManifest', () => {
  it('accepts minimal and full manifests', () => {
    const minimal = parseGatewayPluginManifest(minimalManifest());
    expect(minimal.ok).toBe(true);

    const full = parseGatewayPluginManifest({
      id: 'full-plugin',
      name: 'Full Plugin',
      version: '2.3.4-beta.1+build.5',
      apiVersion: 1,
      engines: { fleetherd: '>=4.1.0 <5.0.0' },
      entry: { runtime: 'exec', path: 'bin/plugin', args: ['--stdio', '--verbose'] },
      activation: ['onStartup'],
      capabilities: {
        required: ['events.subscribe', 'unknown.future-cap.v2'],
        optional: ['commands.register'],
      },
      contributes: {
        settings: [
          { key: 'mode', title: 'Mode', type: 'string', default: 'fast', enum: ['fast', 'safe'] },
          { key: 'ratio', title: 'Ratio', type: 'number', default: 0.5, min: 0, max: 1 },
          { key: 'retries', title: 'Retries', type: 'integer', default: 3, min: 0, max: 10 },
          { key: 'token', title: 'Token', type: 'string', secret: true },
          { key: 'enabled', title: 'Enabled', type: 'boolean', default: true },
        ],
        commands: [{ id: 'brief.now', title: 'Brief Now', description: 'Run immediately' }],
      },
    });
    expect(full.ok).toBe(true);
  });

  it('takes a side view, shown only by an activity entry', () => {
    const views = [
      { id: 'list', title: 'List', place: 'side' },
      { id: 'page', title: 'Page', place: 'page' },
    ];
    const ok = parseGatewayPluginManifest(
      minimalManifest({
        contributes: { views, entries: [{ id: 'nav', where: 'activity', title: 'Nav', icon: 'iterate', show: 'always', view: 'list' }] },
      })
    );
    expect(ok.ok).toBe(true);
    const bad = parseGatewayPluginManifest(
      minimalManifest({
        contributes: { views, entries: [{ id: 'nav', where: 'topic-tool', title: 'Nav', icon: 'iterate', show: 'always', view: 'list' }] },
      })
    );
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error).toContain('only an "activity" entry');
  });

  it('rejects unknown fields at root and nested levels', () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ ...minimalManifest(), extra: 1 }, 'extra'],
      [{ ...minimalManifest(), engines: { fleetherd: '^4.1.0', extra: 'x' } }, 'engines'],
      [{ ...minimalManifest(), entry: { runtime: 'node', path: 'dist/index.mjs', shell: true } }, 'entry'],
      [{ ...minimalManifest(), capabilities: { required: ['a.b'], extra: [] } }, 'capabilities'],
      [{ ...minimalManifest(), contributes: { menus: [] } }, 'contributes'],
      [
        {
          ...minimalManifest(),
          contributes: { settings: [{ key: 'flag', title: 'Flag', type: 'boolean', min: 0 }] },
        },
        'contributes.settings',
      ],
      [
        {
          ...minimalManifest(),
          contributes: { commands: [{ id: 'run', title: 'Run', shortcut: 'cmd+k' }] },
        },
        'contributes.commands',
      ],
    ];
    for (const [raw, expectedHint] of cases) {
      const res = parseGatewayPluginManifest(raw);
      expect(res.ok, expectedHint).toBe(false);
      if (!res.ok) expect(res.error).toContain(expectedHint);
    }
  });

  it('rejects invalid id, reserved id, apiVersion, version, and gateway range', () => {
    const invalidId = parseGatewayPluginManifest(minimalManifest({ id: 'Bad_ID' }));
    expect(invalidId.ok).toBe(false);
    if (!invalidId.ok) expect(invalidId.error).toContain('id');

    const reservedId = parseGatewayPluginManifest(minimalManifest({ id: 'settings' }));
    expect(reservedId.ok).toBe(false);
    if (!reservedId.ok) expect(reservedId.error).toContain('id');

    for (const badApi of [0, 2, -1, 1.5, '1']) {
      const res = parseGatewayPluginManifest(minimalManifest({ apiVersion: badApi }));
      expect(res.ok, String(badApi)).toBe(false);
      if (!res.ok) expect(res.error).toContain('apiVersion');
    }

    for (const badVer of ['not-a-version', '1.0', 'v1.0.0', '01.0.0']) {
      const res = parseGatewayPluginManifest(minimalManifest({ version: badVer }));
      expect(res.ok, badVer).toBe(false);
      if (!res.ok) expect(res.error).toContain('version');
    }

    const badRange = parseGatewayPluginManifest(minimalManifest({ engines: { fleetherd: 'banana' } }));
    expect(badRange.ok).toBe(false);
    if (!badRange.ok) expect(badRange.error).toContain('engines.fleetherd');
  });

  it('validates capability syntax, duplicates, and overlap, while allowing unknown valid names', () => {
    const unknownValid = parseGatewayPluginManifest(
      minimalManifest({ capabilities: { required: ['vendor.experimental-v2.sync'] } })
    );
    expect(unknownValid.ok).toBe(true);

    for (const badCap of ['Events.Sub', '1cap', 'a..b', 'a.', '.a', 'a_b', 'a b']) {
      const res = parseGatewayPluginManifest(minimalManifest({ capabilities: { required: [badCap] } }));
      expect(res.ok, badCap).toBe(false);
      if (!res.ok) expect(res.error).toContain('capabilities.required');
    }

    const dupReq = parseGatewayPluginManifest(
      minimalManifest({ capabilities: { required: ['events.sub', 'events.sub'] } })
    );
    expect(dupReq.ok).toBe(false);
    if (!dupReq.ok) expect(dupReq.error).toContain('capabilities.required');

    const dupOpt = parseGatewayPluginManifest(
      minimalManifest({ capabilities: { optional: ['events.sub', 'events.sub'] } })
    );
    expect(dupOpt.ok).toBe(false);
    if (!dupOpt.ok) expect(dupOpt.error).toContain('capabilities.optional');

    const overlap = parseGatewayPluginManifest(
      minimalManifest({ capabilities: { required: ['events.sub'], optional: ['events.sub'] } })
    );
    expect(overlap.ok).toBe(false);
    if (!overlap.ok) expect(overlap.error).toContain('capabilities.optional');
  });

  it('validates declarative setting defaults against declared types and ranges', () => {
    const badSettings: Array<Record<string, unknown>> = [
      { key: 'mode', title: 'Mode', type: 'string', default: 'invalid', enum: ['a', 'b'] },
      { key: 'mode', title: 'Mode', type: 'string', default: 123 },
      { key: 'n', title: 'N', type: 'number', default: -1, min: 0, max: 10 },
      { key: 'n', title: 'N', type: 'number', default: 11, min: 0, max: 10 },
      { key: 'n', title: 'N', type: 'number', default: 5, enum: [1, 2, 3] },
      { key: 'n', title: 'N', type: 'number', min: 10, max: 5 },
      { key: 'i', title: 'I', type: 'integer', default: 1.5 },
      { key: 'b', title: 'B', type: 'boolean', default: 'true' },
    ];
    for (const setting of badSettings) {
      const res = parseGatewayPluginManifest(minimalManifest({ contributes: { settings: [setting] } }));
      expect(res.ok, JSON.stringify(setting)).toBe(false);
      if (!res.ok) expect(res.error).toContain('contributes.settings');
    }

    const dupKey = parseGatewayPluginManifest(
      minimalManifest({
        contributes: {
          settings: [
            { key: 'dup', title: 'A', type: 'boolean' },
            { key: 'dup', title: 'B', type: 'boolean' },
          ],
        },
      })
    );
    expect(dupKey.ok).toBe(false);
    if (!dupKey.ok) expect(dupKey.error).toContain('contributes.settings');
  });

  it('validates optional setting group (1..40 chars) and keeps manifests without group valid', () => {
    const withGroup = parseGatewayPluginManifest(
      minimalManifest({
        contributes: {
          settings: [
            { key: 'a', title: 'A', type: 'boolean', group: '巡检与通知' },
            { key: 'b', title: 'B', type: 'string', group: '在线与值班' },
            { key: 'c', title: 'C', type: 'integer', default: 1 },
          ],
        },
      })
    );
    expect(withGroup.ok).toBe(true);

    const emptyGroup = parseGatewayPluginManifest(
      minimalManifest({
        contributes: {
          settings: [{ key: 'a', title: 'A', type: 'string', group: '   ' }],
        },
      })
    );
    expect(emptyGroup.ok).toBe(false);
    if (!emptyGroup.ok) expect(emptyGroup.error).toContain('group');

    const longGroup = parseGatewayPluginManifest(
      minimalManifest({
        contributes: {
          settings: [{ key: 'a', title: 'A', type: 'string', group: 'x'.repeat(41) }],
        },
      })
    );
    expect(longGroup.ok).toBe(false);
    if (!longGroup.ok) expect(longGroup.error).toContain('group');
  });

  it('validates optional services provides/uses, rejects duplicates and invalid IDs/versions, and keeps old manifests valid', () => {
    expect(parseGatewayPluginManifest(minimalManifest()).ok).toBe(true);

    const valid = parseGatewayPluginManifest(
      minimalManifest({
        services: {
          provides: [
            {
              id: 'notes.store',
              version: '1.2.0',
              title: 'Notes Store',
              actions: [
                { id: 'get', title: 'Get Note', effect: false },
                { id: 'put', title: 'Save Note', effect: true },
              ],
              events: [{ id: 'changed', title: 'Note Changed' }],
            },
          ],
          uses: [
            {
              id: 'search.index',
              version: '^1.0.0',
              optional: true,
              actions: ['query'],
              events: ['reindexed'],
            },
          ],
        },
      })
    );
    expect(valid.ok).toBe(true);

    for (const badId of ['Notes.Store', 'notes store', '1notes.store', 'notes..store', 'notes_store']) {
      const res = parseGatewayPluginManifest(
        minimalManifest({
          services: {
            provides: [{ id: badId, version: '1.0.0', title: 'Bad' }],
          },
        })
      );
      expect(res.ok, badId).toBe(false);
    }

    // Duplicate service id in provides
    const dupProvide = parseGatewayPluginManifest(
      minimalManifest({
        services: {
          provides: [
            { id: 'notes.store', version: '1.0.0', title: 'A' },
            { id: 'notes.store', version: '2.0.0', title: 'B' },
          ],
        },
      })
    );
    expect(dupProvide.ok).toBe(false);

    // Duplicate action id and event id
    const dupAction = parseGatewayPluginManifest(
      minimalManifest({
        services: {
          provides: [
            {
              id: 'notes.store',
              version: '1.0.0',
              title: 'A',
              actions: [
                { id: 'get', title: 'Get 1', effect: false },
                { id: 'get', title: 'Get 2', effect: false },
              ],
            },
          ],
        },
      })
    );
    expect(dupAction.ok).toBe(false);

    const dupEvent = parseGatewayPluginManifest(
      minimalManifest({
        services: {
          provides: [
            {
              id: 'notes.store',
              version: '1.0.0',
              title: 'A',
              events: [
                { id: 'changed', title: 'C1' },
                { id: 'changed', title: 'C2' },
              ],
            },
          ],
        },
      })
    );
    expect(dupEvent.ok).toBe(false);

    // Duplicate service id in uses and bad SemVer range
    const dupUse = parseGatewayPluginManifest(
      minimalManifest({
        services: {
          uses: [
            { id: 'notes.store', version: '^1.0.0' },
            { id: 'notes.store', version: '^1.2.0' },
          ],
        },
      })
    );
    expect(dupUse.ok).toBe(false);

    const badRange = parseGatewayPluginManifest(
      minimalManifest({
        services: {
          uses: [{ id: 'notes.store', version: '1.0.0' }],
        },
      })
    );
    expect(badRange.ok).toBe(false);

    // Unknown key in services rejected
    const extraKey = parseGatewayPluginManifest(
      minimalManifest({
        services: { provides: [], extra: true },
      })
    );
    expect(extraKey.ok).toBe(false);
  });

  it('accepts valid list settings and rejects nested lists or invalid keyField declarations', () => {
    const valid = parseGatewayPluginManifest(
      minimalManifest({
        contributes: {
          settings: [
            {
              key: 'connections',
              title: 'Connections',
              type: 'list',
              itemTitle: 'Connection',
              keyField: 'name',
              fields: [
                { key: 'name', title: 'Alias', type: 'string', required: true },
                { key: 'url', title: 'URL', type: 'string', required: true },
                { key: 'host', title: 'Host', type: 'host' },
                { key: 'auth', title: 'Auth', type: 'string', secret: true },
                { key: 'retries', title: 'Retries', type: 'integer', default: 2, min: 0, max: 10 },
                { key: 'weight', title: 'Weight', type: 'number', default: 1.5, min: 0.5, max: 5 },
                { key: 'enabled', title: 'Enabled', type: 'boolean', default: true },
              ],
            },
          ],
        },
      })
    );
    expect(valid.ok).toBe(true);

    const nestedList = parseGatewayPluginManifest(
      minimalManifest({
        contributes: {
          settings: [
            {
              key: 'outer',
              title: 'Outer',
              type: 'list',
              itemTitle: 'Item',
              keyField: 'name',
              fields: [
                { key: 'name', title: 'Name', type: 'string', required: true },
                {
                  key: 'inner',
                  title: 'Inner',
                  type: 'list',
                  itemTitle: 'Sub',
                  keyField: 'id',
                  fields: [{ key: 'id', title: 'ID', type: 'string', required: true }],
                },
              ],
            },
          ],
        },
      })
    );
    expect(nestedList.ok).toBe(false);

    const missingKeyField = parseGatewayPluginManifest(
      minimalManifest({
        contributes: {
          settings: [
            {
              key: 'connections',
              title: 'Connections',
              type: 'list',
              itemTitle: 'Connection',
              keyField: 'missing',
              fields: [{ key: 'name', title: 'Alias', type: 'string', required: true }],
            },
          ],
        },
      })
    );
    expect(missingKeyField.ok).toBe(false);

    const secretKeyField = parseGatewayPluginManifest(
      minimalManifest({
        contributes: {
          settings: [
            {
              key: 'connections',
              title: 'Connections',
              type: 'list',
              itemTitle: 'Connection',
              keyField: 'name',
              fields: [{ key: 'name', title: 'Alias', type: 'string', secret: true, required: true }],
            },
          ],
        },
      })
    );
    expect(secretKeyField.ok).toBe(false);

    const optionalKeyField = parseGatewayPluginManifest(
      minimalManifest({
        contributes: {
          settings: [
            {
              key: 'connections',
              title: 'Connections',
              type: 'list',
              itemTitle: 'Connection',
              keyField: 'name',
              fields: [{ key: 'name', title: 'Alias', type: 'string', required: false }],
            },
          ],
        },
      })
    );
    expect(optionalKeyField.ok).toBe(false);

    const secretHost = parseGatewayPluginManifest(
      minimalManifest({
        contributes: {
          settings: [
            {
              key: 'connections',
              title: 'Connections',
              type: 'list',
              itemTitle: 'Connection',
              keyField: 'name',
              fields: [
                { key: 'name', title: 'Alias', type: 'string', required: true },
                { key: 'host', title: 'Host', type: 'host', secret: true },
              ],
            },
          ],
        },
      })
    );
    expect(secretHost.ok).toBe(false);
  });
});

describe('validateGatewayPluginDir and validateGatewayPluginDirs', () => {
  it('returns canonical realpaths for minimal and full plugins without executing the entry', () => {
    const marker = path.join(mkTmpDir('marker-'), 'executed.txt');
    const entryCode = `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(marker)}, 'ran');\n`;
    const dir = makePluginDir(minimalManifest(), 'dist/index.mjs', entryCode);
    fs.chmodSync(path.join(dir, 'dist', 'index.mjs'), 0o755);

    const res = validateGatewayPluginDir(dir, '4.1.1');
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.plugin.dir).toBe(fs.realpathSync(dir));
      expect(res.plugin.entryPath).toBe(fs.realpathSync(path.join(dir, 'dist', 'index.mjs')));
    }
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('rejects unsafe entry paths, missing entries, directories as entries, and symlink escapes', () => {
    const outsideDir = mkTmpDir('outside-');
    const outsideFile = path.join(outsideDir, 'escape.mjs');
    writeFile(outsideFile, 'export {};\n');

    for (const badPath of ['../escape.mjs', '/etc/passwd', 'dist\\index.mjs']) {
      const dir = makePluginDir(minimalManifest({ entry: { runtime: 'node', path: badPath } }), '');
      const res = validateGatewayPluginDir(dir, '4.1.1');
      expect(res.ok, badPath).toBe(false);
      if (!res.ok) expect(res.reason).toContain('entry.path');
    }

    // Missing entry file
    const missingDir = makePluginDir(minimalManifest(), '');
    const missingRes = validateGatewayPluginDir(missingDir, '4.1.1');
    expect(missingRes.ok).toBe(false);
    if (!missingRes.ok) expect(missingRes.reason).toContain('entry.path');

    // Entry path is a directory
    const dirEntry = makePluginDir(minimalManifest({ entry: { runtime: 'exec', path: 'bin' } }), '');
    fs.mkdirSync(path.join(dirEntry, 'bin'), { recursive: true });
    const dirEntryRes = validateGatewayPluginDir(dirEntry, '4.1.1');
    expect(dirEntryRes.ok).toBe(false);
    if (!dirEntryRes.ok) expect(dirEntryRes.reason).toContain('entry.path');

    // Entry symlink escaping plugin directory
    const symlinkEntryDir = makePluginDir(minimalManifest({ entry: { runtime: 'node', path: 'link.mjs' } }), '');
    fs.symlinkSync(outsideFile, path.join(symlinkEntryDir, 'link.mjs'));
    const symlinkEntryRes = validateGatewayPluginDir(symlinkEntryDir, '4.1.1');
    expect(symlinkEntryRes.ok).toBe(false);
    if (!symlinkEntryRes.ok) expect(symlinkEntryRes.reason).toContain('entry.path');

    // Manifest file itself is a symlink escaping plugin directory
    const outsideManifest = path.join(outsideDir, GATEWAY_PLUGIN_MANIFEST_FILENAME);
    writeFile(outsideManifest, JSON.stringify(minimalManifest()));
    const symlinkManifestDir = mkTmpDir();
    writeFile(path.join(symlinkManifestDir, 'dist', 'index.mjs'), '// entry\n');
    fs.symlinkSync(outsideManifest, path.join(symlinkManifestDir, GATEWAY_PLUGIN_MANIFEST_FILENAME));
    const symlinkManifestRes = validateGatewayPluginDir(symlinkManifestDir, '4.1.1');
    expect(symlinkManifestRes.ok).toBe(false);
    if (!symlinkManifestRes.ok) expect(symlinkManifestRes.reason).toContain(GATEWAY_PLUGIN_MANIFEST_FILENAME);
  });

  it('rejects incompatible gateway versions with both versions in the reason', () => {
    const dir = makePluginDir(minimalManifest({ engines: { fleetherd: '>=5.0.0 <6.0.0' } }));
    const res = validateGatewayPluginDir(dir, '4.1.1');
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.reason).toContain('engines.fleetherd');
      expect(res.reason).toContain('4.1.1');
      expect(res.reason).toContain('>=5.0.0 <6.0.0');
    }
  });

  it('checks apiVersion then engines.fleetherd before strict unknown-key validation', () => {
    // Newer gateway required + unknown future field -> reports gateway version mismatch, not unrecognized key.
    const newerWithExtra = makePluginDir(
      minimalManifest({
        engines: { fleetherd: '>=5.0.0' },
        services: [{ name: 'future.svc' }],
      })
    );
    const newerRes = validateGatewayPluginDir(newerWithExtra, '4.2.0');
    expect(newerRes.ok).toBe(false);
    if (!newerRes.ok) {
      expect(newerRes.reason).toContain('engines.fleetherd');
      expect(newerRes.reason).toContain('>=5.0.0');
      expect(newerRes.reason).toContain('4.2.0');
      expect(newerRes.reason).not.toContain('services');
      expect(newerRes.pluginId).toBe('sample-plugin');
    }

    // Unsupported apiVersion + engines mismatch + unknown field -> reports apiVersion first.
    const badApi = makePluginDir(
      minimalManifest({
        apiVersion: 2,
        engines: { fleetherd: '>=5.0.0' },
        services: [],
      })
    );
    const badApiRes = validateGatewayPluginDir(badApi, '4.2.0');
    expect(badApiRes.ok).toBe(false);
    if (!badApiRes.ok) {
      expect(badApiRes.reason).toContain('apiVersion');
      expect(badApiRes.reason).not.toContain('services');
    }

    // Malformed engines still reports engines error.
    const badEngines = makePluginDir(
      minimalManifest({
        engines: { fleetherd: 'not-a-range' },
        futureExtension: [],
      })
    );
    const badEnginesRes = validateGatewayPluginDir(badEngines, '4.2.0');
    expect(badEnginesRes.ok).toBe(false);
    if (!badEnginesRes.ok) {
      expect(badEnginesRes.reason).toContain('engines.fleetherd');
    }

    // Satisfied engines + unknown field -> points out the unknown field directly without version hint.
    const compatWithTypo = makePluginDir(
      minimalManifest({
        engines: { fleetherd: '>=4.0.0' },
        bogusField: true,
      })
    );
    const compatRes = validateGatewayPluginDir(compatWithTypo, '4.2.0');
    expect(compatRes.ok).toBe(false);
    if (!compatRes.ok) {
      expect(compatRes.reason).toContain('bogusField');
      expect(compatRes.reason).not.toContain('newer version');
    }

    // No engines + unknown field -> rejected and hints that gateway may be too old.
    const noEnginesWithExtra = makePluginDir(
      minimalManifest({
        futureExtension: [],
      })
    );
    const noEnginesRes = validateGatewayPluginDir(noEnginesWithExtra, '4.2.0');
    expect(noEnginesRes.ok).toBe(false);
    if (!noEnginesRes.ok) {
      expect(noEnginesRes.reason).toContain('futureExtension');
      expect(noEnginesRes.reason).toContain('newer version of fleetherd');
    }
  });

  it('isolates failures and keeps first plugin when duplicate ids appear in a batch', () => {
    const first = makePluginDir(minimalManifest({ id: 'alpha', name: 'Alpha 1' }));
    const duplicate = makePluginDir(minimalManifest({ id: 'alpha', name: 'Alpha 2' }));
    const broken = makePluginDir(minimalManifest({ id: 'broken', apiVersion: 2 }));
    const second = makePluginDir(minimalManifest({ id: 'beta', name: 'Beta' }));

    const results = validateGatewayPluginDirs([first, duplicate, broken, second], '4.1.1');
    expect(results).toHaveLength(4);
    expect(results[0]!.ok).toBe(true);
    expect(results[1]!.ok).toBe(false);
    if (!results[1]!.ok) {
      expect(results[1]!.reason).toContain('alpha');
      expect(results[1]!.reason).toContain('id');
    }
    expect(results[2]!.ok).toBe(false);
    expect(results[3]!.ok).toBe(true);
    if (results[3]!.ok) expect(results[3]!.plugin.id).toBe('beta');
  });

  it('coexists with webui manifest in the same directory and leaves examples/webui-plugin-hello intact', () => {
    const dir = makePluginDir(minimalManifest({ id: 'dual-plugin' }));
    writeFile(
      path.join(dir, 'fleetherd-plugin.json'),
      JSON.stringify({ id: 'dual-plugin', name: 'Dual', version: '1.0.0', client: 'client.mjs' })
    );
    writeFile(path.join(dir, 'client.mjs'), 'export function activate() {}\n');

    expect(validateGatewayPluginDir(dir, '4.1.1').ok).toBe(true);
    expect(loadSinglePlugin({ path: dir }).ok).toBe(true);

    const helloDir = path.join(REPO_ROOT, 'examples', 'webui-plugin-hello');
    expect(loadSinglePlugin({ path: helloDir }).ok).toBe(true);
  });

  it('validates contributes.views schema and duplicate view ids', () => {
    const valid = parseGatewayPluginManifest(
      minimalManifest({
        contributes: {
          views: [
            { id: 'overview', title: 'Overview', place: 'page' },
            { id: 'topic-notes', title: 'Topic Notes', place: 'topic' },
          ],
        },
      })
    );
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.manifest.contributes?.views).toHaveLength(2);
    }

    const dup = parseGatewayPluginManifest(
      minimalManifest({
        contributes: {
          views: [
            { id: 'overview', title: 'Overview', place: 'page' },
            { id: 'overview', title: 'Duplicate', place: 'topic' },
          ],
        },
      })
    );
    expect(dup.ok).toBe(false);

    const badPlace = parseGatewayPluginManifest(
      minimalManifest({
        contributes: {
          views: [{ id: 'overview', title: 'Overview', place: 'sidebar' }],
        },
      })
    );
    expect(badPlace.ok).toBe(false);

    const badId = parseGatewayPluginManifest(
      minimalManifest({
        contributes: {
          views: [{ id: '../escape', title: 'Bad', place: 'page' }],
        },
      })
    );
    expect(badId.ok).toBe(false);

    const withUi = parseGatewayPluginManifest(
      minimalManifest({
        contributes: {
          views: [
            { id: 'v1', title: 'V1', place: 'page', ui: 1 },
            { id: 'v99', title: 'Future', place: 'page', ui: 99 },
          ],
        },
      })
    );
    expect(withUi.ok).toBe(true);
    if (withUi.ok) {
      expect(withUi.manifest.contributes?.views?.[0]?.ui).toBe(1);
      expect(withUi.manifest.contributes?.views?.[1]?.ui).toBe(99);
    }

    for (const badUi of [0, -1, 1.5, '1']) {
      const bad = parseGatewayPluginManifest(
        minimalManifest({
          contributes: {
            views: [{ id: 'bad-ui', title: 'Bad UI', place: 'page', ui: badUi }],
          },
        })
      );
      expect(bad.ok).toBe(false);
    }
  });

  it('accepts valid contributes.topicSection and rejects unknown section names', () => {
    const ok = parseGatewayPluginManifest(
      minimalManifest({
        contributes: {
          topicSection: 'iterate',
        },
      })
    );
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.manifest.contributes?.topicSection).toBe('iterate');
    }

    for (const badSection of ['running', 'idle', 'custom', '', 123]) {
      const bad = parseGatewayPluginManifest(
        minimalManifest({
          contributes: {
            topicSection: badSection,
          },
        })
      );
      expect(bad.ok).toBe(false);
    }
  });
});

describe('gateway plugin documentation examples', () => {
  function extractJsonBlocks(markdown: string): string[] {
    return [...markdown.matchAll(/```json\n([\s\S]*?)\n```/g)].map((m) => m[1]!);
  }

  for (const relPath of ['docs/gateway-plugins.md', 'docs/zh-CN/gateway-plugins.md']) {
    it(`validates every JSON example in ${relPath}`, () => {
      const content = fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
      const blocks = extractJsonBlocks(content);
      expect(blocks.length).toBeGreaterThanOrEqual(2);
      for (const block of blocks) {
        const parsed = parseGatewayPluginManifest(JSON.parse(block));
        expect(parsed.ok, `${relPath}: ${parsed.ok ? '' : parsed.error}`).toBe(true);
      }
    });
  }
});

describe('localized manifest text', () => {
  it('accepts plain strings unchanged and localized objects across all human-facing fields', () => {
    const plain = parseGatewayPluginManifest(
      minimalManifest({
        name: 'Plain Plugin',
        capabilities: { required: ['ui.entries', 'ui.views', 'services.provide'] },
        contributes: {
          entries: [{ id: 'nav', where: 'activity', title: 'Board', icon: 'plug', show: 'always', view: 'board' }],
          views: [{ id: 'board', title: 'Board', place: 'page' }],
          settings: [
            {
              key: 'token',
              type: 'string',
              title: 'API Token',
              description: 'Token for calls',
              group: 'Connection',
            },
          ],
          commands: [{ id: 'sync', title: 'Sync', description: 'Run sync' }],
        },
        services: {
          provides: [
            {
              id: 'demo.api',
              version: '1.0.0',
              title: 'Demo API',
              actions: [{ id: 'job.run', title: 'Run job', effect: true }],
              events: [{ id: 'job.done', title: 'Job done' }],
            },
          ],
        },
      })
    );
    expect(plain.ok, plain.ok ? '' : plain.error).toBe(true);
    if (plain.ok) {
      expect(plain.manifest.name).toBe('Plain Plugin');
      expect(plain.manifest.contributes?.entries?.[0]?.title).toBe('Board');
    }

    const localized = parseGatewayPluginManifest(
      minimalManifest({
        name: { default: 'Demo Plugin', 'zh-CN': '示例插件' },
        capabilities: { required: ['ui.entries', 'ui.views', 'services.provide'] },
        contributes: {
          entries: [
            {
              id: 'nav',
              where: 'activity',
              title: { default: 'Board', 'zh-CN': '看板' },
              icon: 'plug',
              show: 'always',
              view: 'board',
            },
          ],
          views: [{ id: 'board', title: { default: 'Board', 'zh-CN': '看板' }, place: 'page' }],
          settings: [
            {
              key: 'endpoints',
              type: 'list',
              title: { default: 'Endpoints', 'zh-CN': '端点' },
              description: { default: 'Target servers', 'zh-CN': '目标服务器' },
              group: { default: 'Network', 'zh-CN': '网络' },
              itemTitle: { default: 'Endpoint', 'zh-CN': '端点' },
              keyField: 'host',
              fields: [
                {
                  key: 'host',
                  type: 'string',
                  title: { default: 'Host', 'zh-CN': '主机' },
                  description: { default: 'Hostname', 'zh-CN': '主机名' },
                },
              ],
            },
          ],
          commands: [
            {
              id: 'sync',
              title: { default: 'Sync', 'zh-CN': '同步' },
              description: { default: 'Run sync', 'zh-CN': '执行同步' },
            },
          ],
        },
        services: {
          provides: [
            {
              id: 'demo.api',
              version: '1.0.0',
              title: { default: 'Demo API', 'zh-CN': '示例接口' },
              actions: [{ id: 'job.run', title: { default: 'Run job', 'zh-CN': '运行任务' }, effect: true }],
              events: [{ id: 'job.done', title: { default: 'Job done', 'zh-CN': '任务完成' } }],
            },
          ],
        },
      })
    );
    expect(localized.ok, localized.ok ? '' : localized.error).toBe(true);
    if (localized.ok) {
      expect(localized.manifest.name).toEqual({ default: 'Demo Plugin', 'zh-CN': '示例插件' });
      expect(localized.manifest.contributes?.entries?.[0]?.title).toEqual({
        default: 'Board',
        'zh-CN': '看板',
      });
    }
  });

  it('rejects malformed localized text objects and keeps agent-facing text plain strings', () => {
    const badCases: unknown[] = [
      {},
      { 'zh-CN': '缺少默认文案' },
      { default: '' },
      { default: '   ' },
      { default: 'Valid', zh_CN: '非法分隔符' },
      { default: 'Valid', 'bad key': '空格' },
      { default: 'Valid', 'zh-CN': '' },
      { default: 'Valid', 'zh-CN': 123 },
      ['not', 'an', 'object'],
      42,
      JSON.parse('{"default":"Valid","__proto__":"evil"}'),
    ];
    for (const bad of badCases) {
      const res = parseGatewayPluginManifest(minimalManifest({ name: bad }));
      expect(res.ok, `expected rejection for ${JSON.stringify(bad)}`).toBe(false);
    }

    const badAction = parseGatewayPluginManifest(
      minimalManifest({
        capabilities: { required: ['sessions.actions'] },
        contributes: {
          sessionActions: [{ id: 'ping', title: { default: 'Ping', 'zh-CN': '探测' } }],
        },
      })
    );
    expect(badAction.ok).toBe(false);

    const badTool = parseGatewayPluginManifest(
      minimalManifest({
        capabilities: { required: ['tools.register'] },
        contributes: {
          tools: [
            {
              name: 'ping',
              description: { default: 'Ping tool', 'zh-CN': '探测工具' },
              inputSchema: { type: 'object', properties: {} },
            },
          ],
        },
      })
    );
    expect(badTool.ok).toBe(false);
  });

  it('validates contributes.settingGroups positive and negative cases', () => {
    const valid = parseGatewayPluginManifest(
      minimalManifest({
        contributes: {
          settingGroups: [
            { name: '基础设置', collapsed: false },
            { name: 'Advanced', collapsed: true },
          ],
          settings: [
            { key: 'enabled', title: 'Enabled', type: 'boolean', default: true },
            {
              key: 'timeout.sec',
              title: 'Timeout',
              group: { default: 'Advanced', 'zh-CN': '高级' },
              type: 'integer',
              default: 30,
            },
          ],
        },
      })
    );
    expect(valid.ok, valid.ok ? '' : valid.error).toBe(true);
    if (valid.ok) {
      expect(valid.manifest.contributes?.settingGroups).toEqual([
        { name: '基础设置', collapsed: false },
        { name: 'Advanced', collapsed: true },
      ]);
    }

    const duplicate = parseGatewayPluginManifest(
      minimalManifest({
        contributes: {
          settingGroups: [
            { name: 'Advanced', collapsed: true },
            { name: 'Advanced', collapsed: false },
          ],
          settings: [{ key: 'timeout.sec', title: 'Timeout', group: 'Advanced', type: 'integer' }],
        },
      })
    );
    expect(duplicate.ok).toBe(false);
    if (!duplicate.ok) expect(duplicate.error).toContain('duplicate setting group');

    const undeclared = parseGatewayPluginManifest(
      minimalManifest({
        contributes: {
          settingGroups: [{ name: 'NoSuchGroup', collapsed: true }],
          settings: [{ key: 'enabled', title: 'Enabled', group: 'General', type: 'boolean' }],
        },
      })
    );
    expect(undeclared.ok).toBe(false);
    if (!undeclared.ok) expect(undeclared.error).toContain('does not match any declared setting group');

    const withoutSettings = parseGatewayPluginManifest(
      minimalManifest({
        contributes: {
          settingGroups: [{ name: 'Advanced', collapsed: true }],
        },
      })
    );
    expect(withoutSettings.ok).toBe(false);

    const unknownField = parseGatewayPluginManifest(
      minimalManifest({
        contributes: {
          settingGroups: [{ name: 'General', collapsed: true, extra: 1 }],
          settings: [{ key: 'enabled', title: 'Enabled', group: 'General', type: 'boolean' }],
        },
      })
    );
    expect(unknownField.ok).toBe(false);

    const badCollapsed = parseGatewayPluginManifest(
      minimalManifest({
        contributes: {
          settingGroups: [{ name: 'General', collapsed: 'yes' }],
          settings: [{ key: 'enabled', title: 'Enabled', group: 'General', type: 'boolean' }],
        },
      })
    );
    expect(badCollapsed.ok).toBe(false);
  });

  it('accepts valid kind, agentSetting, emptyLabel, and enumLabels declarations', () => {
    const parsed = parseGatewayPluginManifest(
      minimalManifest({
        contributes: {
          settings: [
            {
              key: 'main.agent',
              title: { default: 'Main Agent', 'zh-CN': '主 Agent' },
              type: 'string',
              kind: 'agent',
              emptyLabel: { default: 'Auto', 'zh-CN': '自动' },
              default: '',
            },
            {
              key: 'main.model',
              title: 'Main Model',
              type: 'string',
              kind: 'model',
              agentSetting: 'main.agent',
              emptyLabel: { default: 'Follow Main Agent', 'zh-CN': '跟随主 Agent' },
              default: '',
            },
            {
              key: 'duty.agent',
              title: 'Duty Agent',
              type: 'string',
              kind: 'agent',
              emptyLabel: { default: 'Follow Main Agent', 'zh-CN': '跟随主 Agent' },
              default: '',
            },
            {
              key: 'duty.model',
              title: 'Duty Model',
              type: 'string',
              kind: 'model',
              agentSetting: ['duty.agent', 'main.agent'],
              emptyLabel: { default: 'Follow Main Agent', 'zh-CN': '跟随主 Agent' },
              default: '',
            },
            {
              key: 'allowed.agents',
              title: 'Allowed Agents',
              type: 'string',
              kind: 'agents',
              emptyLabel: 'None',
              default: '',
            },
            {
              key: 'depth',
              title: 'Depth',
              type: 'string',
              enum: ['off', 'assist'],
              enumLabels: {
                off: { default: 'Off', 'zh-CN': '不介入' },
              },
              default: 'assist',
            },
            {
              key: 'level',
              title: 'Level',
              type: 'integer',
              enum: [1, 2],
              enumLabels: {
                '1': { default: 'Low', 'zh-CN': '低' },
              },
              default: 1,
            },
          ],
        },
      })
    );
    expect(parsed.ok, parsed.ok ? '' : parsed.error).toBe(true);
  });

  it('rejects invalid kind, agentSetting, emptyLabel, and enumLabels with field paths', () => {
    const cases: Array<{ name: string; settings: unknown[]; expectPath: string; expectMsg: string }> = [
      {
        name: 'unknown kind',
        settings: [{ key: 'a', title: 'A', type: 'string', kind: 'workdir' }],
        expectPath: 'contributes.settings.0.kind',
        expectMsg: 'agent',
      },
      {
        name: 'kind on secret',
        settings: [{ key: 'a', title: 'A', type: 'string', secret: true, kind: 'agent' }],
        expectPath: 'contributes.settings.0.kind',
        expectMsg: 'secret',
      },
      {
        name: 'kind with enum',
        settings: [{ key: 'a', title: 'A', type: 'string', kind: 'agent', enum: ['a'] }],
        expectPath: 'contributes.settings.0.kind',
        expectMsg: 'enum',
      },
      {
        name: 'agentSetting without kind model',
        settings: [
          { key: 'a', title: 'A', type: 'string', kind: 'agent' },
          { key: 'b', title: 'B', type: 'string', agentSetting: 'a' },
        ],
        expectPath: 'contributes.settings.1.agentSetting',
        expectMsg: 'model',
      },
      {
        name: 'agentSetting referencing unknown key',
        settings: [{ key: 'm', title: 'M', type: 'string', kind: 'model', agentSetting: 'missing.agent' }],
        expectPath: 'contributes.settings.0.agentSetting',
        expectMsg: 'does not match any declared setting',
      },
      {
        name: 'agentSetting referencing non-agent setting',
        settings: [
          { key: 'plain', title: 'Plain', type: 'string' },
          { key: 'm', title: 'M', type: 'string', kind: 'model', agentSetting: 'plain' },
        ],
        expectPath: 'contributes.settings.1.agentSetting',
        expectMsg: 'kind "agent"',
      },
      {
        name: 'agentSetting referencing itself',
        settings: [{ key: 'm', title: 'M', type: 'string', kind: 'model', agentSetting: 'm' }],
        expectPath: 'contributes.settings.0.agentSetting',
        expectMsg: 'itself',
      },
      {
        name: 'duplicate entries in agentSetting array',
        settings: [
          { key: 'a', title: 'A', type: 'string', kind: 'agent' },
          { key: 'm', title: 'M', type: 'string', kind: 'model', agentSetting: ['a', 'a'] },
        ],
        expectPath: 'contributes.settings.1.agentSetting',
        expectMsg: 'duplicate',
      },
      {
        name: 'emptyLabel on secret',
        settings: [{ key: 's', title: 'S', type: 'string', secret: true, emptyLabel: 'None' }],
        expectPath: 'contributes.settings.0.emptyLabel',
        expectMsg: 'secret',
      },
      {
        name: 'emptyLabel blank string',
        settings: [{ key: 's', title: 'S', type: 'string', emptyLabel: '' }],
        expectPath: 'contributes.settings.0.emptyLabel',
        expectMsg: 'Too small',
      },
      {
        name: 'enumLabels without enum',
        settings: [{ key: 's', title: 'S', type: 'string', enumLabels: { a: 'A' } }],
        expectPath: 'contributes.settings.0.enumLabels',
        expectMsg: 'requires enum',
      },
      {
        name: 'enumLabels key not in enum',
        settings: [{ key: 's', title: 'S', type: 'string', enum: ['a'], enumLabels: { b: 'B' } }],
        expectPath: 'contributes.settings.0.enumLabels.b',
        expectMsg: 'not in enum',
      },
      {
        name: 'integer enumLabels key not in enum',
        settings: [{ key: 'n', title: 'N', type: 'integer', enum: [1], enumLabels: { '2': 'Two' } }],
        expectPath: 'contributes.settings.0.enumLabels.2',
        expectMsg: 'not in enum',
      },
      {
        name: 'kind on boolean setting rejected by strict object',
        settings: [{ key: 'flag', title: 'Flag', type: 'boolean', kind: 'agent' }],
        expectPath: 'contributes.settings.0',
        expectMsg: 'Unrecognized key',
      },
    ];

    for (const tc of cases) {
      const res = parseGatewayPluginManifest(minimalManifest({ contributes: { settings: tc.settings } }));
      expect(res.ok, tc.name).toBe(false);
      if (!res.ok) {
        expect(res.error, tc.name).toContain(tc.expectPath);
        expect(res.error, tc.name).toContain(tc.expectMsg);
      }
    }
  });

  it('accepts optional top-level description (plain or localized, up to 120 chars) and rejects blank or overlong values', () => {
    const omitted = parseGatewayPluginManifest(minimalManifest());
    expect(omitted.ok).toBe(true);
    if (omitted.ok) expect(omitted.manifest.description).toBeUndefined();

    const plain = parseGatewayPluginManifest(minimalManifest({ description: '  Short summary  ' }));
    expect(plain.ok).toBe(true);
    if (plain.ok) expect(plain.manifest.description).toBe('Short summary');

    const localized = parseGatewayPluginManifest(
      minimalManifest({
        description: { default: 'Short summary', 'zh-CN': '简短说明' },
      })
    );
    expect(localized.ok).toBe(true);
    if (localized.ok) {
      expect(localized.manifest.description).toEqual({ default: 'Short summary', 'zh-CN': '简短说明' });
    }

    const maxLen = 'a'.repeat(120);
    expect(parseGatewayPluginManifest(minimalManifest({ description: maxLen })).ok).toBe(true);

    const tooLong = parseGatewayPluginManifest(minimalManifest({ description: 'a'.repeat(121) }));
    expect(tooLong.ok).toBe(false);
    if (!tooLong.ok) expect(tooLong.error).toContain('description');

    const blank = parseGatewayPluginManifest(minimalManifest({ description: '   ' }));
    expect(blank.ok).toBe(false);

    const localizedTooLong = parseGatewayPluginManifest(
      minimalManifest({ description: { default: 'ok', 'zh-CN': '字'.repeat(121) } })
    );
    expect(localizedTooLong.ok).toBe(false);
  });
});

describe('bundled plugin manifests', () => {
  it('validates plugins/iteration/fleetherd-gateway-plugin.json directly from source', () => {
    const manifestPath = path.join(REPO_ROOT, 'plugins', 'iteration', GATEWAY_PLUGIN_MANIFEST_FILENAME);
    const raw: unknown = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const parsed = parseGatewayPluginManifest(raw);
    expect(parsed.ok, parsed.ok ? '' : parsed.error).toBe(true);
    if (parsed.ok) {
      expect(parsed.manifest.name).toEqual({ default: 'Iteration', 'zh-CN': '迭代' });
      expect(parsed.manifest.description).toEqual({
        default: 'Queues a batch of tasks for agents and checks the results',
        'zh-CN': '把一批任务排队交给 agent 做，自动验收',
      });
      expect(parsed.manifest.contributes?.entries?.[0]?.title).toEqual({
        default: 'Iterations',
        'zh-CN': '迭代',
      });
      expect(parsed.manifest.contributes?.views?.map((v) => v.title)).toEqual([
        { default: 'Iterations', 'zh-CN': '迭代' },
        { default: 'Iterations', 'zh-CN': '迭代' },
      ]);
      expect(parsed.manifest.services).toBeUndefined();
      expect(parsed.manifest.capabilities?.optional ?? []).not.toContain('services.provide');
      expect(parsed.manifest.capabilities?.required ?? []).not.toContain('services.provide');
      const actionIds = (parsed.manifest.contributes?.sessionActions ?? []).map((a) => a.id);
      for (const removed of [
        'manage.memory.list',
        'manage.memory.put',
        'manage.memory.delete',
        'manage.requirements',
        'tool.memory.list',
        'tool.memory.put',
        'tool.memory.delete',
        'tool.requirements',
      ]) {
        expect(actionIds).not.toContain(removed);
      }
      const toolNames = (parsed.manifest.contributes?.tools ?? []).map((t) => t.name);
      for (const removed of ['memory_list', 'memory_put', 'memory_delete', 'requirements']) {
        expect(toolNames).not.toContain(removed);
      }
    }
  });

  it('validates plugins/super-agent/fleetherd-gateway-plugin.json zh-CN coverage, grouping, and key/default invariance', () => {
    const manifestPath = path.join(REPO_ROOT, 'plugins', 'super-agent', GATEWAY_PLUGIN_MANIFEST_FILENAME);
    const raw: unknown = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const parsed = parseGatewayPluginManifest(raw);
    expect(parsed.ok, parsed.ok ? '' : parsed.error).toBe(true);
    if (!parsed.ok) return;

    const hasZh = (value: unknown, label: string): void => {
      expect(typeof value, `${label} should be localized object`).toBe('object');
      expect(value, `${label} should not be null`).not.toBeNull();
      const rec = value as Record<string, unknown>;
      expect(typeof rec.default, `${label}.default`).toBe('string');
      expect(typeof rec['zh-CN'], `${label}.zh-CN`).toBe('string');
      expect(String(rec['zh-CN']).trim().length, `${label}.zh-CN non-empty`).toBeGreaterThan(0);
    };

    // Entries localized
    const entries = parsed.manifest.contributes?.entries ?? [];
    expect(entries.length).toBeGreaterThan(0);
    for (const entry of entries) {
      hasZh(entry.title, `entry.${entry.id}.title`);
    }

    // Exact settingGroups order and collapse state
    expect(parsed.manifest.contributes?.settingGroups).toEqual([
      { name: 'Common', collapsed: false },
      { name: 'Main Agent Model & Effort', collapsed: true },
      { name: 'Duty & Background Agents', collapsed: true },
      { name: 'What to Watch', collapsed: true },
      { name: 'Concurrency, Retries & Archiving', collapsed: true },
      { name: 'Other', collapsed: true },
    ]);

    // All settings localized and key/default invariant (except primary.title default may evolve)
    const settings = parsed.manifest.contributes?.settings ?? [];
    const expectedDefaults: Record<string, unknown> = {
      'roles.main.agent': '',
      'roles.main.model': '',
      'roles.main.effort': '',
      'roles.duty.agent': '',
      'roles.duty.model': '',
      'roles.duty.effort': '',
      'roles.work.agent': '',
      'roles.work.model': '',
      'roles.work.effort': '',
      'runtime.offline_threshold_minutes': 30,
      'runtime.patrol_interval_minutes': 30,
      'runtime.archive_delay_hours': 24,
      'runtime.max_concurrent_work': 3,
      'runtime.max_auto_retries': 3,
      'runtime.nudge_interval_minutes': 30,
      'subscriptions.focus_events': true,
      'subscriptions.execution_failures': true,
      'subscriptions.schedule_failures': true,
      'subscriptions.patrol_enabled': true,
      'notifications.alert_merge_window_minutes': 30,
      'collaboration.default_depth': 'assist',
      'proxy.enabled': false,
      'proxy.scope': 'work_sessions',
      'proxy.allowed_agents': '',
      'proxy.excluded_agents': '',
    };
    expect(settings.map((s) => s.key).sort()).toEqual([...Object.keys(expectedDefaults), 'primary.title'].sort());

    for (const setting of settings) {
      hasZh(setting.title, `${setting.key}.title`);
      hasZh(setting.description, `${setting.key}.description`);
      hasZh(setting.group, `${setting.key}.group`);
      if (setting.key !== 'primary.title' && setting.type !== 'list') {
        expect(setting.default, `${setting.key}.default`).toBe(expectedDefaults[setting.key]);
      }
      if (setting.type !== 'list' && setting.type !== 'boolean' && setting.enum) {
        expect(setting.enumLabels, `${setting.key}.enumLabels`).toBeDefined();
        for (const opt of setting.enum) {
          hasZh(setting.enumLabels?.[String(opt)], `${setting.key}.enumLabels[${String(opt)}]`);
        }
      }
    }
  });
});
