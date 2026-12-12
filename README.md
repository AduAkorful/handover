# Fiber hackathon product research package

Research date: 2026-12-06 to 2026-12-07. **Locked decision (2026-12-07): Handover, pay-on-delivery requests**, where delivery is the payment, plus Lightning payment and pooled requests (see the "Locked decision" section at the top of 00 and 19, and files 26–28). Files 10–16 were rewritten for it on 2026-12-07. The earlier ReplyLock recommendation is superseded.

Start with [00 Executive summary](deliverables/00-executive-summary.md), then read [19 Decision memo](deliverables/19-final-decision-memorandum.md).

| # | File |
|---|---|
| 00 | [Executive summary](deliverables/00-executive-summary.md) |
| 01 | [Hackathon and workshop analysis](deliverables/01-hackathon-and-workshop-analysis.md) |
| 02 | [Fiber/CKB capability assessment](deliverables/02-fiber-ckb-capability-assessment.md) |
| 03 | [Global market research](deliverables/03-global-market-research.md) |
| 04 | [Opportunity landscape (101 concepts)](deliverables/04-opportunity-landscape.md) |
| 05 | [Screening and rejection log](deliverables/05-screening-and-rejection-log.md) |
| 06 | [Competitive intelligence](deliverables/06-competitive-intelligence.md) |
| 07 | [Secondary customer validation](deliverables/07-secondary-customer-validation.md) |
| 08 | [Finalist assessment](deliverables/08-finalist-assessment.md) |
| 09 | [Adversarial review and pre-mortem](deliverables/09-adversarial-review.md) |
| 10 | [Product specification](deliverables/10-selected-product-specification.md) |
| 11 | [Market sizing and business model](deliverables/11-market-sizing-and-business-model.md) |
| 12 | [Fiber integration and feasibility](deliverables/12-fiber-integration-and-feasibility.md) |
| 13 | [Go-to-market and validation plan](deliverables/13-gtm-and-validation.md) |
| 14 | [Risk assessment](deliverables/14-risk-assessment.md) |
| 15 | [Demo strategy](deliverables/15-demo-strategy.md) |
| 16 | [Quest 2 draft answers](deliverables/16-quest-2-answers.md) |
| 17 | [Founder understanding guide](deliverables/17-founder-understanding-guide.md) |
| 18 | [Evidence ledger and bibliography](deliverables/18-evidence-ledger-and-bibliography.md) |
| 19 | [Final decision memorandum](deliverables/19-final-decision-memorandum.md) |
| 20 | [Novelty-first second pass](deliverables/20-novelty-second-pass.md): 8 new ideas checked for prior art; the recommendation is unchanged |
| 21 | [Locked-bid auction validation](deliverables/21-auction-validation.md): feasible, but scores below ReplyLock; corrects the Fiber hold minimum to 160 min |
| 22 | [One engine, one product on top](deliverables/22-engine-and-product.md): proven products from other rails screened for Fiber fit; proposes pay-on-delivery requests on a shared settle-on-delivery engine |
| 23 | [Striking-idea pass](deliverables/23-striking-idea-pass.md): crowd dares on the same engine, compared with pay-on-delivery requests and ReplyLock |
| 24 | [Referee brainstorm](deliverables/24-referee-brainstorm.md): the dares mechanic with an objective referee: friend bets, crowd bounties, commitment stakes |
| 25 | [Prediction markets on Fiber](deliverables/25-prediction-markets-on-fiber.md): what exists on CKB, a betting-exchange design with locked stakes, constraints and risks |
| 26 | [Final shortlist](deliverables/26-final-shortlist.md): all options re-scored against the nine official criteria and hard rules; #1 pay-on-delivery requests |
| 27 | [Collision check for pay-on-delivery](deliverables/27-collision-check-pay-on-delivery.md): Serio (this hackathon), quake's Fiber Escrow, Werra and PactAgent already do approval-based escrow; our edge is that delivery itself releases the payment (fair exchange) |
| 28 | [Stack upgrades](deliverables/28-stack-upgrades.md): pay from any Lightning wallet via the Cross-Chain Hub (checked in the v0.10.1 source), pooled requests, a delivery record anchored on CKB, and a passkey browser-wallet foundation |
| 29 | [Sealed circles spec](deliverables/29-sealed-circles-spec.md): the product as built: hidden draws, promises on Fiber, backups paid on delivery, the hat's record on CKB |
| 30 | [Game night: hidden roles](deliverables/30-game-night-hidden-roles.md): design note only; a Mafia-style template where the draw deals roles nobody, including the server, can see. Not a bet: promises go to the pot, never to winners |
| 31 | [Quest 2 answers for sealed circles](deliverables/31-quest-2-answers-circles.md): drafts of Q1 to Q15 with sources, for the founder to rewrite in their own words. Replaces file 16 |

Raw research notes are in `research/notes/`.

The app: [web app README](apps/web/README.md), [How circles work](docs/how-circles-work.md) and the [demo walkthrough](docs/demo-walkthrough.md).
