# OptViz — Interactive Options & Greeks Visualizer

An interactive Black-Scholes-Merton options, Greeks, event-variance, and live Alpaca SIP/OPRA chain visualizer.

## Features
- **Interactive Payoff & Greeks**: Live sliders for Stock Price (`S`), Anchor Strike (`K`), Days to Expiry (`DTE` with **▶ Play** time-lapse), Implied Volatility (`IV`), Risk-Free Rate (`r`), and Dividend Yield (`q`).
- **Full Greeks Suite**: Delta ($\Delta$), Gamma ($\Gamma$), Theta ($\Theta$), Vega ($\mathcal{V}$), Rho ($\rho$), plus 2nd-order Vanna & Charm, Breakevens, Max Profit/Loss, and log-normal Probability of Profit + 1σ expected move.
- **Event / Earnings Decay Simulator**: Compare smooth Black-Scholes time decay against lumpy event variance (IV creeping up before an event and crushing off a cliff right after).
- **Enter My Trade & My Open Trades**: Enter options you currently hold with your exact price paid per share, expiration date, and quantity, then simulate their value at future dates, prices, and IVs. Saved trades stay private in your browser's `localStorage`.
- **Optional Live Alpaca SIP & OPRA Chains**: Click **Alpaca SIP** in the header to enter your own Alpaca API Key & Secret. When hosted statically on GitHub Pages, keys are stored only in your browser's `localStorage` and sent directly to `https://data.alpaca.markets`.

## Run Locally
```bash
python server.py
# Open http://127.0.0.1:8765
```
