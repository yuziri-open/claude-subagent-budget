#!/usr/bin/env node
/**
 * token-estimator.js
 *
 * Estimates input/output token counts for one agent task and the full plan.
 *
 * Heuristics:
 *   - Japanese-text average: 1 char ≈ 1.5 tokens
 *   - Input = task description × ratio + overhead (skill loading, system prompt)
 *   - Output is agent-specific:
 *       writer:        expected_chars × 1.5  (full article)
 *       qa-guard:      1,500 (terse review)
 *       codex-rescue:  3,000 (fact-check report)
 *       others:        expected_chars × 1.2
 */

'use strict';

/** Japanese character to token ratio. */
const CHARS_PER_TOKEN = 1.5;

/** Input overhead (system prompt + skill loading) in tokens. */
const INPUT_OVERHEAD = 5000;

/**
 * Per-agent output estimation config.
 * @type {Record<string, {mode: 'fixed'|'ratio', value: number}>}
 */
const OUTPUT_CONFIG = {
  'writer': { mode: 'ratio', value: 1.5 },
  'qa-guard': { mode: 'fixed', value: 1500 },
  'codex-rescue': { mode: 'fixed', value: 3000 },
  'analyst-scout': { mode: 'fixed', value: 8000 },
  'dev-forge': { mode: 'fixed', value: 5000 },
};

/** Default output ratio for unknown agents. */
const DEFAULT_OUTPUT_RATIO = 1.2;

/**
 * Estimate tokens for a single agent task.
 *
 * @param {{ agent: string, task: string, expected_chars: number, model: string }} item
 * @returns {{ input_tokens: number, output_tokens: number, total_tokens: number }}
 */
function estimateTokens(item) {
  const { agent, task, expected_chars } = item;
  const chars = Number(expected_chars) || 0;
  const taskLen = String(task || '').length;

  const input_tokens = Math.round(taskLen * CHARS_PER_TOKEN + INPUT_OVERHEAD);

  const agentKey = (agent || '').toLowerCase();
  const cfg = OUTPUT_CONFIG[agentKey];

  let output_tokens;
  if (cfg) {
    output_tokens = cfg.mode === 'fixed'
      ? cfg.value
      : Math.round(chars * cfg.value);
  } else {
    output_tokens = Math.round(chars * DEFAULT_OUTPUT_RATIO);
  }

  const total_tokens = input_tokens + output_tokens;
  return { input_tokens, output_tokens, total_tokens };
}

/**
 * Estimate the full plan, scaled by parallelism.
 *
 * @param {Array<{agent:string, task:string, expected_chars:number, model:string}>} plan
 * @param {number} parallelism
 * @returns {{
 *   per_agent: Array<{agent:string, model:string, input_tokens:number, output_tokens:number, total_tokens:number}>,
 *   totals: { input_tokens:number, output_tokens:number, total_tokens:number }
 * }}
 */
function estimatePlan(plan, parallelism) {
  const p = Number(parallelism) || 1;

  const per_agent = plan.map(item => ({
    agent: item.agent,
    model: item.model,
    ...estimateTokens(item),
  }));

  let sumIn = 0;
  let sumOut = 0;
  for (const a of per_agent) {
    sumIn += a.input_tokens * p;
    sumOut += a.output_tokens * p;
  }

  return {
    per_agent,
    totals: {
      input_tokens: sumIn,
      output_tokens: sumOut,
      total_tokens: sumIn + sumOut,
    },
  };
}

module.exports = { estimateTokens, estimatePlan };
