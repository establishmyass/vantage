---
name: launch-digital-product
description: "Take a digital product from idea to first sale: a tool, template, dataset, guide or small web service that people pay for. Use when asked to build something to sell, or to make money by selling software or content."
---

# Launch a digital product

Sell the shovels: a small product that saves a defined group of people time or money. The target is a first sale, quickly, then more of what worked.

## Steps

1. **Prove demand before building.** Find at least three signs that people pay for this already: competitors with prices and reviews, people asking for it in forums, search interest. Use the `opportunity-research` skill if the idea is not fixed yet.
2. **Define the smallest sellable version.** One buyer, one problem, one result. Write it down in five lines: who it is for, what they get, the price, why it beats the alternative, and what is left out.
3. **Build it.** For code, give the work to a coding agent with `delegate` (Claude Code or Codex), with the five lines as the brief, and check the result yourself. Keep everything in the workspace under git.
4. **Set up payment.** With the Stripe add-on: a product, a price and a payment link. Without it, tell the user what to create and where.
5. **Make a page that sells.** One page: the problem, the result, proof, price, buy button. Host it where the user agrees: on this server behind a path, or on a static host.
6. **Launch where the buyers are.** The forums, communities and marketplaces from step 1. Write posts that help first and sell second, and follow each community's rules.
7. **Measure and decide.** After a week: visits, sales, refunds, questions. Double down on the channel that sold, fix what buyers asked about, or stop.
8. **Save what you learned** with `skill_save` or `memory_save`, so the next launch is faster.

## Ask the user first

Anything that spends money, publishes under their name, signs them up for a service, or sets a price: say what and why, and use `ask_user`.

## Mistakes to avoid

- Building for weeks before anyone has said they would pay.
- Pricing too low. A tool that saves a professional an hour is worth more than a coffee.
- Spamming communities. It gets the account banned and the product ignored.
