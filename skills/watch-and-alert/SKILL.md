---
name: watch-and-alert
description: "Keep an eye on a price, page, feed, inbox or number and tell the user when it changes or crosses a line. Use when asked to monitor, track, watch or notify."
---

# Watch and alert

A watch is a scheduled check that compares what it finds now with what it found last time, and speaks up only when something meaningful changed.

## Steps

1. **Agree on the trigger.** What to look at, how to read the value, and what counts as news: a price under a threshold, a new item in a list, a page section that changed, an email from someone. If the user named no interval, use the longest one that still catches the change in time. Each check costs a model call.
2. **Write the check once, as a script.** Put it in the workspace, such as `watches/<name>.sh` or `.py`, so every run does exactly the same thing. It should print one line with the current value, or a short summary of new items. Use `curl` and `jq` for APIs and feeds, or have the check call `web_fetch` if a script cannot read the page.
3. **Keep state in a file.** The script writes the last value to `watches/<name>.state` and compares against it, so a restart loses nothing.
4. **Run it by hand** with `shell` and check the output is right before scheduling it.
5. **Schedule it** with `schedule_create`. The prompt must stand on its own, for example: "Run `bash watches/gpu-price.sh`. If it prints CHANGED, tell the user with notify_user, with the old and new price and the link. Otherwise do nothing and say nothing."
6. **Tell the user** what is being watched, how often, and how to stop it (`schedule_cancel` with its number).

## Mistakes to avoid

- Alerting on every run. The user stops reading alerts within a day.
- Comparing whole pages. Ads, dates and counters change all the time. Compare only the part that matters.
- Silent failure. If the check itself breaks three runs in a row, say so once with `notify_user`.
