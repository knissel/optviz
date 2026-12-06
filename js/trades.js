/**
 * OptViz "My Open Trades" Manager
 * Lets users enter real options they currently hold (with exact price paid, qty, strike, expiration),
 * optionally autofill live spot & IV from Alpaca SIP/OPRA, save positions to disk/localStorage,
 * and load them into the visualizer to simulate future value across price, date, and IV.
 */
(function (global) {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const LS_KEY = 'optviz_saved_trades_v1';

  let savedTrades = [];
  let activeTradeId = null;
  let modalLegs = [];

  function defaultExpDate(daysAhead = 35) {
    const d = new Date();
    d.setDate(d.getDate() + daysAhead);
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    return `${yyyy}-${mm}-${dd}`;
  }

  function calcDteFromIso(isoDate) {
    if (!isoDate) return 30;
    const parts = String(isoDate).split('-').map(Number);
    if (parts.length !== 3 || parts.some(isNaN)) return 30;
    const target = new Date(parts[0], parts[1] - 1, parts[2]);
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const diff = Math.round((target - today) / (1000 * 60 * 60 * 24));
    return Math.max(0, diff);
  }

  function isProxyMode() {
    return (
      window.location.protocol !== 'file:' &&
      (window.location.hostname === '127.0.0.1' || window.location.hostname === 'localhost') &&
      global.OptViz.Market &&
      global.OptViz.Market.getMode() === 'proxy'
    );
  }

  async function loadSavedTrades() {
    let fromServer = null;
    if (isProxyMode()) {
      try {
        const resp = await fetch('/api/positions');
        if (resp.ok) {
          const data = await resp.json();
          if (Array.isArray(data.positions)) {
            fromServer = data.positions;
          }
        }
      } catch (_) {}
    }

    if (fromServer && fromServer.length > 0) {
      savedTrades = fromServer;
      try {
        localStorage.setItem(LS_KEY, JSON.stringify(savedTrades));
      } catch (_) {}
    } else {
      try {
        const raw = localStorage.getItem(LS_KEY);
        const parsed = raw ? JSON.parse(raw) : [];
        if (Array.isArray(parsed)) savedTrades = parsed;
      } catch (_) {
        savedTrades = [];
      }
      if (fromServer && savedTrades.length > 0) {
        persistTrades();
      }
    }
    renderSavedTradesList();
  }

  async function persistTrades() {
    try {
      localStorage.setItem(LS_KEY, JSON.stringify(savedTrades));
    } catch (_) {}

    if (isProxyMode()) {
      try {
        await fetch('/api/positions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ positions: savedTrades }),
        });
      } catch (_) {}
    }
  }

  function formatTradeCost(trade) {
    let netPerShare = 0;
    (trade.legs || []).forEach((l) => {
      netPerShare += (l.side || 1) * (l.qty || 1) * (Number(l.paid) || 0);
    });
    const total = netPerShare * 100;
    const kind = total >= 0 ? 'Debit' : 'Credit';
    return `$${Math.abs(total).toLocaleString(undefined, { maximumFractionDigits: 0 })} ${kind}`;
  }

  function renderSavedTradesList() {
    const wrap = $('savedTradesList');
    if (!wrap) return;

    if (!savedTrades.length) {
      wrap.innerHTML =
        '<p class="empty-trades">No saved trades yet. Click <strong>+ Enter My Trade</strong> to track what you paid &amp; simulate future value.</p>';
      return;
    }

    wrap.innerHTML = '';
    savedTrades.forEach((tr) => {
      const item = document.createElement('div');
      item.className = 'saved-trade-item' + (tr.id === activeTradeId ? ' active' : '');

      const main = document.createElement('div');
      main.className = 'sti-main';

      const legSummary = (tr.legs || [])
        .map((l) => {
          const s = l.side === 1 ? '+' : '-';
          if (l.type === 'stock') return `${s}${l.qty * 100}sh`;
          const cp = l.type === 'call' ? 'C' : 'P';
          return `${s}${l.qty} $${l.strike}${cp}`;
        })
        .join(' / ');

      const expLabel = tr.legs?.[0]?.expiration ? tr.legs[0].expiration.slice(5) : '';
      main.innerHTML = `
        <div class="sti-title">${escapeHtml(tr.name || tr.symbol || 'Custom Trade')}</div>
        <div class="sti-sub">${escapeHtml(legSummary)}${expLabel ? ' · ' + expLabel : ''} · ${formatTradeCost(tr)}</div>
      `;
      main.addEventListener('click', () => activateSavedTrade(tr, false));

      const actions = document.createElement('div');
      actions.className = 'sti-actions';

      if (tr.symbol) {
        const liveBtn = document.createElement('button');
        liveBtn.type = 'button';
        liveBtn.className = 'sti-btn';
        liveBtn.textContent = '↻';
        liveBtn.title = `Load ${tr.symbol} & pull live Alpaca SIP price/IV (keeps your Paid $ locked)`;
        liveBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          activateSavedTrade(tr, true);
        });
        actions.appendChild(liveBtn);
      }

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'sti-btn del';
      delBtn.textContent = '×';
      delBtn.title = 'Delete saved trade';
      delBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        savedTrades = savedTrades.filter((x) => x.id !== tr.id);
        if (activeTradeId === tr.id) activeTradeId = null;
        persistTrades();
        renderSavedTradesList();
      });
      actions.appendChild(delBtn);

      item.append(main, actions);
      wrap.appendChild(item);
    });
  }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  async function activateSavedTrade(trade, fetchLiveFirst = false) {
    activeTradeId = trade.id;
    renderSavedTradesList();

    let spot = Number(trade.spot) || 100;
    let iv = Number(trade.iv) || 35;

    if (fetchLiveFirst && trade.symbol && global.OptViz.Market) {
      try {
        const firstOpt = (trade.legs || []).find((l) => l.type !== 'stock');
        const data = await global.OptViz.Market.fetchChain(
          trade.symbol,
          firstOpt?.expiration || null
        );
        if (data.spot > 0) spot = data.spot;
        if (firstOpt && Array.isArray(data.contracts)) {
          const match = data.contracts.find(
            (c) =>
              c.right === firstOpt.type &&
              Math.abs(c.strike - Number(firstOpt.strike)) < 0.01
          );
          if (match && match.iv && match.iv > 1) {
            iv = match.iv;
          }
        }
        trade.spot = spot;
        trade.iv = iv;
        persistTrades();
      } catch (_) {}
    }

    global.OptViz.App.loadMyCustomPosition({
      id: trade.id,
      name: trade.name,
      symbol: trade.symbol || '',
      spot,
      iv,
      legs: trade.legs,
    });
  }

  // -------------------------------------------------------------------------
  // ENTER MY TRADE MODAL
  // -------------------------------------------------------------------------

  function updateModalCostSummary() {
    let netPerShare = 0;
    modalLegs.forEach((l) => {
      netPerShare += (l.side || 1) * (Number(l.qty) || 1) * (Number(l.paid) || 0);
    });
    const total = netPerShare * 100;
    const label = total >= 0 ? 'Net Cost (Debit)' : 'Net Received (Credit)';
    const cls = total >= 0 ? '' : 'pos';
    $('tmCostSummary').innerHTML = `
      <span>${label} (×100 shares/contract)</span>
      <strong class="${cls}">$${Math.abs(total).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ($${Math.abs(netPerShare).toFixed(2)}/sh)</strong>
    `;
  }

  function renderModalLegs() {
    const wrap = $('tmLegsContainer');
    wrap.innerHTML = '';

    modalLegs.forEach((leg, idx) => {
      const row = document.createElement('div');
      row.className = 'tm-leg-row';

      const sideSel = document.createElement('select');
      sideSel.className = 'select-input';
      sideSel.innerHTML = '<option value="1">BUY</option><option value="-1">SELL</option>';
      sideSel.value = String(leg.side);
      sideSel.addEventListener('change', () => {
        leg.side = parseInt(sideSel.value, 10);
        updateModalCostSummary();
      });

      const typeSel = document.createElement('select');
      typeSel.className = 'select-input';
      typeSel.innerHTML =
        '<option value="call">Call</option><option value="put">Put</option><option value="stock">Stock</option>';
      typeSel.value = leg.type;
      typeSel.addEventListener('change', () => {
        leg.type = typeSel.value;
        renderModalLegs();
      });

      const qtyInp = document.createElement('input');
      qtyInp.type = 'number';
      qtyInp.min = '1';
      qtyInp.max = '500';
      qtyInp.step = '1';
      qtyInp.className = 'text-input mono';
      qtyInp.value = leg.qty;
      qtyInp.title = 'Contracts (or 100-share lots for Stock)';
      qtyInp.addEventListener('input', () => {
        leg.qty = Math.max(1, parseInt(qtyInp.value, 10) || 1);
        updateModalCostSummary();
      });

      const strikeInp = document.createElement('input');
      strikeInp.type = 'number';
      strikeInp.step = '0.5';
      strikeInp.min = '0.5';
      strikeInp.className = 'text-input mono';
      strikeInp.value = leg.strike;
      strikeInp.disabled = leg.type === 'stock';
      strikeInp.placeholder = 'Strike';
      strikeInp.addEventListener('input', () => {
        const v = parseFloat(strikeInp.value);
        if (!isNaN(v)) leg.strike = v;
      });

      const expInp = document.createElement('input');
      expInp.type = 'date';
      expInp.className = 'text-input mono';
      expInp.value = leg.expiration || defaultExpDate(35);
      expInp.disabled = leg.type === 'stock';
      expInp.addEventListener('change', () => {
        leg.expiration = expInp.value;
      });

      const paidInp = document.createElement('input');
      paidInp.type = 'number';
      paidInp.step = '0.01';
      paidInp.min = '0';
      paidInp.className = 'text-input mono';
      paidInp.value = leg.paid !== '' && leg.paid != null ? leg.paid : '';
      paidInp.placeholder = leg.marketMid ? `Mkt ${leg.marketMid.toFixed(2)}` : 'e.g. 4.25';
      paidInp.title = 'Price paid (or received if short) per share';
      paidInp.addEventListener('input', () => {
        const v = parseFloat(paidInp.value);
        leg.paid = isNaN(v) ? '' : v;
        updateModalCostSummary();
      });

      const rmBtn = document.createElement('button');
      rmBtn.type = 'button';
      rmBtn.className = 'leg-remove';
      rmBtn.textContent = '×';
      rmBtn.disabled = modalLegs.length <= 1;
      rmBtn.addEventListener('click', () => {
        if (modalLegs.length <= 1) return;
        modalLegs.splice(idx, 1);
        renderModalLegs();
      });

      row.append(sideSel, typeSel, qtyInp, strikeInp, expInp, paidInp, rmBtn);
      wrap.appendChild(row);
    });

    updateModalCostSummary();
  }

  function openTradeModal() {
    const appState = global.OptViz.App.getState();
    const curTicker = ($('tickerInput')?.value || '').trim().toUpperCase();
    $('tmTicker').value = curTicker || '';
    $('tmName').value = '';
    $('tmSpot').value = Number(appState.S.toFixed(2));
    $('tmIv').value = Number(appState.iv.toFixed(1));
    $('tmFetchStatus').textContent =
      'Tip: Type a ticker and click Fetch Live to auto-fill current Alpaca SIP stock price & live OPRA IV.';
    $('tmFetchStatus').style.color = '';

    const defaultExp = appState.anchorExpDate || defaultExpDate(Math.max(7, Math.round(appState.dte)));
    modalLegs = [
      {
        side: 1,
        type: 'call',
        qty: 1,
        strike: Math.round(appState.S),
        expiration: defaultExp,
        paid: '',
        marketMid: null,
      },
    ];
    renderModalLegs();
    $('tradeModal').classList.remove('hidden');
    setTimeout(() => $('tmTicker').focus(), 40);
  }

  function closeTradeModal() {
    $('tradeModal').classList.add('hidden');
  }

  async function fetchLiveForTradeModal() {
    const sym = ($('tmTicker').value || '').trim().toUpperCase();
    if (!sym) {
      $('tmFetchStatus').textContent = 'Enter a ticker symbol first (e.g. NVDA, SPY, AAPL).';
      $('tmFetchStatus').style.color = 'var(--loss)';
      return;
    }

    const btn = $('btnTmFetch');
    const st = $('tmFetchStatus');
    btn.disabled = true;
    btn.textContent = 'Fetching...';
    st.textContent = `Fetching live Alpaca SIP price & OPRA IV for ${sym}...`;
    st.style.color = '';

    try {
      const firstOpt = modalLegs.find((l) => l.type !== 'stock');
      const data = await global.OptViz.Market.fetchChain(
        sym,
        firstOpt?.expiration || null
      );

      $('tmSpot').value = Number(data.spot).toFixed(2);

      // Match or snap nearest strike & live IV
      let matchedInfo = '';
      if (Array.isArray(data.contracts) && data.contracts.length > 0) {
        const targetType = firstOpt ? firstOpt.type : 'call';
        const sameRight = data.contracts.filter((c) => c.right === targetType && c.mid > 0);
        if (sameRight.length > 0) {
          // If leg 1 strike is close to old default (100) and spot is far away, snap to ATM
          if (firstOpt && Math.abs(firstOpt.strike - data.spot) / data.spot > 0.4) {
            firstOpt.strike = Math.round(data.spot);
          }
          const targetStrike = firstOpt ? Number(firstOpt.strike) : data.spot;
          sameRight.sort((a, b) => Math.abs(a.strike - targetStrike) - Math.abs(b.strike - targetStrike));
          const best = sameRight[0];

          if (firstOpt) {
            firstOpt.expiration = data.selectedExpiration || best.expiration;
            firstOpt.strike = best.strike;
            firstOpt.marketMid = best.mid;
          }
          if (best.iv && best.iv > 1) {
            $('tmIv').value = Number(best.iv).toFixed(1);
          }
          matchedInfo = ` · Nearest ${best.expiration} $${best.strike}${best.right[0].toUpperCase()} Mid $${best.mid.toFixed(2)} (IV ${best.iv ? best.iv.toFixed(1) + '%' : 'n/a'})`;
        }
      }

      renderModalLegs();
      st.textContent = `Live ${data.symbol}: $${Number(data.spot).toFixed(2)} (${(data.feed || 'sip').toUpperCase()})${matchedInfo}. Enter what you paid in Paid ($/sh)!`;
      st.style.color = 'var(--profit)';
    } catch (err) {
      st.textContent = 'Live fetch failed: ' + err.message;
      st.style.color = 'var(--loss)';
    } finally {
      btn.disabled = false;
      btn.textContent = 'Fetch Live';
    }
  }

  function submitTradeModal() {
    const sym = ($('tmTicker').value || '').trim().toUpperCase();
    const spot = Math.max(0.01, parseFloat($('tmSpot').value) || 100);
    const iv = Math.max(1, parseFloat($('tmIv').value) || 35);

    const normalizedLegs = modalLegs.map((l) => {
      const strike = l.type === 'stock' ? spot : Math.max(0.5, Number(l.strike) || Math.round(spot));
      const exp = l.type === 'stock' ? '' : l.expiration || defaultExpDate(30);
      const dte = l.type === 'stock' ? 30 : calcDteFromIso(exp);
      let paid = parseFloat(l.paid);
      if (isNaN(paid) || paid < 0) {
        if (l.marketMid != null && l.marketMid > 0) {
          paid = l.marketMid;
        } else {
          // Theoretical fallback if user left Paid blank
          paid = global.OptViz.Math.priceLeg({
            type: l.type,
            S: spot,
            K: strike,
            T: dte / 365,
            sigma: iv / 100,
            r: 0.045,
            q: 0,
          }).price;
          paid = Number(paid.toFixed(2));
        }
      }
      return {
        side: l.side === -1 ? -1 : 1,
        type: l.type,
        qty: Math.max(1, parseInt(l.qty, 10) || 1),
        strike,
        expiration: exp,
        paid: Number(paid.toFixed(4)),
      };
    });

    let label = ($('tmName').value || '').trim();
    if (!label) {
      const l0 = normalizedLegs[0];
      const prefix = sym ? sym + ' ' : '';
      if (normalizedLegs.length === 1) {
        const action = l0.side === 1 ? 'Long' : 'Short';
        const desc =
          l0.type === 'stock'
            ? `${l0.qty * 100}sh`
            : `$${l0.strike}${l0.type === 'call' ? 'C' : 'P'} ×${l0.qty}`;
        label = `${prefix}${action} ${desc}`;
      } else {
        label = `${prefix}${normalizedLegs.length}-Leg Trade`;
      }
    }

    const tradeObj = {
      id: 'tr_' + Date.now(),
      name: label,
      symbol: sym,
      spot,
      iv,
      legs: normalizedLegs,
      createdAt: new Date().toISOString(),
    };

    if ($('chkTmSaveList').checked) {
      savedTrades.unshift(tradeObj);
      activeTradeId = tradeObj.id;
      persistTrades();
      renderSavedTradesList();
    }

    global.OptViz.App.loadMyCustomPosition(tradeObj);
    closeTradeModal();
  }

  function saveCurrentWorkspacePosition() {
    const st = global.OptViz.App.getState();
    const sym = ($('tickerInput')?.value || '').trim().toUpperCase();
    const baseExp = st.anchorExpDate || defaultExpDate(Math.max(1, Math.round(st.dte)));

    const legs = st.legs.map((l) => {
      const exp =
        l.type === 'stock'
          ? ''
          : l.expiration || defaultExpDate(Math.max(0, Math.round(st.dte + (l.dteOffset || 0))));
      return {
        side: l.side,
        type: l.type,
        qty: l.qty,
        strike: l.strike,
        expiration: exp || baseExp,
        paid: Number((l.entryPrice || 0).toFixed(4)),
      };
    });

    const l0 = legs[0];
    const defaultName =
      (sym ? sym + ' ' : '') +
      (legs.length === 1
        ? `${l0.side === 1 ? 'Long' : 'Short'} $${l0.strike}${l0.type === 'call' ? 'C' : l0.type === 'put' ? 'P' : ' Stock'} ×${l0.qty}`
        : `${legs.length}-Leg Position`);

    const tradeObj = {
      id: 'tr_' + Date.now(),
      name: defaultName,
      symbol: sym,
      spot: Number(st.S.toFixed(2)),
      iv: Number(st.iv.toFixed(1)),
      legs,
      createdAt: new Date().toISOString(),
    };

    savedTrades.unshift(tradeObj);
    activeTradeId = tradeObj.id;
    persistTrades();
    renderSavedTradesList();
  }

  function bindTradeEvents() {
    $('btnEnterTrade').addEventListener('click', openTradeModal);
    $('btnOpenTradeModal2').addEventListener('click', openTradeModal);
    $('btnCloseTradeModal').addEventListener('click', closeTradeModal);
    $('btnCancelTradeModal').addEventListener('click', closeTradeModal);
    $('tradeModal').addEventListener('click', (e) => {
      if (e.target === $('tradeModal')) closeTradeModal();
    });

    $('btnTmFetch').addEventListener('click', fetchLiveForTradeModal);
    $('tmTicker').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        fetchLiveForTradeModal();
      }
    });

    $('btnTmAddLeg').addEventListener('click', () => {
      const last = modalLegs[modalLegs.length - 1];
      modalLegs.push({
        side: last ? -last.side : 1,
        type: last ? last.type : 'call',
        qty: 1,
        strike: last ? Number(last.strike) + 5 : Math.round(parseFloat($('tmSpot').value) || 100),
        expiration: last ? last.expiration : defaultExpDate(35),
        paid: '',
        marketMid: null,
      });
      renderModalLegs();
    });

    $('btnSubmitTrade').addEventListener('click', submitTradeModal);
    $('btnSaveCurrentTrade').addEventListener('click', saveCurrentWorkspacePosition);
  }

  function init() {
    bindTradeEvents();
    loadSavedTrades();
  }

  global.OptViz = global.OptViz || {};
  global.OptViz.Trades = {
    init,
    openTradeModal,
    calcDteFromIso,
    defaultExpDate,
  };
})(window);
