# Kiln

Describe an app in one sentence and get a working app. The app comes with its own database, user logins, AI calls, file uploads, email, backend functions, live updates and a public link.

Kiln is a rebuild of the idea behind [Base44](https://base44.com), the AI app builder Wix bought in June 2025. It was built for the AI Era by Neel YouTube channel, from Base44's public feature list only. No Base44 code was seen or used.

**Zero dependencies.** It is one Node server file, one builder page and one small SDK, in about 1,000 lines. Gemini writes the apps.

## Run it

```bash
echo "GEMINI_API_KEY=your-key" > .env
node server.mjs
```

Open http://localhost:4300 and describe an app. To use more than one key, add `GEMINI_API_KEY_2`, `_3`, and so on. Kiln switches to the next key when one hits its rate limit.

## What it does

| Feature | How |
|---|---|
| Prompt to app | Gemini returns one JSON: tables (JSON schema), sample rows, backend functions, and one HTML page |
| Built-in database | One JSON file per app; Mongo-style filters (`$gt`, `$in`, `$regex`...), sort, limit, schema checks |
| Logins | Email and password per app, scrypt hashes, session tokens. A table marked `ownerOnly` shows each user only their own rows |
| Integrations | `kiln.ai.generate`, `kiln.ai.json`, `kiln.files.upload`, `kiln.email.send` (emails go to an outbox you can see in the builder) |
| Backend functions | Code written by the model, run on the server in a separate VM context with a time limit |
| Live updates | Server-Sent Events: every create, update and delete reaches every open copy of the app |
| Chat edits | "Add a search box" gives a new version; selected elements can be edited by chat too |
| Visual editor | Click any text or colour in the preview and change it directly, with no AI call |
| Versions | Every change is a version; restoring an old one makes a new version, so nothing is lost |
| Publish | Freezes a version at `/p/<name>/` |
| Custom domains | Add a domain, point its DNS at the server, and Kiln serves that app on it |
| Workspace | List, duplicate, delete, copy the preview link |
| Engine room | `/engine` shows the builder next to the live server log |

## The SDK every generated app gets

```js
await kiln.entities.Habit.list({ filter: { done: false }, sort: '-created_date' })
await kiln.entities.Habit.create({ name: 'Drink water' })
await kiln.auth.login(email, password)
await kiln.ai.generate('Write a motivating line')
await kiln.files.upload(input.files[0])     // -> { url }
await kiln.email.send({ to, subject, body })
await kiln.functions.topIdeas({})
kiln.subscribe((e) => console.log(e.op, e.entity, e.row))
```

## Safety notes

Kiln runs code that a model wrote, both in the browser and in backend functions. `node:vm` is not a security wall. Run Kiln on your own machine, or put each app in its own container, before you let strangers build on it. Emails are only written to an outbox; connect a mail provider before you send real ones.

## License

MIT
