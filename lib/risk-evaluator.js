#!/usr/bin/env node
/**
 * risk-evaluator.js
 *
 * Evaluates risk for a spawn plan based on Anthropic Max plan / ChatGPT Plus
 * 5h quota consumption percentages and context-window pressure.
 *
 * Rules:
 *   - Anthropic Max quota per model:
 *     > 80% → warn
 *     > 95% → block (anthropic-{model}-exhaustion)
 *     With --block-on-quota, the 80%+ warn is upgraded to block.
 *
 *   - ChatGPT Plus quota:
 *     > 80% → warn
 *     > 95% → block (chatgpt-quota-exhaustion)
 *     With --block-on-quota, 80%+ warn is upgraded to block.
 *
 *   - Context window:
 *     > 800K total tokens → warn
 *     > 950K total tokens → block (context-exhaustion)
 *     With --block-on-context, the 800K+ warn is upgraded to block.
 *
 *   - Hard parallelism cap (independent safety net):
 *     codex-rescue × parallelism > 10 → block (codex-parallel-hard-block)
 */

'use strict';

const QUOTA_WARN_PCT = 80;
const QUOTA_BLOCK_PCT = 95;
const CONTEXT_WARN_THRESHOLD = 800_000;
const CONTEXT_BLOCK_THRESHOLD = 950_000;
const CODEX_HARD_BLOCK_PARALLELISM = 10;

/**
 * Run risk evaluation.
 *
 * @param {{
 *   tokens: { total_tokens: number },
 *   cost: {
 *     anthropic_quota: { tier_name: string, by_model: Record<string, {used:number, quota:number, pct:number}> },
 *     chatgpt_quota: { tier_name: string, used:number, quota:number, pct:number } | null
 *   },
 *   parallelism: number,
 *   plan: Array<{agent:string, model:string}>
 * }} input
 * @param {{ blockOnQuota?: boolean, blockOnContext?: boolean }} [flags]
 * @returns {{ warnings: Array<{code:string, message:string, level:'warn'|'block'}>, block: boolean, block_reason: string|null }}
 */
function evaluateRisk(input, flags) {
  const { tokens, cost, parallelism, plan } = input;
  const { blockOnQuota = false, blockOnContext = false } = flags || {};

  const p = Number(parallelism) || 1;
  const warnings = [];
  let block = false;
  let block_reason = null;

  // Anthropic Max plan quota — per model
  if (cost && cost.anthropic_quota && cost.anthropic_quota.by_model) {
    const tierName = cost.anthropic_quota.tier_name || 'Anthropic Max';
    for (const [modelKey, entry] of Object.entries(cost.anthropic_quota.by_model)) {
      if (entry.used <= 0) continue;
      const pct = entry.pct;
      if (pct > QUOTA_BLOCK_PCT) {
        const msg = `${modelKey} 5h quota exhausted (${pct.toFixed(1)}% / ${tierName}) — block recommended`;
        if (!block) { block = true; block_reason = `anthropic-${modelKey}-exhaustion`; }
        warnings.push({ code: `anthropic-${modelKey}-exhaustion`, message: msg, level: 'block' });
      } else if (pct > QUOTA_WARN_PCT) {
        const msg = `${modelKey} 5h quota approaching (${pct.toFixed(1)}% / ${tierName})`;
        if (blockOnQuota) {
          if (!block) { block = true; block_reason = `anthropic-${modelKey}-approaching`; }
          warnings.push({ code: `anthropic-${modelKey}-approaching`, message: msg, level: 'block' });
        } else {
          warnings.push({ code: `anthropic-${modelKey}-approaching`, message: msg, level: 'warn' });
        }
      }
    }
  }

  // ChatGPT Plus quota
  if (cost && cost.chatgpt_quota) {
    const cq = cost.chatgpt_quota;
    const tierName = cq.tier_name || 'ChatGPT Plus';
    if (cq.used > 0) {
      const pct = cq.pct;
      if (pct > QUOTA_BLOCK_PCT) {
        const msg = `${tierName} 5h quota exhausted (${pct.toFixed(1)}%) — block recommended`;
        if (!block) { block = true; block_reason = 'chatgpt-quota-exhaustion'; }
        warnings.push({ code: 'chatgpt-quota-exhaustion', message: msg, level: 'block' });
      } else if (pct > QUOTA_WARN_PCT) {
        const msg = `${tierName} 5h quota approaching (${pct.toFixed(1)}%)`;
        if (blockOnQuota) {
          if (!block) { block = true; block_reason = 'chatgpt-quota-approaching'; }
          warnings.push({ code: 'chatgpt-quota-approaching', message: msg, level: 'block' });
        } else {
          warnings.push({ code: 'chatgpt-quota-approaching', message: msg, level: 'warn' });
        }
      }
    }
  }

  // Single-session context window
  const total = (tokens && tokens.total_tokens) || 0;
  if (total > CONTEXT_BLOCK_THRESHOLD) {
    const msg = `Total tokens (${fmtNum(total)}) exceed Opus context-exhaustion threshold (${fmtNum(CONTEXT_BLOCK_THRESHOLD)})`;
    if (!block) { block = true; block_reason = 'context-exhaustion'; }
    warnings.push({ code: 'context-exhaustion', message: msg, level: 'block' });
  } else if (total > CONTEXT_WARN_THRESHOLD) {
    const msg = `Total tokens approach Opus 1M context limit per session (${fmtNum(total)} / ${fmtNum(CONTEXT_WARN_THRESHOLD)} threshold)`;
    if (blockOnContext) {
      if (!block) { block = true; block_reason = 'context-limit-approaching'; }
      warnings.push({ code: 'context-limit-approaching', message: msg, level: 'block' });
    } else {
      warnings.push({ code: 'context-limit-approaching', message: msg, level: 'warn' });
    }
  }

  // codex-rescue hard parallelism block (safety net independent of quota)
  const codexCount = plan.filter(item => (item.agent || '').toLowerCase() === 'codex-rescue').length;
  const codexParallel = codexCount * p;
  if (codexParallel > CODEX_HARD_BLOCK_PARALLELISM) {
    const msg = `codex-rescue × ${p} parallel (=${codexParallel} sessions) exceeds ChatGPT Plus quota`;
    const already = warnings.some(w => w.code === 'chatgpt-quota-exhaustion');
    if (!already) {
      if (!block) { block = true; block_reason = 'codex-parallel-hard-block'; }
      warnings.push({ code: 'codex-parallel-hard-block', message: msg, level: 'block' });
    }
  }

  return { warnings, block, block_reason };
}

function fmtNum(n) {
  return Number(n).toLocaleString('en-US');
}

module.exports = { evaluateRisk, QUOTA_WARN_PCT, QUOTA_BLOCK_PCT };
