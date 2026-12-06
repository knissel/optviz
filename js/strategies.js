/**
 * Option Strategy Presets & Guided Learning Scenarios
 */
(function (global) {
  'use strict';

  let nextLegId = 1;
  function genId() {
    return 'leg_' + nextLegId++;
  }

  /**
   * Each strategy factory receives the primary anchor strike K and returns an array of legs.
   * Each leg: { id, type: 'call'|'put'|'stock', side: 1|-1, qty: number, strike: number, entryPrice: number|null }
   */
  const STRATEGIES = [
    {
      id: 'long_call',
      name: 'Long Call',
      category: 'Single Leg',
      bias: 'Bullish',
      summary: 'Unlimited upside with defined max risk (premium paid). Benefits from rising stock & rising IV; loses to Theta.',
      build: (K) => [
        { id: genId(), type: 'call', side: 1, qty: 1, strike: K, entryPrice: null },
      ],
    },
    {
      id: 'long_put',
      name: 'Long Put',
      category: 'Single Leg',
      bias: 'Bearish',
      summary: 'Profits when the stock drops below strike minus premium. Positive Vega, negative Delta, negative Theta.',
      build: (K) => [
        { id: genId(), type: 'put', side: 1, qty: 1, strike: K, entryPrice: null },
      ],
    },
    {
      id: 'short_call',
      name: 'Short Call',
      category: 'Single Leg',
      bias: 'Bearish / Neutral',
      summary: 'Collects upfront premium and earns positive Theta daily, but carries unlimited upside risk if stock rallies.',
      build: (K) => [
        { id: genId(), type: 'call', side: -1, qty: 1, strike: K, entryPrice: null },
      ],
    },
    {
      id: 'short_put',
      name: 'Cash-Secured Put',
      category: 'Single Leg',
      bias: 'Bullish / Neutral',
      summary: 'Collects premium to potentially buy stock at strike K. Positive Delta & Theta, negative Vega & Gamma.',
      build: (K) => [
        { id: genId(), type: 'put', side: -1, qty: 1, strike: K, entryPrice: null },
      ],
    },
    {
      id: 'covered_call',
      name: 'Covered Call',
      category: 'Stock + Option',
      bias: 'Mildly Bullish',
      summary: 'Long 100 shares + Short OTM Call. Generates Theta income and cushions small dips while capping upside above K.',
      build: (K) => [
        { id: genId(), type: 'stock', side: 1, qty: 1, strike: K, entryPrice: null },
        { id: genId(), type: 'call', side: -1, qty: 1, strike: K + 5, entryPrice: null },
      ],
    },
    {
      id: 'protective_put',
      name: 'Protective Put',
      category: 'Stock + Option',
      bias: 'Bullish (Hedged)',
      summary: 'Long 100 shares + Long OTM Put. Acts like portfolio insurance with a hard floor on downside losses.',
      build: (K) => [
        { id: genId(), type: 'stock', side: 1, qty: 1, strike: K, entryPrice: null },
        { id: genId(), type: 'put', side: 1, qty: 1, strike: Math.max(5, K - 5), entryPrice: null },
      ],
    },
    {
      id: 'bull_call_spread',
      name: 'Bull Call Spread',
      category: 'Vertical Spread',
      bias: 'Bullish',
      summary: 'Long lower-strike Call + Short higher-strike Call. Reduces upfront cost, Theta drag, and IV exposure.',
      build: (K) => [
        { id: genId(), type: 'call', side: 1, qty: 1, strike: Math.max(5, K - 5), entryPrice: null },
        { id: genId(), type: 'call', side: -1, qty: 1, strike: K + 5, entryPrice: null },
      ],
    },
    {
      id: 'bear_put_spread',
      name: 'Bear Put Spread',
      category: 'Vertical Spread',
      bias: 'Bearish',
      summary: 'Long higher-strike Put + Short lower-strike Put. Capped risk and reward for a measured downside move.',
      build: (K) => [
        { id: genId(), type: 'put', side: 1, qty: 1, strike: K + 5, entryPrice: null },
        { id: genId(), type: 'put', side: -1, qty: 1, strike: Math.max(5, K - 5), entryPrice: null },
      ],
    },
    {
      id: 'long_straddle',
      name: 'Long Straddle',
      category: 'Volatility',
      bias: 'Big Move (Either Way)',
      summary: 'Long ATM Call + Long ATM Put at strike K. Starts near Delta-neutral; profits from big stock moves or IV spikes.',
      build: (K) => [
        { id: genId(), type: 'call', side: 1, qty: 1, strike: K, entryPrice: null },
        { id: genId(), type: 'put', side: 1, qty: 1, strike: K, entryPrice: null },
      ],
    },
    {
      id: 'long_strangle',
      name: 'Long Strangle',
      category: 'Volatility',
      bias: 'Big Move (Cheaper)',
      summary: 'Long OTM Call + Long OTM Put. Cheaper than a straddle with lower Theta burn, but needs a bigger stock move.',
      build: (K) => [
        { id: genId(), type: 'call', side: 1, qty: 1, strike: K + 8, entryPrice: null },
        { id: genId(), type: 'put', side: 1, qty: 1, strike: Math.max(5, K - 8), entryPrice: null },
      ],
    },
    {
      id: 'iron_condor',
      name: 'Iron Condor',
      category: 'Income / Range',
      bias: 'Range-Bound',
      summary: 'Short OTM Put & Call spreads. Collects premium, earns positive Theta, and benefits from falling IV (short Vega).',
      build: (K) => [
        { id: genId(), type: 'put', side: 1, qty: 1, strike: Math.max(5, K - 15), entryPrice: null },
        { id: genId(), type: 'put', side: -1, qty: 1, strike: Math.max(10, K - 8), entryPrice: null },
        { id: genId(), type: 'call', side: -1, qty: 1, strike: K + 8, entryPrice: null },
        { id: genId(), type: 'call', side: 1, qty: 1, strike: K + 15, entryPrice: null },
      ],
    },
    {
      id: 'long_butterfly',
      name: 'Long Call Butterfly',
      category: 'Pin / Precision',
      bias: 'Pin at Strike',
      summary: 'Long 1 low Call, Short 2 mid Calls, Long 1 high Call. Low cost, high reward if stock pins near K at expiry.',
      build: (K) => [
        { id: genId(), type: 'call', side: 1, qty: 1, strike: Math.max(5, K - 10), entryPrice: null },
        { id: genId(), type: 'call', side: -1, qty: 2, strike: K, entryPrice: null },
        { id: genId(), type: 'call', side: 1, qty: 1, strike: K + 10, entryPrice: null },
      ],
    },
  ];

  /**
   * Guided Interactive Concept Presets — one click configures entry + current state
   * to demonstrate a classic real-world options phenomenon.
   */
  const SCENARIOS = [
    {
      id: 'earnings_event_cliff',
      label: '⚡ Earnings Event Cliff',
      badge: 'Event',
      color: 'amber',
      description: 'Event mode ON: Earnings at 15 DTE (±8% move) on a 35 DTE Call. Hit ▶ Play on DTE to watch IV creep UP before earnings, slow decay vs smooth BS, then plunge off a cliff the day after!',
      strategyId: 'long_call',
      entry: { S: 100, K: 100, dte: 35, iv: 28, r: 4.5, q: 0 },
      current: { S: 100, K: 100, dte: 35, iv: 28, r: 4.5, q: 0 },
      event: { enabled: true, dte: 15, movePct: 8 },
      activeGreek: 'theta',
      activeLab: 'time',
    },
    {
      id: 'earnings_iv_crush',
      label: 'Earnings IV Crush',
      badge: 'Vega',
      color: 'violet',
      description: 'Bought an ATM Call before earnings at 70% IV. Stock even rose +$3, yet IV crashed to 25% — watch Vega wipe out the gain!',
      strategyId: 'long_call',
      entry: { S: 100, K: 100, dte: 21, iv: 70, r: 4.5, q: 0 },
      current: { S: 103, K: 100, dte: 20, iv: 25, r: 4.5, q: 0 },
      activeGreek: 'vega',
      activeLab: 'iv',
    },
    {
      id: 'gamma_explosion',
      label: 'Gamma Pin at Expiry',
      badge: 'Gamma',
      color: 'amber',
      description: 'With only 2 days left right at the $100 strike, Delta turns into a vertical cliff and Gamma skyrockets!',
      strategyId: 'long_call',
      entry: { S: 100, K: 100, dte: 30, iv: 30, r: 4.5, q: 0 },
      current: { S: 100, K: 100, dte: 2, iv: 30, r: 4.5, q: 0 },
      activeGreek: 'gamma',
      activeLab: 'time',
    },
    {
      id: 'theta_cliff',
      label: 'Theta Acceleration',
      badge: 'Theta',
      color: 'rose',
      description: 'An ATM Call held from 45 DTE down to 12 DTE with the stock flat. Check the Time Decay tab to see the accelerating curve.',
      strategyId: 'long_call',
      entry: { S: 100, K: 100, dte: 45, iv: 35, r: 4.5, q: 0 },
      current: { S: 100, K: 100, dte: 12, iv: 35, r: 4.5, q: 0 },
      activeGreek: 'theta',
      activeLab: 'time',
    },
    {
      id: 'delta_neutral_straddle',
      label: 'Delta-Neutral Straddle',
      badge: 'Delta',
      color: 'sky',
      description: 'ATM Call + Put starts near 0 Delta. Drag Stock Price either way and watch Gamma build Delta in your favor!',
      strategyId: 'long_straddle',
      entry: { S: 100, K: 100, dte: 45, iv: 32, r: 4.5, q: 0 },
      current: { S: 100, K: 100, dte: 45, iv: 32, r: 4.5, q: 0 },
      activeGreek: 'delta',
      activeLab: 'heatmap_time',
    },
    {
      id: 'condor_income',
      label: 'Iron Condor Theta Harvest',
      badge: 'Income',
      color: 'emerald',
      description: 'Short volatility range trade: 20 days passed with stock calm and IV slightly down — watch positive Theta & short Vega pay off.',
      strategyId: 'iron_condor',
      entry: { S: 100, K: 100, dte: 45, iv: 38, r: 4.5, q: 0 },
      current: { S: 101, K: 100, dte: 25, iv: 30, r: 4.5, q: 0 },
      activeGreek: 'theta',
      activeLab: 'heatmap_time',
    },
    {
      id: 'deep_itm_leaps',
      label: 'Deep ITM Stock Replacement',
      badge: 'LEAPS',
      color: 'teal',
      description: 'A 180-DTE $80 Call when stock is $100 has ~0.85 Delta, very little extrinsic value, and behaves closely like owning 85 shares.',
      strategyId: 'long_call',
      entry: { S: 100, K: 80, dte: 180, iv: 30, r: 4.5, q: 0 },
      current: { S: 100, K: 80, dte: 180, iv: 30, r: 4.5, q: 0 },
      activeGreek: 'delta',
      activeLab: 'time',
    },
  ];

  function getStrategy(id) {
    return STRATEGIES.find((s) => s.id === id) || STRATEGIES[0];
  }

  /**
   * Re-price all legs' entryPrice using the given baseline market parameters (and optional event variance).
   * Preserves user-entered custom cost basis (leg.manualEntry === true) unless forceAll is true.
   */
  function syncLegEntries(legs, entryParams, eventCfg = null, forceAll = false) {
    const M = global.OptViz.Math;
    const baseDte = entryParams.dte;
    return legs.map((leg) => {
      if (leg.manualEntry && !forceAll && leg.entryPrice != null) {
        return leg;
      }
      const legDte = Math.max(0, baseDte + (leg.dteOffset || 0));
      const sigma = M.effectiveSigma(entryParams.iv, legDte, eventCfg);
      const m = M.priceLeg({
        type: leg.type,
        S: entryParams.S,
        K: leg.strike,
        T: legDte / 365,
        sigma: Math.max(0.005, sigma + (leg.ivOffset || 0)),
        r: entryParams.r / 100,
        q: entryParams.q / 100,
      });
      return {
        ...leg,
        entryPrice: Number(m.price.toFixed(4)),
      };
    });
  }

  global.OptViz = global.OptViz || {};
  global.OptViz.Strategies = {
    STRATEGIES,
    SCENARIOS,
    getStrategy,
    syncLegEntries,
    genId,
  };
})(window);
