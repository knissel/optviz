/**
 * OptViz Application Controller
 * Manages reactive state, sliders, canvas drag-scrubbing, time-lapse animation, and live educational insights.
 */
(function (global) {
  'use strict';

  const M = global.OptViz.Math;
  const Strat = global.OptViz.Strategies;
  const Charts = global.OptViz.Charts;

  const state = {
    theme: 'dark',
    mainView: 'analyzer', // 'analyzer' | 'grid'
    strategyId: 'long_call',
    activeScenarioId: null,
    perContract: true,
    liveContractMode: false, // false = Simulate Move (locked entry), true = Live Contract (auto-reprice entry)
    payoffMode: 'pnl', // 'pnl' | 'value'
    showTimeSlices: true,
    showProbBell: true,
    activeGreek: 'all', // 'all' | 'delta' | 'gamma' | 'theta' | 'vega' | 'rho'
    activeLab: 'time', // 'time' | 'iv' | 'heatmap_time' | 'heatmap_iv'
    surfaceMetric: 'pnl', // 'pnl' | 'value' | 'delta' | 'gamma' | 'theta' | 'vega'
    surfaceYAxis: 'time', // 'time' | 'iv'

    // Live simulation parameters
    S: 100,
    K: 100,
    dte: 45,
    iv: 32,
    r: 4.5,
    q: 0,

    // Baseline entry parameters
    entry: { S: 100, K: 100, dte: 45, iv: 32, r: 4.5, q: 0 },

    // Event / Earnings variance simulator
    event: { enabled: false, dte: 15, movePct: 8 },

    // Anchor expiration date (YYYY-MM-DD) for showing exact future calendar simulation dates
    anchorExpDate: null,
    todayAnchorDte: 45,

    legs: [],
    isPlayingTime: false,
  };

  let payoffHoverX = null;
  let greekHoverPos = null;
  let labHoverX = null;
  let payoffMeta = null;
  let labMeta = null;
  let timeAnimTimer = null;

  const $ = (id) => document.getElementById(id);

  function initStrategy(strategyId, anchorK = state.K, entryOverride = null) {
    const strat = Strat.getStrategy(strategyId);
    state.strategyId = strat.id;
    state.K = anchorK;
    if (entryOverride) {
      state.entry = { ...entryOverride };
    } else {
      state.entry = {
        S: state.S,
        K: state.K,
        dte: state.dte,
        iv: state.iv,
        r: state.r,
        q: state.q,
      };
    }
    state.anchorExpDate = null;
    state.todayAnchorDte = state.entry.dte;
    const rawLegs = strat.build(state.K);
    state.legs = Strat.syncLegEntries(rawLegs, state.entry, state.event, true);
    $('strategySelect').value = strat.id;
    $('strategyBias').textContent = strat.bias;
    $('strategySummary').textContent = strat.summary;
    renderLegsList();
  }

  function shiftAllStrikes(newK) {
    const deltaK = newK - state.K;
    state.K = newK;
    state.entry.K = newK;
    state.legs = state.legs.map((leg) => {
      if (leg.type === 'stock') return leg;
      return {
        ...leg,
        strike: Math.max(1, Math.round((leg.strike + deltaK) * 2) / 2),
      };
    });
    // Changing strike chooses a different contract, so reprice entry at baseline entry conditions
    state.legs = Strat.syncLegEntries(state.legs, state.entry, state.event);
    renderLegsList();
  }

  function syncIfLiveMode() {
    if (state.liveContractMode) {
      state.entry = {
        S: state.S,
        K: state.K,
        dte: state.dte,
        iv: state.iv,
        r: state.r,
        q: state.q,
      };
      state.legs = Strat.syncLegEntries(state.legs, state.entry, state.event);
    }
  }

  function populateStrategyDropdown() {
    const sel = $('strategySelect');
    const byCat = {};
    Strat.STRATEGIES.forEach((s) => {
      if (!byCat[s.category]) byCat[s.category] = [];
      byCat[s.category].push(s);
    });
    sel.innerHTML = '';
    Object.keys(byCat).forEach((cat) => {
      const grp = document.createElement('optgroup');
      grp.label = cat;
      byCat[cat].forEach((s) => {
        const opt = document.createElement('option');
        opt.value = s.id;
        opt.textContent = s.name;
        grp.appendChild(opt);
      });
      sel.appendChild(grp);
    });
  }

  function populateScenarios() {
    const wrap = $('scenarioPills');
    wrap.innerHTML = '';
    Strat.SCENARIOS.forEach((sc) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'scenario-pill';
      btn.dataset.scenarioId = sc.id;
      btn.title = sc.description;
      btn.innerHTML = `<span class="sc-tag ${sc.color}">${sc.badge}</span><span>${sc.label}</span>`;
      btn.addEventListener('click', () => applyScenario(sc));
      wrap.appendChild(btn);
    });
  }

  function applyScenario(sc) {
    stopTimeAnimation();
    state.activeScenarioId = sc.id;
    state.liveContractMode = false;
    $('btnModeHold').classList.add('active');
    $('btnModeLive').classList.remove('active');

    state.S = sc.current.S;
    state.K = sc.current.K;
    state.dte = sc.current.dte;
    state.iv = sc.current.iv;
    state.r = sc.current.r;
    state.q = sc.current.q;

    if (sc.event) {
      state.event = { ...sc.event };
    } else {
      state.event.enabled = false;
    }

    initStrategy(sc.strategyId, sc.entry.K, sc.entry);

    if (sc.activeGreek) {
      setActiveGreek(sc.activeGreek);
    }
    if (sc.activeLab) {
      setActiveLab(sc.activeLab);
    }

    syncSliderInputs();
    updateScenarioPillHighlight();
    renderAll();
  }

  function updateScenarioPillHighlight() {
    document.querySelectorAll('.scenario-pill').forEach((el) => {
      el.classList.toggle('active', el.dataset.scenarioId === state.activeScenarioId);
    });
  }

  function renderLegsList() {
    const list = $('legsList');
    list.innerHTML = '';

    state.legs.forEach((leg, idx) => {
      const row = document.createElement('div');
      row.className = 'leg-row';

      const sideBtn = document.createElement('button');
      sideBtn.type = 'button';
      sideBtn.className = 'leg-side ' + (leg.side === 1 ? 'long' : 'short');
      sideBtn.textContent = leg.side === 1 ? 'BUY' : 'SELL';
      sideBtn.title = 'Toggle Long / Short';
      sideBtn.addEventListener('click', () => {
        leg.side = leg.side === 1 ? -1 : 1;
        state.activeScenarioId = null;
        renderLegsList();
        renderAll();
      });

      const typeSel = document.createElement('select');
      typeSel.className = 'leg-select';
      ['call', 'put', 'stock'].forEach((t) => {
        const o = document.createElement('option');
        o.value = t;
        o.textContent = t === 'call' ? 'Call' : t === 'put' ? 'Put' : 'Stock';
        if (leg.type === t) o.selected = true;
        typeSel.appendChild(o);
      });
      typeSel.addEventListener('change', () => {
        leg.type = typeSel.value;
        state.activeScenarioId = null;
        state.legs = Strat.syncLegEntries(state.legs, state.entry);
        renderLegsList();
        renderAll();
      });

      const qtyInp = document.createElement('input');
      qtyInp.type = 'number';
      qtyInp.min = '1';
      qtyInp.max = '50';
      qtyInp.step = '1';
      qtyInp.className = 'leg-input';
      qtyInp.value = leg.qty;
      qtyInp.title = 'Quantity';
      qtyInp.addEventListener('input', () => {
        leg.qty = Math.max(1, parseInt(qtyInp.value, 10) || 1);
        state.activeScenarioId = null;
        renderAll();
      });

      const strikeInp = document.createElement('input');
      strikeInp.type = 'number';
      strikeInp.min = '1';
      strikeInp.max = '2000';
      strikeInp.step = '0.5';
      strikeInp.className = 'leg-input';
      strikeInp.value = leg.type === 'stock' ? state.entry.S : leg.strike;
      strikeInp.disabled = leg.type === 'stock';
      strikeInp.title = leg.type === 'stock' ? 'Stock price' : 'Strike Price ($)';
      strikeInp.addEventListener('input', () => {
        const v = parseFloat(strikeInp.value);
        if (!isNaN(v) && v > 0) {
          leg.strike = v;
          state.activeScenarioId = null;
          state.legs = Strat.syncLegEntries(state.legs, state.entry, state.event);
          renderLegsList();
          renderAll();
        }
      });

      const paidInp = document.createElement('input');
      paidInp.type = 'number';
      paidInp.min = '0';
      paidInp.max = '5000';
      paidInp.step = '0.05';
      paidInp.className = 'leg-input paid-input' + (leg.manualEntry ? ' manual' : '');
      paidInp.value = leg.entryPrice != null ? Number(leg.entryPrice).toFixed(2) : '0.00';
      paidInp.title = leg.manualEntry
        ? 'Custom Paid Price ($/share) — locked against slider moves'
        : 'Entry Price ($/share) — edit to enter what you paid!';
      paidInp.addEventListener('input', () => {
        const v = parseFloat(paidInp.value);
        if (!isNaN(v) && v >= 0) {
          leg.entryPrice = v;
          leg.manualEntry = true;
          paidInp.classList.add('manual');
          // Lock entry mode so user's paid price stays fixed while simulating future moves
          state.liveContractMode = false;
          $('btnModeHold').classList.add('active');
          $('btnModeLive').classList.remove('active');
          renderAll();
        }
      });

      const rmBtn = document.createElement('button');
      rmBtn.type = 'button';
      rmBtn.className = 'leg-remove';
      rmBtn.textContent = '×';
      rmBtn.title = 'Remove leg';
      rmBtn.disabled = state.legs.length <= 1;
      rmBtn.addEventListener('click', () => {
        if (state.legs.length <= 1) return;
        state.legs.splice(idx, 1);
        state.activeScenarioId = null;
        renderLegsList();
        renderAll();
      });

      row.append(sideBtn, typeSel, qtyInp, strikeInp, paidInp, rmBtn);
      list.appendChild(row);
    });
  }

  function syncSliderInputs() {
    // Expand slider bounds smoothly if user enters custom high/low prices
    const sMin = Math.max(1, Math.min(50, Math.floor((state.S * 0.5) / 5) * 5));
    const sMax = Math.max(150, Math.ceil((state.S * 1.5) / 5) * 5);
    $('sliderS').min = sMin;
    $('sliderS').max = sMax;
    $('sliderS').value = state.S;
    $('inputS').value = Number(state.S.toFixed(2));

    const kMin = Math.max(5, Math.min(60, Math.floor((state.K * 0.6) / 5) * 5));
    const kMax = Math.max(140, Math.ceil((state.K * 1.4) / 5) * 5);
    $('sliderK').min = kMin;
    $('sliderK').max = kMax;
    $('sliderK').value = state.K;
    $('inputK').value = state.K;

    $('sliderDte').value = state.dte > 0 && state.dte < 1 ? 0 : Math.round(state.dte);
    $('inputDte').value = state.dte > 0 && state.dte < 1 ? Number(state.dte.toFixed(2)) : Math.round(state.dte);

    $('sliderIv').value = Math.round(state.iv);
    $('inputIv').value = Number(state.iv.toFixed(1));

    $('sliderR').value = state.r;
    $('inputR').value = state.r;

    $('sliderQ').value = state.q;
    $('inputQ').value = state.q;
    $('ratesSummary').textContent = `(r ${state.r.toFixed(1)}% · q ${state.q.toFixed(1)}%)`;

    // Event controls sync
    $('chkEventMode').checked = state.event.enabled;
    $('eventControls').classList.toggle('hidden', !state.event.enabled);
    $('effIvBanner').classList.toggle('hidden', !state.event.enabled);
    $('labelIv').innerHTML = state.event.enabled
      ? 'Base IV <span class="sym">(Non-Event)</span>'
      : 'Implied Volatility <span class="sym">(IV)</span>';
    $('sliderEventDte').value = state.event.dte;
    $('inputEventDte').value = state.event.dte;
    $('sliderEventMove').value = state.event.movePct;
    $('inputEventMove').value = state.event.movePct;
  }

  function setActiveGreek(key) {
    state.activeGreek = key;
    document.querySelectorAll('[data-greek-tab]').forEach((b) => {
      b.classList.toggle('active', b.dataset.greekTab === key);
    });
    document.querySelectorAll('.greek-card').forEach((c) => {
      c.classList.toggle('active', c.dataset.greek === key || (key === 'all' && c.dataset.greek === 'delta'));
    });
  }

  function setActiveLab(key) {
    state.activeLab = key;
    document.querySelectorAll('[data-lab-tab]').forEach((b) => {
      b.classList.toggle('active', b.dataset.labTab === key);
    });
    const isHeatmap = key.startsWith('heatmap');
    $('labCanvasWrap').classList.toggle('hidden', isHeatmap);
    $('heatmapWrap').classList.toggle('hidden', !isHeatmap);
  }

  function updateKPIsAndGreeks() {
    const mult = state.perContract ? 100 : 1;
    const effSigma = M.effectiveSigma(state.iv, state.dte, state.event);
    const effIvPct = effSigma * 100;
    const params = {
      S: state.S,
      T: state.dte / 365,
      sigma: effSigma,
      r: state.r / 100,
      q: state.q / 100,
    };

    const ev = M.evaluatePosition(state.legs, params);
    const { minS, maxS } = Charts.computeSpotRange(state);
    const breakevens = M.findBreakevens(state.legs, params, minS, maxS);
    const pop = M.computeProbabilityOfProfit(state.legs, params, minS, maxS);
    const extremes = M.computeExpiryExtremes(state.legs, params);

    // Event UI banners & readouts
    const evPill = $('eventStatePill');
    if (state.event.enabled) {
      const ivAdd = effIvPct - state.iv;
      $('effIvVal').textContent = effIvPct.toFixed(1) + '%';
      if (state.dte >= state.event.dte && state.dte > 0) {
        const daysAway = Math.round(state.dte - state.event.dte);
        $('effIvDelta').textContent = `(+${ivAdd.toFixed(1)}% event premium)`;
        evPill.textContent = daysAway === 0 ? '⚡ Event Tonight!' : `In ${daysAway}d`;
        evPill.className = 'badge warn';
      } else {
        $('effIvDelta').textContent = '(Event passed → IV crushed!)';
        evPill.textContent = 'Passed (Crushed)';
        evPill.className = 'badge neutral';
      }

      // Compute exact overnight event cliff drop at eventDte -> eventDte - 0.01
      const preEvSig = M.effectiveSigma(state.iv, state.event.dte, state.event);
      const postEvSig = Math.max(0.005, state.iv / 100);
      const vPre = M.evaluatePosition(state.legs, {
        S: state.S,
        T: state.event.dte / 365,
        sigma: preEvSig,
        r: state.r / 100,
        q: state.q / 100,
      }).value;
      const vPost = M.evaluatePosition(state.legs, {
        S: state.S,
        T: Math.max(0, state.event.dte - 0.01) / 365,
        sigma: postEvSig,
        r: state.r / 100,
        q: state.q / 100,
      }).value;
      const cliffDiff = (vPost - vPre) * mult;
      const cliffEl = $('eventCliffDrop');
      cliffEl.textContent = Charts.fmtSignedCurrency(cliffDiff);
      cliffEl.className = 'mono ' + (cliffDiff >= 0 ? 'pos' : 'neg');

      const effThetaDay = M.effectiveDailyTheta(state.legs, {
        S: state.S,
        dte: state.dte,
        baseIvPct: state.iv,
        r: state.r / 100,
        q: state.q / 100,
        eventCfg: state.event,
      });
      $('eventThetaCompare').textContent = `${Charts.fmtSignedCurrency(effThetaDay * mult)} / ${Charts.fmtSignedCurrency(ev.theta * mult)}`;
    } else {
      evPill.textContent = 'Off';
      evPill.className = 'badge neutral';
    }

    const pnl = ev.pnl * mult;
    const val = ev.value * mult;
    const cost = ev.entryCost * mult;
    const intr = ev.intrinsic * mult;
    const extr = ev.extrinsic * mult;

    // P&L KPI
    const pnlEl = $('kpiPnl');
    pnlEl.textContent = Charts.fmtSignedCurrency(pnl);
    pnlEl.className = 'kpi-value mono ' + (pnl > 0.004 ? 'pos' : pnl < -0.004 ? 'neg' : '');

    const denom = Math.abs(cost);
    const roi = denom > 0.01 ? (pnl / denom) * 100 : 0;
    $('kpiPnlSub').textContent =
      denom > 0.01
        ? `${roi >= 0 ? '+' : ''}${roi.toFixed(1)}% vs entry (${cost >= 0 ? 'debit' : 'credit'})`
        : 'Zero net entry cost';

    // Value & Intrinsic/Extrinsic Bar
    $('kpiValue').textContent = Charts.fmtCurrency(val);
    const absIntr = Math.abs(intr);
    const absExtr = Math.abs(extr);
    const totalMag = Math.max(0.0001, absIntr + absExtr);
    const intrPct = (absIntr / totalMag) * 100;
    const extrPct = 100 - intrPct;
    $('barIntrinsic').style.width = intrPct.toFixed(1) + '%';
    $('barExtrinsic').style.width = extrPct.toFixed(1) + '%';
    $('kpiAnatomySub').textContent = `Intr ${Charts.fmtCurrency(intr)} (${intrPct.toFixed(0)}%) · Extr ${Charts.fmtCurrency(extr)} (${extrPct.toFixed(0)}%)`;

    // Moneyness Badge (meaningful for single option leg; shows structure status for multi-leg)
    const badge = $('moneynessBadge');
    const optLegs = state.legs.filter((l) => l.type !== 'stock');
    if (optLegs.length === 1 && state.legs.length === 1) {
      const leg = optLegs[0];
      const pctDiff = ((state.S - leg.strike) / leg.strike) * 100;
      const isCall = leg.type === 'call';
      const isAtm = Math.abs(pctDiff) <= 1.2;
      const isItm = isCall ? state.S > leg.strike : state.S < leg.strike;
      if (isAtm) {
        badge.textContent = 'ATM';
        badge.className = 'pill-mini';
      } else if (isItm) {
        badge.textContent = `ITM ${Math.abs(pctDiff).toFixed(1)}%`;
        badge.className = 'pill-mini itm';
      } else {
        badge.textContent = `OTM ${Math.abs(pctDiff).toFixed(1)}%`;
        badge.className = 'pill-mini otm';
      }
    } else {
      badge.textContent = `${state.legs.length} Legs`;
      badge.className = 'pill-mini';
    }

    // Max Profit / Max Loss / Breakevens
    $('kpiMaxProfit').textContent = extremes.unlimitedProfit
      ? 'Unlimited'
      : Charts.fmtSignedCurrency(extremes.maxProfit * mult);
    $('kpiMaxLoss').textContent = extremes.unlimitedLoss
      ? 'Unlimited'
      : Charts.fmtSignedCurrency(extremes.maxLoss * mult);
    $('kpiBreakevens').textContent =
      breakevens.length > 0
        ? 'Breakeven: ' + breakevens.map((b) => '$' + b.toFixed(2)).join(', ')
        : 'Breakeven: None in range';

    // PoP & Expected Move
    $('kpiPop').textContent = (pop * 100).toFixed(1) + '%';
    const expMove = state.S * effSigma * Math.sqrt(Math.max(0, state.dte) / 365);
    const expMovePct = state.S > 0 ? (expMove / state.S) * 100 : 0;
    $('kpiExpectedMove').textContent = `1σ move: ±$${expMove.toFixed(2)} (±${expMovePct.toFixed(1)}%)`;

    // Entry Baseline card
    const entryEffIv = M.effectiveSigma(state.entry.iv, state.entry.dte, state.event) * 100;
    const hasManualCost = state.legs.some((l) => l.manualEntry);
    $('entryMeta').textContent = hasManualCost
      ? `Custom Paid Cost Basis · Today ${Math.round(state.todayAnchorDte)} DTE`
      : `Entry @ S $${state.entry.S.toFixed(1)} · ${Math.round(state.entry.dte)} DTE · ${entryEffIv.toFixed(0)}% IV`;
    $('entryCostVal').textContent =
      cost >= 0
        ? Charts.fmtCurrency(cost) + ' Debit'
        : Charts.fmtCurrency(Math.abs(cost)) + ' Credit';
    const eBadge = $('entryBadge');
    if (hasManualCost) {
      eBadge.textContent = 'My Paid $';
      eBadge.className = 'badge warn';
    } else if (state.liveContractMode) {
      eBadge.textContent = 'Live Auto';
      eBadge.className = 'badge live';
    } else {
      eBadge.textContent = 'Locked';
      eBadge.className = 'badge neutral';
    }

    // Future calendar date readout under DTE slider
    updateSimDateReadout();

    // Greeks Cards
    $('gDelta').textContent = (ev.delta >= 0 ? '+' : '') + ev.delta.toFixed(3);
    $('gDeltaHint').textContent = `${Charts.fmtSignedCurrency(ev.delta * mult)} per +$1 stock (${Math.round(ev.delta * mult)} sh eq.)`;

    $('gGamma').textContent = ev.gamma.toFixed(4);
    $('gGammaHint').textContent = `Δ shifts ${(ev.gamma >= 0 ? '+' : '') + ev.gamma.toFixed(3)} per +$1`;

    const effThetaDay = state.event.enabled
      ? M.effectiveDailyTheta(state.legs, {
          S: state.S,
          dte: state.dte,
          baseIvPct: state.iv,
          r: state.r / 100,
          q: state.q / 100,
          eventCfg: state.event,
        })
      : ev.theta;

    $('gTheta').textContent = Charts.fmtSignedCurrency(effThetaDay * mult);
    if (state.event.enabled && state.dte === state.event.dte) {
      $('gThetaHint').textContent = `⚡ Overnight cliff! (BS: ${Charts.fmtSignedCurrency(ev.theta * mult)})`;
    } else if (state.event.enabled && state.dte > state.event.dte) {
      $('gThetaHint').textContent = `event-adj/day (BS: ${Charts.fmtSignedCurrency(ev.theta * mult)})`;
    } else {
      $('gThetaHint').textContent = `${ev.theta >= 0 ? 'earns' : 'loses'} daily from time`;
    }

    $('gVega').textContent = Charts.fmtSignedCurrency(ev.vega * mult);
    $('gVegaHint').textContent = `per +1% IV increase`;

    $('gRho').textContent = Charts.fmtSignedCurrency(ev.rho * mult);
    $('gRhoHint').textContent = `per +1% rate rise`;

    // 2nd-order Greeks
    $('gVanna').textContent = (ev.vanna >= 0 ? '+' : '') + ev.vanna.toFixed(4);
    $('gCharm').textContent = (ev.charm >= 0 ? '+' : '') + ev.charm.toFixed(4);

    updateExplainer(ev, mult, intrPct, extrPct, expMove, effIvPct, effThetaDay);
  }

  function updateExplainer(ev, mult, intrPct, extrPct, expMove, effIvPct, effThetaDay) {
    const activeSc = Strat.SCENARIOS.find((s) => s.id === state.activeScenarioId);
    const deltaDollars = ev.delta * mult;
    const thetaDollars = effThetaDay * mult;
    const bsThetaDollars = ev.theta * mult;
    const vegaDollars = ev.vega * mult;

    const dirWord =
      Math.abs(ev.delta) < 0.08
        ? 'nearly <strong>Delta-neutral</strong> (little immediate bias to small stock moves)'
        : ev.delta > 0
          ? `<strong>net bullish</strong> (acting like owning roughly <strong>${Math.round(ev.delta * mult)}</strong> ${state.perContract ? 'shares' : 'share-units'})`
          : `<strong>net bearish</strong> (acting like shorting roughly <strong>${Math.abs(Math.round(ev.delta * mult))}</strong> ${state.perContract ? 'shares' : 'share-units'})`;

    const gammaNote =
      Math.abs(ev.gamma) > 0.05
        ? `<strong>High Gamma (${ev.gamma.toFixed(3)})</strong> means your Delta is changing rapidly right now — small moves near strike create big acceleration.`
        : `Gamma is <strong>${ev.gamma.toFixed(4)}</strong>, so Delta shifts gradually as the stock moves.`;

    let timeNote;
    if (state.dte === 0) {
      timeNote = `At <strong>Expiration (0 DTE)</strong>, all extrinsic value has vanished — only pure intrinsic payoff remains.`;
    } else if (state.event.enabled && state.dte > state.event.dte) {
      const daysToEvent = Math.round(state.dte - state.event.dte);
      timeNote = `<strong>Pre-Event (${daysToEvent}d until event):</strong> Only base variance decays right now — effective daily decay is <strong>${Charts.fmtSignedCurrency(thetaDollars)}/day</strong> vs naive BS <strong>${Charts.fmtSignedCurrency(bsThetaDollars)}/day</strong> because rising IV cushions the drop.`;
    } else if (state.event.enabled && state.dte === state.event.dte) {
      timeNote = `<strong>⚡ Event Night (${state.dte} DTE):</strong> The ±${state.event.movePct}% event variance drops out tomorrow! Overnight value change at flat spot is <strong>${Charts.fmtSignedCurrency(thetaDollars)}</strong> (deferred Theta + IV crush all at once).`;
    } else if (state.event.enabled && state.dte < state.event.dte) {
      timeNote = `<strong>Post-Event (${Math.round(state.dte)} DTE):</strong> Event variance is gone and IV crushed down to base <strong>${state.iv.toFixed(0)}%</strong>. Normal Black-Scholes decay resumes at <strong>${Charts.fmtSignedCurrency(thetaDollars)}/day</strong>.`;
    } else {
      timeNote = `With <strong>${Math.round(state.dte)} DTE</strong> left, <strong>${extrPct.toFixed(0)}%</strong> of position value is extrinsic (time + volatility) premium. Time decay ${
        thetaDollars >= 0 ? 'works <strong>for you</strong>' : 'costs you'
      } <strong>${Charts.fmtSignedCurrency(thetaDollars)}/day</strong>.`;
    }

    const ivDiff = state.iv - state.entry.iv;
    const ivMoveText =
      Math.abs(ivDiff) >= 1 && !state.liveContractMode
        ? ` Base IV shifted <strong>${ivDiff > 0 ? '+' : ''}${ivDiff.toFixed(0)}%</strong> since entry.`
        : '';

    const volNote = state.event.enabled
      ? `<strong>Effective IV is ${effIvPct.toFixed(1)}%</strong> (base ${state.iv.toFixed(0)}% + ${state.dte >= state.event.dte ? `±${state.event.movePct}% event` : 'event passed'}). 1σ move is ±$${expMove.toFixed(2)}, and +1% IV moves P&L by <strong>${Charts.fmtSignedCurrency(vegaDollars)}</strong>.`
      : `At <strong>${state.iv.toFixed(0)}% IV</strong> (1σ expected move ±$${expMove.toFixed(2)}), each +1% rise in volatility shifts P&L by <strong>${Charts.fmtSignedCurrency(vegaDollars)}</strong>.${ivMoveText}`;

    const banner = activeSc
      ? `<div class="insight-item"><span class="insight-title c-delta">Active Concept: ${activeSc.label}</span>${activeSc.description}</div>`
      : `<div class="insight-item"><span class="insight-title c-delta">Direction &amp; Curvature (Δ · Γ)</span>Your position is ${dirWord}. A +$1 stock move changes value by roughly <strong>${Charts.fmtSignedCurrency(deltaDollars)}</strong>. ${gammaNote}</div>`;

    $('explainerBody').innerHTML = `
      ${banner}
      <div class="insight-item"><span class="insight-title c-theta">Time &amp; Decay (Θ)</span>${timeNote}</div>
      <div class="insight-item"><span class="insight-title c-vega">Volatility &amp; Uncertainty (IV · V)</span>${volNote}</div>
    `;
  }

  function renderCharts() {
    payoffMeta = Charts.renderPayoffChart($('payoffCanvas'), state, payoffHoverX);
    Charts.renderGreekChart($('greekCanvas'), state, greekHoverPos);

    if (state.activeLab.startsWith('heatmap')) {
      Charts.renderHeatmapHTML($('heatmapWrap'), state);
    } else {
      labMeta = Charts.renderLabLineChart($('labCanvas'), state, labHoverX);
    }

    if (global.OptViz.Surface3D && $('surface3dCanvas')) {
      global.OptViz.Surface3D.render($('surface3dCanvas'), state);
    }
  }

  function renderAll() {
    updateKPIsAndGreeks();
    renderCharts();
  }

  function stopTimeAnimation() {
    if (timeAnimTimer) {
      clearInterval(timeAnimTimer);
      timeAnimTimer = null;
    }
    state.isPlayingTime = false;
    const btn = $('btnPlayTime');
    btn.textContent = '▶ Play';
    btn.classList.remove('playing');
  }

  function toggleTimeAnimation() {
    if (state.isPlayingTime) {
      stopTimeAnimation();
      return;
    }
    if (state.dte <= 0) {
      state.dte = Math.max(45, state.entry.dte);
    }
    state.isPlayingTime = true;
    const btn = $('btnPlayTime');
    btn.textContent = '❚❚ Pause';
    btn.classList.add('playing');

    timeAnimTimer = setInterval(() => {
      if (state.dte <= 0) {
        stopTimeAnimation();
        return;
      }
      state.dte = Math.max(0, state.dte - 1);
      syncIfLiveMode();
      syncSliderInputs();
      renderAll();
    }, 95);
  }

  function bindEvents() {
    // Strategy selector
    $('strategySelect').addEventListener('change', (e) => {
      state.activeScenarioId = null;
      updateScenarioPillHighlight();
      initStrategy(e.target.value, state.K);
      renderAll();
    });

    // Multiplier toggle
    $('btnPerContract').addEventListener('click', () => {
      state.perContract = true;
      $('btnPerContract').classList.add('active');
      $('btnPerShare').classList.remove('active');
      renderAll();
    });
    $('btnPerShare').addEventListener('click', () => {
      state.perContract = false;
      $('btnPerShare').classList.add('active');
      $('btnPerContract').classList.remove('active');
      renderAll();
    });

    // Pricing mode toggle
    $('btnModeHold').addEventListener('click', () => {
      state.liveContractMode = false;
      $('btnModeHold').classList.add('active');
      $('btnModeLive').classList.remove('active');
      renderAll();
    });
    $('btnModeLive').addEventListener('click', () => {
      state.liveContractMode = true;
      $('btnModeLive').classList.add('active');
      $('btnModeHold').classList.remove('active');
      syncIfLiveMode();
      renderAll();
    });

    // Theme toggle
    $('btnTheme').addEventListener('click', () => {
      state.theme = state.theme === 'dark' ? 'light' : 'dark';
      document.documentElement.setAttribute('data-theme', state.theme);
      $('themeIcon').textContent = state.theme === 'dark' ? '☀️' : '🌙';
      renderAll();
      if (global.OptViz.StrikeGrid) global.OptViz.StrikeGrid.refresh();
    });

    // Main View Switcher: Analyzer vs Multi-Strike Performance Grid
    $('btnViewAnalyzer').addEventListener('click', () => setMainView('analyzer'));
    $('btnViewGrid').addEventListener('click', () => setMainView('grid'));

    // Sliders & numeric inputs
    const bindPair = (sliderId, inputId, onChange) => {
      $(sliderId).addEventListener('input', (e) => {
        const v = parseFloat(e.target.value);
        if (!isNaN(v)) {
          state.activeScenarioId = null;
          updateScenarioPillHighlight();
          onChange(v);
          syncSliderInputs();
          renderAll();
        }
      });
      $(inputId).addEventListener('input', (e) => {
        const v = parseFloat(e.target.value);
        if (!isNaN(v)) {
          state.activeScenarioId = null;
          updateScenarioPillHighlight();
          onChange(v);
          $(sliderId).value = v;
          renderAll();
        }
      });
    };

    bindPair('sliderS', 'inputS', (v) => {
      state.S = Math.max(1, v);
      syncIfLiveMode();
    });
    bindPair('sliderK', 'inputK', (v) => {
      shiftAllStrikes(Math.max(1, v));
    });
    bindPair('sliderDte', 'inputDte', (v) => {
      stopTimeAnimation();
      state.dte = Math.max(0, Math.min(365, v));
      syncIfLiveMode();
    });
    bindPair('sliderIv', 'inputIv', (v) => {
      state.iv = Math.max(1, Math.min(250, v));
      syncIfLiveMode();
    });
    bindPair('sliderR', 'inputR', (v) => {
      state.r = Math.max(0, Math.min(20, v));
      syncIfLiveMode();
    });
    bindPair('sliderQ', 'inputQ', (v) => {
      state.q = Math.max(0, Math.min(20, v));
      syncIfLiveMode();
    });

    // Event / Earnings Simulator bindings
    const resyncEntryForEvent = () => {
      state.legs = Strat.syncLegEntries(state.legs, state.entry, state.event);
    };
    $('chkEventMode').addEventListener('change', (e) => {
      state.event.enabled = e.target.checked;
      if (state.event.enabled) {
        if (state.event.dte >= state.dte && state.dte > 2) {
          state.event.dte = Math.max(1, Math.round(state.dte * 0.45));
        }
        setActiveLab('time');
      }
      resyncEntryForEvent();
      syncSliderInputs();
      renderAll();
    });

    bindPair('sliderEventDte', 'inputEventDte', (v) => {
      state.event.dte = Math.max(1, Math.min(360, Math.round(v)));
      resyncEntryForEvent();
    });
    bindPair('sliderEventMove', 'inputEventMove', (v) => {
      state.event.movePct = Math.max(0.5, Math.min(40, v));
      resyncEntryForEvent();
    });

    document.querySelectorAll('[data-event-preset]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const p = btn.dataset.eventPreset;
        state.event.enabled = true;
        if (p === 'earnings') {
          state.event.movePct = 8;
        } else if (p === 'fomc') {
          state.event.movePct = 3;
        } else if (p === 'fda') {
          state.event.movePct = 20;
        }
        if (state.event.dte >= state.dte && state.dte > 2) {
          state.event.dte = Math.max(1, Math.round(state.dte * 0.45));
        }
        setActiveLab('time');
        resyncEntryForEvent();
        syncSliderInputs();
        renderAll();
      });
    });

    // Quick chip buttons
    document.querySelectorAll('.chip-btn[data-action]').forEach((btn) => {
      btn.addEventListener('click', () => {
        stopTimeAnimation();
        state.activeScenarioId = null;
        updateScenarioPillHighlight();
        const act = btn.dataset.action;
        const val = parseFloat(btn.dataset.val);

        if (act === 's-pct') {
          state.S = Math.max(1, Number((state.S * (1 + val / 100)).toFixed(2)));
          syncIfLiveMode();
        } else if (act === 's-atm') {
          state.S = state.K;
          syncIfLiveMode();
        } else if (act === 'k-rel') {
          shiftAllStrikes(Math.max(5, Math.round(state.K + val)));
        } else if (act === 'k-atm') {
          shiftAllStrikes(Math.max(5, Math.round(state.S)));
        } else if (act === 'dte') {
          state.dte = val;
          syncIfLiveMode();
        } else if (act === 'iv-delta') {
          state.iv = Math.max(5, Math.min(200, state.iv + val));
          syncIfLiveMode();
        } else if (act === 'iv-set') {
          state.iv = val;
          syncIfLiveMode();
        }

        syncSliderInputs();
        renderAll();
      });
    });

    // Play Time Decay button
    $('btnPlayTime').addEventListener('click', toggleTimeAnimation);

    // Entry actions
    $('btnLockEntry').addEventListener('click', () => {
      state.entry = {
        S: state.S,
        K: state.K,
        dte: state.dte,
        iv: state.iv,
        r: state.r,
        q: state.q,
      };
      state.todayAnchorDte = state.dte;
      state.legs = state.legs.map((l) => ({ ...l, manualEntry: false }));
      state.legs = Strat.syncLegEntries(state.legs, state.entry, state.event, true);
      renderLegsList();
      renderAll();
    });

    $('btnSnapEntry').addEventListener('click', () => {
      stopTimeAnimation();
      state.S = state.entry.S;
      state.dte = state.entry.dte;
      state.iv = state.entry.iv;
      state.r = state.entry.r;
      state.q = state.entry.q;
      syncSliderInputs();
      renderAll();
    });

    // Reset all
    $('btnResetAll').addEventListener('click', () => {
      stopTimeAnimation();
      state.activeScenarioId = null;
      updateScenarioPillHighlight();
      state.S = 100;
      state.K = 100;
      state.dte = 45;
      state.iv = 32;
      state.r = 4.5;
      state.q = 0;
      state.event.enabled = false;
      initStrategy(state.strategyId, 100);
      syncSliderInputs();
      renderAll();
    });

    // Add legs
    const addLeg = (type) => {
      state.activeScenarioId = null;
      const newLeg = {
        id: Strat.genId(),
        type,
        side: 1,
        qty: 1,
        strike: state.K,
        entryPrice: null,
      };
      state.legs.push(newLeg);
      state.legs = Strat.syncLegEntries(state.legs, state.entry);
      renderLegsList();
      renderAll();
    };
    $('btnAddCall').addEventListener('click', () => addLeg('call'));
    $('btnAddPut').addEventListener('click', () => addLeg('put'));
    $('btnAddStock').addEventListener('click', () => addLeg('stock'));

    // Payoff toggles
    $('btnPayoffPnl').addEventListener('click', () => {
      state.payoffMode = 'pnl';
      $('btnPayoffPnl').classList.add('active');
      $('btnPayoffVal').classList.remove('active');
      renderCharts();
    });
    $('btnPayoffVal').addEventListener('click', () => {
      state.payoffMode = 'value';
      $('btnPayoffVal').classList.add('active');
      $('btnPayoffPnl').classList.remove('active');
      renderCharts();
    });
    $('chkTimeSlices').addEventListener('change', (e) => {
      state.showTimeSlices = e.target.checked;
      renderCharts();
    });
    $('chkProbBell').addEventListener('change', (e) => {
      state.showProbBell = e.target.checked;
      renderCharts();
    });

    // Greek cards & tabs
    document.querySelectorAll('.greek-card').forEach((card) => {
      card.addEventListener('click', () => {
        setActiveGreek(card.dataset.greek);
        renderCharts();
      });
    });
    document.querySelectorAll('[data-greek-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        setActiveGreek(btn.dataset.greekTab);
        renderCharts();
      });
    });

    // Lab tabs
    document.querySelectorAll('[data-lab-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        setActiveLab(btn.dataset.labTab);
        renderCharts();
      });
    });

    // Heatmap click-to-jump
    $('heatmapWrap').addEventListener('click', (e) => {
      const cell = e.target.closest('.hm-cell');
      if (!cell) return;
      stopTimeAnimation();
      const newS = parseFloat(cell.dataset.s);
      const colVal = parseFloat(cell.dataset.col);
      if (!isNaN(newS)) state.S = newS;
      if (!isNaN(colVal)) {
        if (state.activeLab === 'heatmap_time') state.dte = colVal;
        else state.iv = colVal;
      }
      syncIfLiveMode();
      syncSliderInputs();
      renderAll();
    });

    // Payoff canvas hover & drag-to-scrub S
    const pCanvas = $('payoffCanvas');
    let draggingPayoff = false;
    const scrubPayoff = (clientX) => {
      if (!payoffMeta) return;
      const rect = pCanvas.getBoundingClientRect();
      const x = clientX - rect.left;
      const frac = Math.min(1, Math.max(0, (x - payoffMeta.pad.left) / payoffMeta.plotW));
      const newS = payoffMeta.minS + frac * (payoffMeta.maxS - payoffMeta.minS);
      state.S = Math.max(1, Math.round(newS * 2) / 2);
      syncIfLiveMode();
      syncSliderInputs();
      renderAll();
    };
    pCanvas.addEventListener('pointerdown', (e) => {
      draggingPayoff = true;
      pCanvas.setPointerCapture(e.pointerId);
      scrubPayoff(e.clientX);
    });
    pCanvas.addEventListener('pointermove', (e) => {
      const rect = pCanvas.getBoundingClientRect();
      payoffHoverX = e.clientX - rect.left;
      if (draggingPayoff) {
        scrubPayoff(e.clientX);
      } else {
        Charts.renderPayoffChart(pCanvas, state, payoffHoverX);
      }
    });
    pCanvas.addEventListener('pointerup', () => {
      draggingPayoff = false;
    });
    pCanvas.addEventListener('pointerleave', () => {
      draggingPayoff = false;
      payoffHoverX = null;
      Charts.renderPayoffChart(pCanvas, state, null);
    });

    // Greek canvas synchronized hover
    const gCanvas = $('greekCanvas');
    gCanvas.addEventListener('pointermove', (e) => {
      const rect = gCanvas.getBoundingClientRect();
      greekHoverPos = { x: e.clientX - rect.left, y: e.clientY - rect.top };
      Charts.renderGreekChart(gCanvas, state, greekHoverPos);
    });
    gCanvas.addEventListener('pointerleave', () => {
      greekHoverPos = null;
      Charts.renderGreekChart(gCanvas, state, null);
    });

    // Lab canvas hover & drag-to-scrub DTE or IV
    const lCanvas = $('labCanvas');
    let draggingLab = false;
    const scrubLab = (clientX) => {
      if (!labMeta) return;
      const rect = lCanvas.getBoundingClientRect();
      const x = clientX - rect.left;
      const frac = Math.min(1, Math.max(0, (x - labMeta.pad.left) / labMeta.plotW));
      if (labMeta.isTime) {
        stopTimeAnimation();
        state.dte = Math.round(labMeta.maxDte * (1 - frac));
      } else {
        state.iv = Math.round(labMeta.minIv + frac * (labMeta.maxIv - labMeta.minIv));
      }
      syncIfLiveMode();
      syncSliderInputs();
      renderAll();
    };
    lCanvas.addEventListener('pointerdown', (e) => {
      draggingLab = true;
      lCanvas.setPointerCapture(e.pointerId);
      scrubLab(e.clientX);
    });
    lCanvas.addEventListener('pointermove', (e) => {
      const rect = lCanvas.getBoundingClientRect();
      labHoverX = e.clientX - rect.left;
      if (draggingLab) {
        scrubLab(e.clientX);
      } else if (!state.activeLab.startsWith('heatmap')) {
        Charts.renderLabLineChart(lCanvas, state, labHoverX);
      }
    });
    lCanvas.addEventListener('pointerup', () => {
      draggingLab = false;
    });
    lCanvas.addEventListener('pointerleave', () => {
      draggingLab = false;
      labHoverX = null;
      if (!state.activeLab.startsWith('heatmap')) {
        Charts.renderLabLineChart(lCanvas, state, null);
      }
    });

    // Responsive resize
    let resizeRaf = null;
    window.addEventListener('resize', () => {
      if (resizeRaf) cancelAnimationFrame(resizeRaf);
      resizeRaf = requestAnimationFrame(renderCharts);
    });

    // Interactive 3D Surface Explorer controls
    if (global.OptViz.Surface3D && $('surface3dCanvas')) {
      const ctrl3d = global.OptViz.Surface3D.bind(
        $('surface3dCanvas'),
        () => state,
        () => global.OptViz.Surface3D.render($('surface3dCanvas'), state)
      );

      document.querySelectorAll('[data-3d-metric]').forEach((btn) => {
        btn.addEventListener('click', () => {
          state.surfaceMetric = btn.dataset['3dMetric'];
          document.querySelectorAll('[data-3d-metric]').forEach((b) => {
            b.classList.toggle('active', b === btn);
          });
          global.OptViz.Surface3D.render($('surface3dCanvas'), state);
        });
      });

      $('btn3dAxisTime').addEventListener('click', () => {
        state.surfaceYAxis = 'time';
        $('btn3dAxisTime').classList.add('active');
        $('btn3dAxisIv').classList.remove('active');
        global.OptViz.Surface3D.render($('surface3dCanvas'), state);
      });
      $('btn3dAxisIv').addEventListener('click', () => {
        state.surfaceYAxis = 'iv';
        $('btn3dAxisIv').classList.add('active');
        $('btn3dAxisTime').classList.remove('active');
        global.OptViz.Surface3D.render($('surface3dCanvas'), state);
      });

      document.querySelectorAll('[data-3d-preset]').forEach((btn) => {
        btn.addEventListener('click', () => ctrl3d.setPreset(btn.dataset['3dPreset']));
      });

      $('btn3dSpin').addEventListener('click', () => {
        const spinning = ctrl3d.toggleSpin();
        $('btn3dSpin').classList.toggle('active', spinning);
      });
    }

    if ($('btnJump3d') && $('surface3dCard')) {
      $('btnJump3d').addEventListener('click', () => {
        if (state.mainView !== 'analyzer') setMainView('analyzer');
        setTimeout(() => {
          $('surface3dCard').scrollIntoView({ behavior: 'smooth', block: 'center' });
        }, 40);
      });
    }
  }

  function setMainView(view) {
    state.mainView = view === 'grid' ? 'grid' : 'analyzer';
    const isGrid = state.mainView === 'grid';
    $('btnViewAnalyzer').classList.toggle('active', !isGrid);
    $('btnViewGrid').classList.toggle('active', isGrid);
    $('analyzerView').classList.toggle('hidden', isGrid);
    $('scenarioStrip').classList.toggle('hidden', isGrid);
    $('strikeGridView').classList.toggle('hidden', !isGrid);

    if (isGrid && global.OptViz.StrikeGrid) {
      global.OptViz.StrikeGrid.onViewActivated();
    } else {
      if (global.OptViz.StrikeGrid) global.OptViz.StrikeGrid.onViewDeactivated();
      requestAnimationFrame(renderCharts);
    }
  }

  function updateSimDateReadout() {
    const simEl = $('simDateLabel');
    const expEl = $('simExpLabel');
    if (!simEl || !expEl) return;

    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const fmtDate = (d) =>
      d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: d.getFullYear() !== today.getFullYear() ? '2-digit' : undefined });

    let expDateObj;
    if (state.anchorExpDate) {
      const p = state.anchorExpDate.split('-').map(Number);
      expDateObj = new Date(p[0], p[1] - 1, p[2]);
    } else {
      expDateObj = new Date(today);
      expDateObj.setDate(today.getDate() + Math.round(state.todayAnchorDte));
    }

    const daysForward = Math.round(state.todayAnchorDte - state.dte);
    const simDateObj = new Date(today);
    simDateObj.setDate(today.getDate() + daysForward);

    if (Math.round(state.dte) === 0) {
      simEl.textContent = `Sim: ${fmtDate(expDateObj)} (At Expiry)`;
    } else if (daysForward === 0) {
      simEl.textContent = `Sim: Today (${fmtDate(today)})`;
    } else if (daysForward > 0) {
      simEl.textContent = `Sim: ${fmtDate(simDateObj)} (+${daysForward}d forward)`;
    } else {
      simEl.textContent = `Sim: ${Math.round(state.dte)} DTE`;
    }

    expEl.textContent = `Exp: ${fmtDate(expDateObj)}`;
  }

  function boot() {
    populateStrategyDropdown();
    populateScenarios();
    initStrategy('long_call', 100);
    syncSliderInputs();
    setActiveGreek('all');
    setActiveLab('time');
    bindEvents();
    renderAll();
    const marketReady = global.OptViz.Market
      ? Promise.resolve(global.OptViz.Market.init())
      : Promise.resolve();
    if (global.OptViz.StrikeGrid) {
      global.OptViz.StrikeGrid.init();
    }
    if (global.OptViz.Trades) {
      marketReady.finally(() => global.OptViz.Trades.init());
    }
  }

  /**
   * Load a user-entered real position ("My Open Trades") with locked custom Paid prices
   * and multi-expiry calendar support.
   */
  function loadMyCustomPosition({ name, symbol, spot, iv, legs }) {
    stopTimeAnimation();
    state.activeScenarioId = null;
    updateScenarioPillHighlight();
    state.liveContractMode = false;
    $('btnModeHold').classList.add('active');
    $('btnModeLive').classList.remove('active');

    const optLegs = legs.filter((l) => l.type !== 'stock');
    const calcDte = (exp) =>
      global.OptViz.Trades ? global.OptViz.Trades.calcDteFromIso(exp) : 30;

    let minDte = 30;
    let earliestExp = null;
    if (optLegs.length > 0) {
      const withDte = optLegs.map((l) => ({
        exp: l.expiration,
        dte: calcDte(l.expiration),
      }));
      withDte.sort((a, b) => a.dte - b.dte);
      minDte = withDte[0].dte;
      earliestExp = withDte[0].exp || null;
    }

    state.S = Number(spot);
    state.K = optLegs.length > 0 ? Number(optLegs[0].strike) : Math.round(state.S);
    state.dte = minDte;
    state.todayAnchorDte = minDte;
    state.anchorExpDate = earliestExp;
    state.iv = Math.max(1, Number(iv));
    state.entry = {
      S: state.S,
      K: state.K,
      dte: state.dte,
      iv: state.iv,
      r: state.r,
      q: state.q,
    };

    state.legs = legs.map((l) => {
      const legDte = l.type === 'stock' ? minDte : calcDte(l.expiration);
      return {
        id: Strat.genId(),
        type: l.type,
        side: l.side === -1 ? -1 : 1,
        qty: Math.max(1, parseInt(l.qty, 10) || 1),
        strike: l.type === 'stock' ? state.S : Number(l.strike),
        expiration: l.expiration || earliestExp || '',
        dteOffset: l.type === 'stock' ? 0 : Math.max(0, legDte - minDte),
        entryPrice: Number(l.paid),
        manualEntry: true,
        ivOffset: 0,
      };
    });

    if (symbol) {
      $('tickerInput').value = symbol;
    }
    $('strategyBias').textContent = symbol ? `${symbol} My Trade` : 'My Trade';
    $('strategySummary').textContent = `${name}: Custom cost basis locked. Slide Stock Price, Days to Expiry (Future Date), or IV to simulate what your position will be worth!`;

    renderLegsList();
    syncSliderInputs();
    renderAll();
  }

  /**
   * Public hooks for Market module to load real-time Alpaca / ThetaData contracts & quotes.
   */
  function loadLiveContract({ symbol, spot, strike, dte, iv, right, side, entryPrice, expiration, provider }) {
    stopTimeAnimation();
    state.activeScenarioId = null;
    updateScenarioPillHighlight();
    state.liveContractMode = false;
    $('btnModeHold').classList.add('active');
    $('btnModeLive').classList.remove('active');

    state.S = Number(spot);
    state.K = Number(strike);
    state.dte = dte > 0 && dte < 1 ? Number(dte.toFixed(2)) : Math.max(0, Math.round(dte));
    state.todayAnchorDte = state.dte;
    state.anchorExpDate = expiration || null;
    state.iv = Math.max(1, Number(iv.toFixed(1)));
    state.entry = {
      S: state.S,
      K: state.K,
      dte: state.dte,
      iv: state.iv,
      r: state.r,
      q: state.q,
    };

    const stratId =
      right === 'call'
        ? side === 1
          ? 'long_call'
          : 'short_call'
        : side === 1
          ? 'long_put'
          : 'short_put';
    const strat = Strat.getStrategy(stratId);
    state.strategyId = strat.id;
    $('strategySelect').value = strat.id;
    $('strategyBias').textContent = `${symbol} Live`;
    $('strategySummary').textContent = `${symbol} ${expiration} $${strike} ${right.toUpperCase()} loaded from ${provider}. Edit Paid $ to match your fill, then slide Stock Price, DTE, or IV!`;

    const theo = M.priceLeg({
      type: right,
      S: state.S,
      K: state.K,
      T: state.dte / 365,
      sigma: state.iv / 100,
      r: state.r / 100,
      q: state.q / 100,
    }).price;

    state.legs = [
      {
        id: Strat.genId(),
        type: right,
        side,
        qty: 1,
        strike: state.K,
        expiration: expiration || '',
        dteOffset: 0,
        entryPrice: entryPrice != null && entryPrice > 0 ? Number(entryPrice.toFixed(4)) : Number(theo.toFixed(4)),
        manualEntry: false,
        ivOffset: 0,
      },
    ];

    renderLegsList();
    syncSliderInputs();
    renderAll();
  }

  function addLiveLeg({ symbol, spot, strike, dte, iv, right, side, entryPrice, expiration }) {
    stopTimeAnimation();
    state.activeScenarioId = null;
    updateScenarioPillHighlight();

    // Align spot & DTE to the live chain; preserve volatility skew via ivOffset
    state.S = Number(spot);
    const legDte = Math.max(0, Math.round(dte));
    const dteOffset = Math.max(0, legDte - Math.round(state.dte));
    const ivOffset = (Number(iv) - state.iv) / 100;

    const theo = M.priceLeg({
      type: right,
      S: state.S,
      K: Number(strike),
      T: legDte / 365,
      sigma: Number(iv) / 100,
      r: state.r / 100,
      q: state.q / 100,
    }).price;

    state.legs.push({
      id: Strat.genId(),
      type: right,
      side,
      qty: 1,
      strike: Number(strike),
      expiration: expiration || '',
      dteOffset,
      entryPrice: entryPrice != null && entryPrice > 0 ? Number(entryPrice.toFixed(4)) : Number(theo.toFixed(4)),
      manualEntry: false,
      ivOffset,
    });

    $('strategyBias').textContent = `${symbol} Custom`;
    $('strategySummary').textContent = `Custom ${state.legs.length}-leg ${symbol} (${expiration}) position with live market premiums & real volatility skew.`;

    renderLegsList();
    syncSliderInputs();
    renderAll();
  }

  function updateLiveSpot(spot) {
    state.S = Number(spot);
    syncIfLiveMode();
    syncSliderInputs();
    renderAll();
  }

  global.OptViz = global.OptViz || {};
  global.OptViz.App = {
    getState: () => state,
    setMainView,
    loadMyCustomPosition,
    loadLiveContract,
    addLiveLeg,
    updateLiveSpot,
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})(window);
