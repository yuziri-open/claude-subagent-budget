#!/usr/bin/env node
/**
 * duration-predictor.js
 *
 * Predicts wall-clock duration of a multi-agent spawn plan using:
 *   - per-agent default runtime (in minutes)
 *   - parallelism wave-splitting (max_concurrent = 5)
 *
 * Wall-clock formula:
 *   per_article_minutes = sum(runtime_per_agent for each agent in plan)
 *   waves = ceil(parallelism / max_concurrent)
 *   median_min = per_article_minutes * waves
 *   p90_min = median_min * 1.75 (empirical multiplier)
 *
 * Defaults reflect typical Claude Code subagent behavior. Override via
 * the optional `agentRuntimes` map.
 */

'use strict';

/**
 * Maximum concurrent spawns. Beyond this, plans split into sequential waves.
 * Tuned for Anthropic and ChatGPT Plus rate limits (~5 RPM).
 */
const MAX_CONCURRENT = 5;

/**
 * Default per-agent runtime in minutes for one task instance.
 * Represents agent execution time, not human-perspective task lifecycle.
 */
const AGENT_RUNTIME_MIN = {
  'writer': 15,
  'qa-guard': 5,
  'codex-rescue': 8,
  'analyst-scout': 25,
  'dev-forge': 20,
  'archivist-vault': 3,
  'secretary': 2,
  'cash': 10,
};

/** Fallback runtime (minutes) for unknown agent names. */
const UNKNOWN_AGENT_FALLBACK_MIN = 10;

/**
 * Resolve runtime (minutes) for a given agent key.
 *
 * @param {string} agent - Agent identifier (case-insensitive).
 * @param {Record<string, number>} [overrides] - Optional override map.
 * @returns {number} Minutes per task.
 */
function getBaseMinutes(agent, overrides) {
  const agentKey = (agent || '').toLowerCase();
  if (overrides && overrides[agentKey] != null) return overrides[agentKey];
  if (AGENT_RUNTIME_MIN[agentKey] != null) return AGENT_RUNTIME_MIN[agentKey];
  return UNKNOWN_AGENT_FALLBACK_MIN;
}

/**
 * Predict spawn-plan duration.
 *
 * Each agent in the plan runs serially per article (e.g. writer → fc → qa).
 * `parallelism` articles run concurrently up to MAX_CONCURRENT, with
 * overflow split into additional waves.
 *
 * @param {Array<{agent:string}>} plan - Ordered agent list for one article.
 * @param {number} parallelism - Articles processed in parallel.
 * @param {{ agentRuntimes?: Record<string, number>, maxConcurrent?: number }} [options]
 * @returns {{
 *   median_min: number,
 *   p90_min: number,
 *   per_article_min: number,
 *   waves: number,
 *   bottleneck_agent: string,
 *   max_concurrent: number,
 * }}
 */
function predictDuration(plan, parallelism, options) {
  options = options || {};
  const overrides = options.agentRuntimes;
  const maxConcurrent = options.maxConcurrent || MAX_CONCURRENT;
  const p = Math.max(1, Number(parallelism) || 1);

  let per_article_min = 0;
  let bottleneck = { agent: 'unknown', minutes: 0 };
  for (const item of plan) {
    const m = getBaseMinutes(item.agent, overrides);
    per_article_min += m;
    if (m > bottleneck.minutes) {
      bottleneck = { agent: item.agent, minutes: m };
    }
  }
  if (per_article_min === 0) per_article_min = UNKNOWN_AGENT_FALLBACK_MIN;

  const waves = Math.ceil(p / maxConcurrent);
  const median_min = Math.max(1, Math.round(per_article_min * waves));
  const p90_min = Math.round(median_min * 1.75);

  return {
    median_min,
    p90_min,
    per_article_min,
    waves,
    bottleneck_agent: bottleneck.agent,
    max_concurrent: maxConcurrent,
  };
}

module.exports = {
  predictDuration,
  getBaseMinutes,
  AGENT_RUNTIME_MIN,
  MAX_CONCURRENT,
  UNKNOWN_AGENT_FALLBACK_MIN,
};
