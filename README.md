# Portfolio Lab

Two tools on one page, switched with tabs:

- **Stock chart** (`#/chart`): load up to three date/price CSVs and compare them on one interactive chart. From `joelin02/hello-world-chart`.
- **Sequence risk** (`#/sequence-risk`): backtest whether a retirement portfolio would have survived real historical sequences of returns. From `joelin02/sequence-risk`.

Each tool keeps its own folder (`chart/`, `sequence-risk/`) with its original script. Its stylesheet is scoped to its tab (`#view-chart`, `#view-seq`) so the two can't override each other; `shell.css` holds the shared colors and the tab bar, and `tabs.js` switches tabs from the URL hash.

Static site, no build step. Deployed on Vercel at https://jl-portfolio-lab.vercel.app.
