# DuoExpenses frontend

TypeScript, built by Vite and served by the API's Worker from the same address. It has no runtime
dependencies. The approved design is `docs/design/DuoExpenses.html`: `src/styles.css` is an exact
copy of its styles, and everything new is in `src/additions.css`.

## Run locally

```sh
cd frontend && npm install     # once
cd ../backend && npm install   # once
npm run dev                    # builds the frontend, then serves both
```

Open <http://localhost:8787> in **Chrome** and sign in with your local username and password. If you
have none, see "Managing credentials" in `docs/security.md` and use `--local`. This uses the local
database, not production.

Safari only keeps the session cookie over HTTPS. Use `npm run dev -- --local-protocol https`, open
<https://localhost:8787> and accept the local certificate.

To look around with synthetic data and a temporary database instead, run `npm run preview` in `backend/`
and open <http://localhost:8790>. It prints two test accounts and deletes everything when it stops.

Saving a file rebuilds everything; reload the page to see it. Vite's own development server does not
work here, because the API only accepts requests from its own address.

## Check

```sh
npm run typecheck
npm test                                    # money, dates, analytics, design and privacy rules
npx playwright install chromium webkit      # once
npm run test:browser                        # the real Worker, with temporary databases
```

Browser tests never read `backend/.dev.vars` or the local database. They compare every section with
the prototype pixel by pixel and leave the screenshots in `test-results/visual/`.
Pictures of the split and notification screens are in `test-results/v1.1/`. No test contacts a push service.

## Notifications

`public/sw.js` only shows notifications. It must never get a `fetch` handler or a cache, because
responses are financial data. It is registered when someone turns notifications on, not before.
