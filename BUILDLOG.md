# Build log, 14 December 2026 (IST)

Times are taken from the shell clock and the server log.

| Time | What happened |
|---|---|
| 20:48 | Clock starts. Feature list taken from base44.com/features and docs.base44.com. |
| 20:52 | Server, SDK and builder written; Kiln is up on port 4300. |
| 20:52 | First build hangs. Gemini answers 503 "high demand", and the server waits about 12 s on each of 10 keys before giving up on a model. |
| 20:56 | Fix: a 503 skips straight to the next model, with a 120 s limit per call. Model order changed to the ones answering today. |
| 20:57 | HabitFlow v1 built in 31.2 s (gemini-3-flash-preview): 2 tables and its own login. |
| 20:57 | Logins tested: user B cannot see or fetch user A's habit. AI call 6.6 s. Email and file upload tested. |
| 20:57 | Bug: a wrong password said "needs 6 characters". Fixed. Owner-only tables no longer get sample rows nobody could see. |
| 20:58 | Chat edit "streak counter + progress ring": two models were overloaded, and the third (gemini-3.5-flash-lite) did it in 17.9 s. |
| 20:58 | Visual edit, roll-back to v1 (byte for byte), restore, publish at /p/habitflow/, custom domain checked with a Host header, duplicate. |
| 20:59 | Team Feedback Board built in 41.5 s, with a backend function. A second viewer got live create and update events; topIdeas ran on the server in 1 ms. |
| 21:00 | Visual editor tested by clicking: heading recoloured, no AI call. |

## Filming day fix (14 Dec, 21:20)
- While re-filming, gemini-3.5-flash-lite returned a page with no Tailwind tag, so the app showed unstyled. Fix: Kiln now adds the Tailwind tag when a page forgot it (`servePage`).
