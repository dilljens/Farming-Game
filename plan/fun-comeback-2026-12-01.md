# Fun research + comeback proposal — Farming-Game (2026-12-01)

Ported from `pact-v2/docs/fun-research.md`. Web search backends were down;
sources are arXiv papers via axe-research (Flow Theory / Eggy Party engagement;
SDT motivation reviews; MDA-adjacent dynamics literature; GBG framework) plus
PACT v2 sim data (53% comebacks, 1600-game ladder, 15 bots).

## Why PACT comes back and Farming-Game doesn't

PACT: 53% of games the half-time trailer still wins. Farming-Game: leader stays leader.
Same root difference in both codebases:

- PACT taxes the LEADER'S ENGINE (upkeep: 1E/3 engines, brownout; revolution strips
  the lead resource; audit hits richest). The tax scales with the lead itself.
- Farming-Game taxes the leader's PRICES (rubberband: leader pays 1.1x, trailer 0.9x,
  only after $70k). But the lead isn't prices — it's compounding INCOME
  (more land → more harvests → more cattle → more rent). A 10% price tax can't
  touch 2x income. The rich get richer at the income layer, taxed at the price layer.

## What fun research says (applies to both games)

1. Flow (challenge ≈ skill): PACT's 53% comeback rate is elite (published ~30%).
   Farming-Game's ~0% means trailers check out early — the back half is dead air.
2. SDT autonomy/competence/relatedness: trailers with no path to win lose all three.
   A visible comeback path restores competence (I can do this) + autonomy (my choice matters).
3. Uncertainty: output randomness (dice change prices) beats input randomness (whiffed actions).
   Your events walk (±$100/harvest, zero-sum) rotates the meta but never redistributes —
   the leader rides every wave. Needs one redistributive event.
4. Known-endings beat surprise-endings: your game-time clock is good. Add a visible
   "N harvests to close" + final-window banner like PACT's final-round.

## Proposal: 3 changes, all in pricing.js (pure fns, test with pricing.test.js)

1. Progressive estate tax (the real fix). Current: +10%/unit flat — linear, leaders absorb it.
   Change `estateMult` to superlinear past room-average+2:
   steps 0-2 above avg: +10% each; steps 3-4: +20% each; step 5+: +35% each.
   The leader's 8th farm costs ~2x the trailer's 3rd. Leaders can still win —
   they just can't coast. Trailer discount unchanged.
2. Visible gap on the leaderboard. Same lesson as PACT's leader-gap readout:
   show "leader +$X ahead · you're N harvests from 2nd" per row.
   Hidden comebacks don't motivate; visible ones do (research: ~2x felt agency).
3. One redistributive event. Add `kingslayer` to the events deck:
   leader's dearest crop busts -30% for one round (deterministic off room+harvest count,
   same pattern as existing walks). Not zero-sum — funded by drama, not by others' busts.
   Fires ~1/8 rounds. The table cheers; the leader adapts.

## Log-scale values? (the question asked)

YES for display/feel, NO as a pure fix. `formatCash`-style $10k → $1.2M makes growth
feel huge (PACT does this). But log numbers without catch-up mechanics just move the
runaway to a bigger number — the leader still compounds faster. Do #1-3 first;
log display is garnish, not engine.

## Suggested order

estate tax (1 day, pure fn + tests) → gap readout (UI only) → kingslayer event (deck + test) →
re-measure: trailer-win-rate from X% to >30% over 200 rooms. If estate alone gets there, stop.
