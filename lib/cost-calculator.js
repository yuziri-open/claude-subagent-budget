#!/usr/bin/env node
/**
 * cost-calculator.js
 *
 * Combines token estimates with `model-pricing.json` to compute:
 *   - Anthropic Max plan 5h quota consumption (primary display)
 *   - ChatGPT Plus quota consumption (secondary)
 *   - USD / JPY (reference values for API-billed mode)
 *
 * Subscription users see quota %, while API-billed users see USD.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const PRICING_PATH = path.resolve(__dirname, '..', 'config', 'model-pricing.json');

/**
 * Load pricing config. Returns a safe fallback if missing.
 *
 * @returns {object}
 */
function loadPricing() {
  try {
    const raw = fs.readFileSync(PRICING_PATH, 'utf8');
    return JSON.parse(raw);
  } catch {
    return {
      user_plan: 'max_100',
      claude_max_plans: {},
      chatgpt_plans: {},
      models: {},
      exchange_rate_usd_jpy: 150,
    };
  }
}

/**
 * Compute cost / quota for a single agent task.
 *
 * @param {{ model: string, agent: string }} item
 * @param {{ input_tokens: number, output_tokens: number }} tokens
 * @param {object} pricing
 * @returns {{
 *   usd: number, jpy: number,
 *   anthropic_quota_used: number,
 *   anthropic_quota_key: string|null,
 *   chatgpt_quota_used: number,
 *   model_kind: 'anthropic-max'|'chatgpt-plus'|'api'|'unknown'
 * }}
 */
function calcAgentCost(item, tokens, pricing) {
  const modelKey = (item.model || '').toLowerCase();
  const modelDef = pricing.models[modelKey];
  const totalTokens = tokens.input_tokens + tokens.output_tokens;

  if (!modelDef) {
    // Unknown model — fall back to sonnet-equivalent quota tracking
    return {
      usd: 0, jpy: 0,
      anthropic_quota_used: totalTokens,
      anthropic_quota_key: 'sonnet',
      chatgpt_quota_used: 0,
      model_kind: 'unknown',
    };
  }

  // Anthropic models (opus / sonnet / haiku) → Max plan quota + USD reference
  if (modelDef.anthropic_quota_key) {
    const usd =
      (tokens.input_tokens / 1_000_000) * (modelDef.input_per_1m || 0) +
      (tokens.output_tokens / 1_000_000) * (modelDef.output_per_1m || 0);
    return {
      usd: Math.round(usd * 100) / 100,
      jpy: Math.round(usd * pricing.exchange_rate_usd_jpy),
      anthropic_quota_used: totalTokens,
      anthropic_quota_key: modelDef.anthropic_quota_key,
      chatgpt_quota_used: 0,
      model_kind: 'anthropic-max',
    };
  }

  // ChatGPT Plus subscription (e.g. gpt-5.5)
  if (modelDef.plan === 'chatgpt-plus') {
    return {
      usd: 0, jpy: 0,
      anthropic_quota_used: 0,
      anthropic_quota_key: null,
      chatgpt_quota_used: totalTokens,
      model_kind: 'chatgpt-plus',
    };
  }

  // Pure pay-per-use API model (e.g. gpt-4o)
  const usd =
    (tokens.input_tokens / 1_000_000) * (modelDef.input_per_1m || 0) +
    (tokens.output_tokens / 1_000_000) * (modelDef.output_per_1m || 0);
  return {
    usd: Math.round(usd * 100) / 100,
    jpy: Math.round(usd * pricing.exchange_rate_usd_jpy),
    anthropic_quota_used: 0,
    anthropic_quota_key: null,
    chatgpt_quota_used: 0,
    model_kind: 'api',
  };
}

/**
 * Compute totals for an entire plan, scaled by parallelism.
 *
 * @param {Array<{model:string, agent:string}>} plan
 * @param {Array<{agent:string, input_tokens:number, output_tokens:number}>} perAgentTokens
 * @param {number} parallelism
 * @returns {{
 *   anthropic_quota: { plan:string, tier_name:string, by_model: Record<string, {used:number, quota:number, pct:number}> },
 *   chatgpt_quota: { plan:string, tier_name:string, used:number, quota:number, pct:number } | null,
 *   total_usd: number, total_jpy: number,
 *   breakdown: Array<object>
 * }}
 */
function calcPlanCost(plan, perAgentTokens, parallelism) {
  const pricing = loadPricing();
  const p = Number(parallelism) || 1;
  const breakdown = [];
  let total_usd = 0;

  // Anthropic Max plan quota aggregation
  const userPlan = pricing.user_plan || 'max_100';
  const planConfig = (pricing.claude_max_plans || {})[userPlan] || null;
  const anthropicByModel = {};
  if (planConfig && planConfig['5h_token_quota']) {
    for (const m of Object.keys(planConfig['5h_token_quota'])) {
      anthropicByModel[m] = {
        used: 0,
        quota: planConfig['5h_token_quota'][m],
        pct: 0,
      };
    }
  }

  // ChatGPT Plus quota aggregation
  const chatgptPlan = (pricing.chatgpt_plans || {}).plus;
  const chatgptQuota = chatgptPlan ? chatgptPlan['5h_token_quota'] : 500000;
  let chatgptUsed = 0;

  for (let i = 0; i < plan.length; i++) {
    const item = plan[i];
    const tokens = perAgentTokens[i] || { input_tokens: 0, output_tokens: 0 };

    // Scale by parallelism (parallel execution multiplies total token consumption)
    const scaledTokens = {
      input_tokens: tokens.input_tokens * p,
      output_tokens: tokens.output_tokens * p,
    };

    const cost = calcAgentCost(item, scaledTokens, pricing);
    total_usd += cost.usd;

    if (cost.anthropic_quota_key && anthropicByModel[cost.anthropic_quota_key]) {
      anthropicByModel[cost.anthropic_quota_key].used += cost.anthropic_quota_used;
    }
    chatgptUsed += cost.chatgpt_quota_used;

    breakdown.push({
      agent: item.agent,
      model: item.model,
      usd: cost.usd,
      jpy: cost.jpy,
      anthropic_quota_used: cost.anthropic_quota_used,
      anthropic_quota_key: cost.anthropic_quota_key,
      chatgpt_quota_used: cost.chatgpt_quota_used,
      model_kind: cost.model_kind,
    });
  }

  for (const m of Object.keys(anthropicByModel)) {
    const entry = anthropicByModel[m];
    entry.pct = entry.quota > 0 ? Math.round((entry.used / entry.quota) * 1000) / 10 : 0;
  }

  const chatgpt = chatgptUsed > 0 ? {
    plan: 'plus',
    tier_name: chatgptPlan ? chatgptPlan.tier_name : 'ChatGPT Plus',
    used: chatgptUsed,
    quota: chatgptQuota,
    pct: chatgptQuota > 0 ? Math.round((chatgptUsed / chatgptQuota) * 1000) / 10 : 0,
  } : null;

  total_usd = Math.round(total_usd * 100) / 100;
  const total_jpy = Math.round(total_usd * pricing.exchange_rate_usd_jpy);

  return {
    anthropic_quota: {
      plan: userPlan,
      tier_name: planConfig ? planConfig.tier_name : 'Unknown plan',
      by_model: anthropicByModel,
    },
    chatgpt_quota: chatgpt,
    total_usd,
    total_jpy,
    breakdown,
  };
}

module.exports = { calcPlanCost, calcAgentCost, loadPricing };
