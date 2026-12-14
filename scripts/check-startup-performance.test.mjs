import assert from 'node:assert/strict';
import test from 'node:test';

import {
  evaluationIndicatorMs,
  evaluationReviewThresholdMs,
  inspectArtifactSize,
  inspectEvaluationDuration,
  inspectPluginArtifactReferences,
  mainBudgetBytes,
  referenceMainBytes,
  preStep11BundleHealthBaselineBytes,
} from './check-startup-performance.mjs';

test('performance policy enforces the main bundle budget and reports health deltas', () => {
  assert.equal(preStep11BundleHealthBaselineBytes, 4_896_000);
  assert.equal(mainBudgetBytes, 5_000_000);
  assert.deepEqual(inspectArtifactSize(mainBudgetBytes), {
    budgetExceeded: false,
    healthBaselineDeltaBytes: mainBudgetBytes - preStep11BundleHealthBaselineBytes,
    referenceDeltaBytes: mainBudgetBytes - referenceMainBytes,
  });
  assert.equal(inspectArtifactSize(5_000_001).budgetExceeded, true);
  assert.equal(inspectEvaluationDuration(evaluationIndicatorMs), 'within-indicator');
  assert.equal(inspectEvaluationDuration(evaluationIndicatorMs + 1), 'warning');
  assert.equal(
    inspectEvaluationDuration(evaluationReviewThresholdMs + 1),
    'review-required',
  );
});

test('production bundle policy rejects plugin artifact filename references', () => {
  assert.deepEqual(
    inspectPluginArtifactReferences('writeFile("manifest.json")'),
    ['manifest.json'],
  );
  assert.deepEqual(
    inspectPluginArtifactReferences('copyFile("main.js")'),
    ['main.js'],
  );
  assert.deepEqual(
    inspectPluginArtifactReferences('writeFile("host-transfer-metadata.json")'),
    [],
  );
});
