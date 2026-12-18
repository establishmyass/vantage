---
name: opportunity-research
description: "Find and check a way to make money that others have not priced in yet: a gap between what something costs and what people will pay, or news that has not spread. Use when asked to find opportunities, ideas or an edge in a market."
---

# Opportunity research

The goal is a short list of opportunities the user can act on, each with the facts behind it, what it would take, and what could go wrong. Fewer, checked ideas beat many guesses.

## Steps

1. **Pin down the field.** Market, budget, time the user can give, and what they will not do. If memory already says, use it. If not, pick sensible defaults and state them.
2. **Look where the gap would show.** Good sources:
   - Price gaps: the same item on two marketplaces, wholesale against retail, one country against another.
   - Demand nobody serves well: forum and Reddit threads asking for a tool, one-star reviews of the market leader, job posts for work that could be a product.
   - Fresh information: regulatory filings, changelogs, release notes, government tenders, court and patent records, before the press picks them up.
   Use `web_search` with several phrasings, then `web_fetch` the primary source. Use the browser add-on for pages that need JavaScript or a login.
3. **Check every claim twice.** A number counts when two independent sources agree, or when it comes from the primary source itself. Mark the rest as guesses.
4. **Size it.** For each idea, estimate in money and time:
   - revenue per sale, unit or month, and how many,
   - cost to start, and cost per sale,
   - time until the first money arrives,
   - how long the gap will last before others close it.
5. **Kill weak ideas.** Drop anything that needs more than the user's budget, depends on one unverified fact, breaks a platform's rules in a way that gets accounts closed, or pays less than the user's time is worth.
6. **Report.** For each idea that survives, five lines: what it is, the evidence (with links), the numbers, the first step, the main risk. Rank by expected money per hour of the user's time.
7. **Keep it alive.** Save the key facts with `memory_save`. If prices or news should be watched, load the `watch-and-alert` skill and set that up.

## Mistakes to avoid

- Counting a trend because one article says so.
- Ignoring fees, shipping, taxes, refunds and platform cuts. They often eat the whole margin.
- Spending money or contacting people without asking. Research is free; acting on it goes through `ask_user` first.
