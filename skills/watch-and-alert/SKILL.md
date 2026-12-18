---
name: watch-and-alert
description: "Keep an eye on a price, page, feed, inbox or number and tell the user when it changes or crosses a line. Use when asked to monitor, track, watch or notify."
---

# Watch and alert

A watch compares what it finds now with what it found last time, and speaks up only when something meaningful changed.

## Pick the cheapest trigger

- **A web page.** Use `routine_create` with a `watch` trigger. Vantage reads the page itself and wakes you only with the lines that changed, so quiet checks cost nothing. On each run, decide whether the change matters before you alert.
- **Email.** Use a `mail` trigger, with `from` when only some senders matter.
- **A service that can call a web address** (GitHub, a form, a payment provider, a home server). Use a `webhook` trigger, and tell the user to copy the address and key from Settings, Routines.
- **Anything else** (an API, a number behind a login, a feed): a `time` trigger that runs a check script, as below.

## Steps for a scripted check

1. **Agree on the trigger.** What to look at, how to read the value, and what counts as news: a price under a threshold, a new item in a list, a page section that changed, an email from someone. If the user named no interval, use the longest one that still catches the change in time. Each check costs a model call.
2. **Write the check once, as a script.** Put it in the workspace, such as `watches/<name>.sh` or `.py`, so every run does exactly the same thing. It should print one line with the current value, or a short summary of new items. Use `curl` and `jq` for APIs and feeds, or have the check call `web_fetch` if a script cannot read the page.
3. **Keep state in a file.** The script writes the last value to `watches/<name>.state` and compares against it, so a restart loses nothing.
4. **Run it by hand** with `shell` and check the output is right before scheduling it.
5. **Schedule it** with `routine_create` and a `time` trigger. The prompt must stand on its own, for example: "Run `bash watches/gpu-price.sh`. If it prints CHANGED, tell the user with notify_user, with the old and new price and the link. Otherwise do nothing and say nothing."
6. **Tell the user** what is being watched, how often, and how to stop it: Settings, Routines, or ask you to pause or delete it.

## Mistakes to avoid

- Alerting on every run. The user stops reading alerts within a day.
- Alerting on noise. Ads, dates and counters change all the time. Judge only the part that matters, and stay silent otherwise.
- Silent failure. If the check itself breaks three runs in a row, say so once with `notify_user`.
