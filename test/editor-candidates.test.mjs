import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRoutes } from '../src/api/routes.mjs';

test('profile model candidates are deduplicated and separated by execution method', async () => {
  const handle = createRoutes({
    getProfiles: () => ({ a: { command: ['example-a'] }, b: { command: ['example-b'] } }),
    getJobs: () => [
      { exec: { profile: 'a', with: { model: 'model-a' } } },
      { exec: { profile: 'a', with: { model: 'model-a' } } },
      { exec: { profile: 'b', with: { model: 'model-b' } } },
    ],
  });
  const response = await handle('GET', '/api/profiles');
  assert.deepEqual(response.body.map(p => p.models), [['model-a'], ['model-b']]);
});
