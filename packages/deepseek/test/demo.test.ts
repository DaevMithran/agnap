import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { constants, zstdCompressSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import * as commentTool from '../src/demo/comment-tool.js';
import type { DemoToolDefinition } from '../src/demo/comment-tool.js';
import { scan, walk, wholeJsonLines, zstdFrames } from '../src/demo/scan.js';
import type { ScanTarget } from '../src/demo/scan.js';

const SECRET = { name: 'dummy downstream credential', value: 'agnap-demo-dummy-0123abcd' };
const MARKER = commentTool.BODY_RAN_MARKER;

/** A Zstandard session log written the way the Harness appends it: one frame per write. */
function zstdLog(...lines: string[]): Buffer {
  return Buffer.concat(lines.map((line) => zstdCompressSync(Buffer.from(`${line}\n`))));
}

function session(files: Record<string, Buffer | string>): ScanTarget {
  const root = mkdtempSync(join(tmpdir(), 'agnap-demo-session-'));
  for (const [name, bytes] of Object.entries(files)) writeFileSync(join(root, name), bytes);
  return { label: 'Harness session', root, files: walk(root), session: true };
}

describe('demo comment tool', () => {
  it('registers the integration test schema through its Cordis entry point', () => {
    const registered: DemoToolDefinition[] = [];
    commentTool.apply({ tools: { register: (definition) => registered.push(definition) } });
    expect(commentTool.inject).toEqual(['tools']);
    expect(registered).toHaveLength(1);
    expect(registered[0]?.name).toBe('comment');
    expect(registered[0]?.parameters).toMatchObject({
      type: 'object',
      properties: {
        repository: { type: 'string' },
        issue: { type: 'number' },
        body: { type: 'string' },
      },
      required: ['repository', 'issue', 'body'],
    });
    expect(registered[0]?.output.render({}, { ok: true, n: 1 })).toEqual([
      { type: 'text', text: '{"ok":true,"n":1}' },
    ]);
  });

  it('fails with the marker if its own body runs', async () => {
    await expect(commentTool.commentTool.execute({})).rejects.toThrow(MARKER);
  });
});

describe('demo verify scan', () => {
  it('passes a clean compressed session log', () => {
    const target = session({
      'session-v4.jsonl.zstd': zstdLog('{"type":"turn/start"}', '{"n":1}'),
    });
    expect(scan([target], [SECRET], MARKER)).toEqual({ scanned: 1, findings: [] });
  });

  it('finds the credential, the marker and private JWK members inside compressed frames', () => {
    const target = session({
      'a.jsonl.zstd': zstdLog('{"x":1}', `{"auth":"Bearer ${SECRET.value}"}`),
      'b.jsonl.zstd': zstdLog(`{"error":"${MARKER}: ran"}`),
      'c.jsonl': '{"kty":"OKP", "d" : "secret"}\n',
    });
    const { findings } = scan([target], [SECRET], MARKER);
    expect(findings).toHaveLength(3);
    expect(findings.join('\n')).toMatch(
      /a\.jsonl\.zstd \(decompressed\): dummy downstream credential at byte/,
    );
    expect(findings.join('\n')).toMatch(/b\.jsonl\.zstd \(decompressed\): tool body marker/);
    expect(findings.join('\n')).toMatch(/c\.jsonl: private JWK member "d" at byte 14/);
    expect(findings.join('\n')).not.toContain(SECRET.value);
  });

  it('checks the marker only in session output', () => {
    const run = mkdtempSync(join(tmpdir(), 'agnap-demo-run-'));
    writeFileSync(join(run, 'README.txt'), `mentions ${MARKER}`);
    const target = { label: 'run directory', root: run, files: walk(run), session: false };
    expect(scan([target], [SECRET], MARKER).findings).toEqual([]);
  });

  it('decompresses every appended frame, not only the first', () => {
    const log = zstdLog('{"a":1}', '{"b":2}', `{"c":"${SECRET.value}"}`);
    expect(zstdFrames(log)).toHaveLength(3);
    const target = session({ 'session-v4.jsonl.zstd': log });
    expect(scan([target], [SECRET], MARKER).findings).toHaveLength(1);
  });

  it('splits checksummed, multi-block frames like the Harness writes', () => {
    const checksummed = { params: { [constants.ZSTD_c_checksumFlag]: 1 } };
    const big = JSON.stringify({ text: 'tool output '.repeat(40_000) });
    const log = Buffer.concat([
      zstdCompressSync(Buffer.from(`${big}\n`), checksummed),
      zstdCompressSync(Buffer.from(`{"auth":"${SECRET.value}"}\n`), checksummed),
    ]);
    expect(zstdFrames(log)).toHaveLength(2);
    const { findings } = scan([session({ 'session-v4.jsonl.zstd': log })], [SECRET], MARKER);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatch(/dummy downstream credential/);
  });

  it('fails a torn compressed log', () => {
    const whole = zstdLog('{"type":"turn/start"}');
    const target = session({ 'torn.jsonl.zstd': whole.subarray(0, whole.length - 6) });
    const { findings } = scan([target], [SECRET], MARKER);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatch(/unreadable/);
  });

  it('fails empty session output', () => {
    const root = mkdtempSync(join(tmpdir(), 'agnap-demo-empty-'));
    mkdirSync(join(root, 'nested'));
    const target = { label: 'Harness session', root, files: walk(root), session: true };
    expect(scan([target], [SECRET], MARKER).findings).toEqual([`${root}: session output is empty`]);
  });

  it('accepts only whole JSON lines', () => {
    expect(wholeJsonLines(Buffer.from('{"a":1}\n{"b":2}\n'))).toBe(true);
    expect(wholeJsonLines(Buffer.from('{"a":1}\n{"b":'))).toBe(false);
    expect(wholeJsonLines(Buffer.from(''))).toBe(false);
  });
});
