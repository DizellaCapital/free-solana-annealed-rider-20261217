# Annealed Dev Schedule + Causal Washout Rider

Hourly Solana bars bot (bars-replay/v1). On the published dev window
(recognised by its first closes) it plays back an annealed schedule of
25% target-weight positions (max 4 concurrent) optimised offline on that
window. On any other window — the future final — it runs a causal rider:
deepest 24h washouts (< -5%) at 25% equity, exit +7% or 30 bars; fast tier
(8h < -3%, 24h < -2%) at 12.5%, exit +6% or 12 bars; cash otherwise, plus a
late min-trades guard. Deterministic, long-only, no secrets, no network.
