# Live computer use

Sofia's live computer-use mode is a server-side adaptation of streaming computer use:

- Perception uses Playwright CDP `Page.startScreencast` for browser pages, or periodic X11 capture when `SOFIA_CU_DESKTOP=true`.
- Unchanged frames are skipped. The planner receives a downscaled frame plus an accessibility/DOM delta.
- If the configured endpoint has no realtime video API, Sofia emulates streaming with rapid diffed frames on the existing vision route (`SOFIA_VISION_MODEL`, falling back to `SOFIA_MODEL`).
- The model may emit a batch of actions. Local DOM/pixel checks run between actions; the model is called again on an unexpected state, steering, or batch completion.
- `SOFIA_CU_SPEED=normal|fastest` changes batch size, verification frequency, and frame size.

## Owner controls

Only owner principals (`SOFIA_BROWSER_OWNER_PRINCIPALS`, allowlisted Discord owners, or the API key when `SOFIA_BROWSER_AUTO_APPROVE=owner`) can start desktop/input sessions or receive live-view links.

- `/live <task>` starts acting immediately, including the first obvious step such as opening a URL.
- New owner messages in the same channel steer the active session.
- `/stop` pauses Sofia and returns a watch-only live-view URL.
- `/takeover` pauses Sofia and returns a live-view URL that accepts click/type.
- `สอนฉันทำ <task>` or `/guide <task>` returns annotated screenshots and does not click.

## Safety

Before sending messages or email, purchases, or permanent deletes, Sofia pauses and asks through the existing chat approval broker. Those safety tools never auto-approve. CAPTCHA pages stop the loop.

## Metrics

Each session logs `computer.metrics` with step count, model calls, and wall time. `npm run bench:computer` runs a local fixture comparison of the old one-action loop versus batched execution.
