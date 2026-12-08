# Bot group room — live-execution visibility mockups

Four static HTML mockups (light theme, real token values from `main.css`, no external assets) for stablyai/orca#? — "Make live execution visible in bot group rooms". Open any file directly in a browser.

| File | Idea |
|---|---|
| `direction-a-task-lanes.html` | Keep thread binding; draw a per-request lane spine on the left, breathing node on the running turn, plus a floating "running now" summary card. |
| `direction-b-now-dock.html` | Timeline untouched; a fixed bottom "Now" dock (one card per working member) + right-edge pips marking live/settled floors. |
| `direction-c-request-dossiers.html` | Room folds into per-request dossier cards with status badges and member chains; most task-watch oriented, biggest change. |
| `merged-now-dock-plus-activity-rows.html` | Recommended: B's dock + edge pips, plus A's tinted in-turn activity row and a request tag on the running turn's status line. |

All mockups are interactive: click dock cards / pips to scroll to and flash the target turn, clocks run live, collapsible sections and filters work in direction C.
