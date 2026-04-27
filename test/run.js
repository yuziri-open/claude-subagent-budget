#!/usr/bin/env node
/**
 * test/run.js — minimal smoke tests for claude-subagent-budget.
 *
 * Verifies that:
 *   - The CLI parses stdin JSON
 *   - Output JSON contains expected top-level fields
 *   - Exit codes are 0/1/2 as expected for representative scenarios
 */

'use strict';

const { spawnSync } = require('child_process');
const path = require('path');
const fs = require('fs');

const CLI = path.resolve(__dirname, '..', 'index.js');
const EXAMPLES_DIR = path.resolve(__dirname, '..', 'examples');

let passed = 0;
let failed = 0;

function runScenario(name, planJson, expectedExitCode, assertions) {
  const result = spawnSync('node', [CLI, '--json'], {
    input: JSON.stringify(planJson),
    encoding: 'utf8',
  });

  if (result.error) {
    console.error(`✗ ${name}: spawn failed: ${result.error.message}`);
    failed++;
    return;
  }

  const exit = typeof result.status === 'number' ? result.status : -1;
  if (exit !== expectedExitCode) {
    console.error(`✗ ${name}: expected exit ${expectedExitCode}, got ${exit}`);
    if (result.stderr) console.error(`  stderr: ${result.stderr.trim()}`);
    failed++;
    return;
  }

  let parsed;
  try {
    parsed = JSON.parse(result.stdout);
  } catch (e) {
    console.error(`✗ ${name}: failed to parse JSON output: ${e.message}`);
    failed++;
    return;
  }

  for (const a of assertions) {
    if (!a.ok(parsed)) {
      console.error(`✗ ${name}: assertion failed — ${a.label}`);
      failed++;
      return;
    }
  }

  console.log(`✓ ${name}`);
  passed++;
}

// Scenario 1: 12-parallel batch should BLOCK
runScenario(
  '12-parallel batch hits codex hard block',
  JSON.parse(fs.readFileSync(path.join(EXAMPLES_DIR, '12-parallel-batch.json'), 'utf8')),
  2,
  [
    { label: 'block === true', ok: r => r.block === true },
    { label: 'block_reason set', ok: r => typeof r.block_reason === 'string' && r.block_reason.length > 0 },
    { label: 'anthropic_quota present', ok: r => r.anthropic_quota && r.anthropic_quota.by_model },
    { label: 'chatgpt_quota present', ok: r => r.chatgpt_quota && r.chatgpt_quota.used > 0 },
  ]
);

// Scenario 2: Single article should be OK
runScenario(
  'single-article scenario passes',
  JSON.parse(fs.readFileSync(path.join(EXAMPLES_DIR, 'single-article.json'), 'utf8')),
  0,
  [
    { label: 'block === false', ok: r => r.block === false },
    { label: 'opus quota used', ok: r => r.anthropic_quota.by_model.opus.used > 0 },
    { label: 'duration computed', ok: r => r.duration.median_min > 0 },
  ]
);

// Scenario 3: Empty plan should error
const emptyResult = spawnSync('node', [CLI, '--json'], {
  input: JSON.stringify({ plan: [], parallelism: 1 }),
  encoding: 'utf8',
});
if (emptyResult.status === 1 && emptyResult.stderr.includes('plan must be a non-empty array')) {
  console.log('✓ empty plan rejected with exit 1');
  passed++;
} else {
  console.error(`✗ empty plan: expected exit 1 + error message`);
  failed++;
}

// Summary
console.log('');
console.log(`${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
