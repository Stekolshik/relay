# tmdb-relay

Backend for my [Movie App](https://github.com/Stekolshik/my-portf). Two jobs:

- proxy TMDB API and image requests (the api key stays on the server and is masked in logs)
- store user movie ratings

## Stack
Node.js (>= 20), Express, Turso (libSQL) via @libsql/client, node-fetch.

## Endpoints
- `GET /tmdb?url=...` - TMDB proxy, api key is added server-side
- `GET /image?path=...` - TMDB image proxy
- `GET /ratings?user_id=...` - all ratings of a user
- `POST /ratings` - save a rating (`{user_id, movie_id, user_rating}`), `user_rating: null` deletes it
- `DELETE /ratings` - delete a rating
- `GET /new-user` - fresh UUID for a new account

## Validation
`user_id` - non-empty string up to 64 chars, `movie_id` - positive integer, `user_rating` - integer 1-10 or null. Anything else gets a 400.

## Storage
Ratings are stored in [Turso](https://turso.tech) (libSQL, SQLite-compatible, free tier). Reason: a free Render instance has an ephemeral filesystem - local files, including the database file, are wiped whenever the service redeploys or spins down. Keeping the data in Turso means ratings survive redeploys, sleep cycles and container replacement.

The connection is configured with two environment variables: `TURSO_URL` and `TURSO_TOKEN`. Without them the driver falls back to a local SQLite file (`file:ratings.db`), which is handy for development and tests. On first start a legacy `ratings.json` is migrated into the database automatically.

## Run
```bash
npm install
# put TMDB_API_KEY into .env (locally; on Render it is set in the dashboard)
# optional, for persistent cloud storage:
#   TURSO_URL=libsql://your-db.turso.io
#   TURSO_TOKEN=your-token
npm start
```
Port is 4000 by default, change it with the `PORT` env variable.

## Tests
```bash
npm test
```
11 integration tests with the built-in node:test runner: the server starts on a random port with an in-memory SQLite database. They cover save/update/delete, user isolation, eight invalid-body cases (400), 30 concurrent POSTs without lost updates, and checks that the api key never leaks into logs or error responses.
