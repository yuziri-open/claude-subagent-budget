#!/usr/bin/env node
/**
 * claude-subagent-budget
 *
 * Pre-flight cost & quota estimator for Claude Code subagent spawns.
 *
 * Usage:
 *   echo '<JSON>' | claude-subagent-budget [--json] [--block-on-quota] [--block-on-context] [--auto]
 *
 * Input (stdin JSON):
 *   { "plan": [...], "parallelism": N }
 *
 * Output:
 *   pretty text (default) or JSON (--json / --auto)
 *
 * Exit codes:
 *   0 = OK     (no warnings)
 *   1 = WARN   (warnings, but execution allowed)
 *   2 = BLOCK  (execution should be stopped)
 *
 * Library usage:
 *   const { estimatePlan } = require('claude-subagent-budget/lib/token-estimator');
 *   const { calcPlanCost } = require('claude-subagent-budget/lib/cost-calculator');
 *   ...
 */

'use strict';

const { estimatePlan } = require('./lib/token-estimator');
const { calcPlanCost } = require('./lib/cost-calculator');
const { predictDuration } = require('./lib/duration-predictor');
const { evaluateRisk } = require('./lib/risk-evaluator');

// ---------------------------------------------------------------------------
// CLI flag parsing
// ---------------------------------------------------------------------------
const args = process.argv.slice(2);

if (args.includes('-h') || args.includes('--help')) {
  printHelp();
  process.exit(0);
}

const FLAG_JSON = args.includes('--json');
const FLAG_AUTO = args.includes('--auto');
const FLAG_BLOCK_ON_QUOTA = args.includes('--block-on-quota');
const FLAG_BLOCK_ON_CONTEXT = args.includes('--block-on-context');

// --auto implies JSON output only
const jsonMode = FLAG_JSON || FLAG_AUTO;

// ---------------------------------------------------------------------------
// stdin reader
// ---------------------------------------------------------------------------
let rawInput = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => { rawInput += chunk; });
process.stdin.on('end', () => { run(rawInput.trim()); });

// ---------------------------------------------------------------------------
// Main entry
// ---------------------------------------------------------------------------
function run(rawInput) {
  let input;
  try {
    input = JSON.parse(rawInput);
  } catch {
    printError('Invalid JSON input. Use: echo \'{"plan":[...],"parallelism":N}\' | claude-subagent-budget');
    process.exit(1);
  }

  const plan = input.plan;
  if (!Array.isArray(plan) || plan.length === 0) {
    printError('plan must be a non-empty array');
    process.exit(1);
  }

  for (let i = 0; i < plan.length; i++) {
    const item = plan[i];
    if (!item.agent || !item.task || !item.model) {
      printError(`plan[${i}] is missing required fields: agent, task, model`);
      process.exit(1);
    }
  }

  const parallelism = Math.max(1, Number(input.parallelism) || 1);

  const tokenResult = estimatePlan(plan, parallelism);
  const costResult = calcPlanCost(plan, tokenResult.per_agent, parallelism);
  const durationResult = predictDuration(plan, parallelism);
  const riskResult = evaluateRisk(
    {
      tokens: tokenResult.totals,
      cost: costResult,
      parallelism,
      plan,
    },
    {
      blockOnQuota: FLAG_BLOCK_ON_QUOTA,
      blockOnContext: FLAG_BLOCK_ON_CONTEXT,
    }
  );

  let exitCode = 0;
  if (riskResult.block) exitCode = 2;
  else if (riskResult.warnings.length > 0) exitCode = 1;

  if (jsonMode) {
    outputJson({
      plan_summary: {
        agents: plan.length,
        parallelism,
      },
      tokens: tokenResult.totals,
      anthropic_quota: costResult.anthropic_quota,
      chatgpt_quota: costResult.chatgpt_quota,
      cost_reference: {
        usd: costResult.total_usd,
        jpy: costResult.total_jpy,
        note: 'Reference values for API-billed mode. Subscription users see no real charge.',
      },
      breakdown: costResult.breakdown,
      duration: {
        median_min: durationResult.median_min,
        p90_min: durationResult.p90_min,
        per_article_min: durationResult.per_article_min,
        waves: durationResult.waves,
      },
      warnings: riskResult.warnings.map(w => w.message),
      block: riskResult.block,
      block_reason: riskResult.block_reason,
      exit_code: exitCode,
    });
  } else {
    outputPretty({
      plan,
      parallelism,
      tokens: tokenResult.totals,
      cost: costResult,
      duration: durationResult,
      risk: riskResult,
    });
  }

  process.exit(exitCode);
}

// ---------------------------------------------------------------------------
// Pretty output
// ---------------------------------------------------------------------------
function outputPretty({ plan, parallelism, tokens, cost, duration, risk }) {
  const sep = '━'.repeat(33);

  const lines = [];
  lines.push(sep);
  lines.push('🪙 Subagent Budget Estimate');
  lines.push(sep);
  lines.push(`plan: ${plan.length} agents × ${parallelism} articles parallel`);
  lines.push('');

  lines.push('Tokens:');
  lines.push(`  in:  ~ ${fmtNum(tokens.input_tokens)} tokens`);
  lines.push(`  out: ~ ${fmtNum(tokens.output_tokens)} tokens`);
  lines.push(`  total: ~ ${fmtNum(tokens.total_tokens)} tokens`);
  lines.push('');

  // Anthropic Max plan quota (primary display)
  if (cost.anthropic_quota) {
    lines.push(`📊 ${cost.anthropic_quota.tier_name} 5h quota usage:`);
    let anyUsed = false;
    for (const m of Object.keys(cost.anthropic_quota.by_model)) {
      const e = cost.anthropic_quota.by_model[m];
      if (e.used > 0) {
        anyUsed = true;
        const remaining = (100 - e.pct).toFixed(1);
        lines.push(`  ${m.padEnd(7)}: ${e.pct.toFixed(1).padStart(5)}%  (${fmtNum(e.used).padStart(11)} / ${fmtNum(e.quota).padStart(11)} tokens)  → ${remaining}% remaining`);
      }
    }
    if (!anyUsed) lines.push('  (no Anthropic models used)');
    lines.push('');
  }

  // ChatGPT Plus quota (secondary)
  if (cost.chatgpt_quota) {
    const cq = cost.chatgpt_quota;
    const remaining = (100 - cq.pct).toFixed(1);
    lines.push(`📊 ${cq.tier_name} 5h quota usage:`);
    lines.push(`  codex  : ${cq.pct.toFixed(1).padStart(5)}%  (${fmtNum(cq.used).padStart(11)} / ${fmtNum(cq.quota).padStart(11)} tokens)  → ${remaining}% remaining`);
    lines.push('');
  }

  // USD/JPY reference (API-billed mode)
  if (cost.total_usd > 0) {
    lines.push(`(API-billed reference: $${cost.total_usd.toFixed(2)} / ¥${fmtNum(cost.total_jpy)} — no real charge for subscription users)`);
    lines.push('');
  }

  lines.push('Duration:');
  lines.push(`  median: ${duration.median_min} min  (parallelism=${parallelism}, ${duration.waves} wave(s))`);
  lines.push(`  p90:    ${duration.p90_min} min`);
  lines.push('');

  if (risk.warnings.length > 0) {
    lines.push('⚠️ Warnings:');
    for (const w of risk.warnings) {
      const prefix = w.level === 'block' ? '  [BLOCK] - ' : '  - ';
      lines.push(`${prefix}${w.message}`);
    }
  } else {
    lines.push('No warnings.');
  }
  lines.push('');

  if (risk.block) {
    lines.push(`❌ Block: true  (reason: ${risk.block_reason})`);
  } else {
    lines.push('✅ Block: false (warn-only)');
  }

  process.stdout.write(lines.join('\n') + '\n');
}

function outputJson(data) {
  process.stdout.write(JSON.stringify(data, null, 2) + '\n');
}

function printError(msg) {
  process.stderr.write(`[claude-subagent-budget] Error: ${msg}\n`);
}

function printHelp() {
  const help = `
claude-subagent-budget - Pre-flight cost & quota estimator for Claude Code subagent spawns

Usage:
  echo '<JSON>' | claude-subagent-budget [options]

Input (stdin JSON):
  {
    "plan": [
      {"agent":"writer", "task":"...", "model":"opus", "expected_chars":5500},
      ...
    ],
    "parallelism": 12
  }

Options:
  --json              Output JSON instead of pretty text
  --auto              Same as --json (intended for tool integration)
  --block-on-quota    Promote 80%+ quota warnings to block
  --block-on-context  Promote 800K+ context warnings to block
  -h, --help          Show this help

Exit codes:
  0  OK     (no warnings)
  1  WARN   (warnings, execution allowed)
  2  BLOCK  (execution should be stopped)

Supported models:
  opus, sonnet, haiku          (Anthropic / Max plan quota)
  gpt-5.5, gpt-5.4             (ChatGPT Plus / 5h quota)
  gpt-4o, gpt-4o-mini          (OpenAI API / pay-per-use)

Example:
  echo '{"plan":[{"agent":"writer","task":"article","model":"opus","expected_chars":5500}],"parallelism":12}' \\
    | claude-subagent-budget
`.trim();
  process.stdout.write(help + '\n');
}

function fmtNum(n) {
  return Number(n).toLocaleString('en-US');
}
