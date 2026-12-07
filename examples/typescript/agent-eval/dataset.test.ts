import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import test from 'node:test';
import { dataset } from './dataset';

test('Python and TypeScript publish the same four-case dataset', () => {
  const pythonRevision = execFileSync(
    process.env.PYTHON || 'python3',
    ['-c', 'from dataset import dataset; print(dataset().snapshot().revision)'],
    { cwd: resolve(__dirname, '../../python/agent-eval'), encoding: 'utf8' },
  ).trim();

  assert.equal(dataset().snapshot().revision, pythonRevision);
});
