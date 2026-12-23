# tmdb-relay

Backend for my [Movie App](https://github.com/Stekolshik/my-portf). Two jobs:

- proxy TMDB API and image requests (the api key stays on the server and is masked in logs)
- store user movie ratings

## Stack
Node.js (>= 20), Express, SQLite (better-sqlite3), node-fetch.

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
SQLite (`ratings.db`, WAL mode). On first start a legacy `ratings.json` is migrated into the database automatically. Set `RATINGS_DB=:memory:` to keep data in RAM (used by tests).

## Run
```bash
npm install
# put TMDB_API_KEY into .env
npm start
```
Port is 4000 by default, change it with the `PORT` env variable.

## Tests
```bash
npm test
```
11 integration tests with the built-in node:test runner: the server starts on a random port with an in-memory SQLite database. They cover save/update/delete, user isolation, eight invalid-body cases (400), 30 concurrent POSTs without lost updates, and checks that the api key never leaks into logs or error responses.
