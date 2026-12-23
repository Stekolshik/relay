import { test, before, after } from "node:test";
import assert from "node:assert/strict";

// in-memory database + ephemeral port: no files touched, no port conflicts
process.env.TURSO_URL = "file::memory:";
process.env.PORT = "0";
process.env.TMDB_API_KEY = process.env.TMDB_API_KEY || "test-key";

const { default: app, ready, server, maskApiKey } = await import("../server.js");

let base = "";

before(async () => {
  await ready;
  base = `http://localhost:${server.address().port}`;
});

after(() => {
  // fetch() keeps pooled keep-alive sockets open; without this the
  // test process would never exit
  server.closeAllConnections();
  server.close();
});

test("POST saves a rating and GET returns it", async () => {
  const post = await fetch(`${base}/ratings`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ user_id: "user-a", movie_id: 42, user_rating: 8 }),
  });
  assert.equal(post.status, 200);

  const get = await fetch(`${base}/ratings?user_id=user-a`);
  assert.equal(get.status, 200);
  const data = await get.json();
  assert.deepEqual(data, { 42: { user_rating: 8 } });
});

test("POST same movie again overwrites the rating", async () => {
  await fetch(`${base}/ratings`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ user_id: "user-a", movie_id: 42, user_rating: 3 }),
  });
  const data = await (await fetch(`${base}/ratings?user_id=user-a`)).json();
  assert.deepEqual(data, { 42: { user_rating: 3 } });
});

test("POST user_rating null deletes the rating", async () => {
  await fetch(`${base}/ratings`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ user_id: "user-a", movie_id: 42, user_rating: null }),
  });
  const data = await (await fetch(`${base}/ratings?user_id=user-a`)).json();
  assert.deepEqual(data, {});
});

test("DELETE removes a rating", async () => {
  await fetch(`${base}/ratings`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ user_id: "user-b", movie_id: 7, user_rating: 5 }),
  });
  const del = await fetch(`${base}/ratings`, {
    method: "DELETE",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ user_id: "user-b", movie_id: 7 }),
  });
  assert.equal(del.status, 200);
  const data = await (await fetch(`${base}/ratings?user_id=user-b`)).json();
  assert.deepEqual(data, {});
});

test("users are isolated from each other", async () => {
  await fetch(`${base}/ratings`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ user_id: "user-c", movie_id: 1, user_rating: 9 }),
  });
  const other = await (await fetch(`${base}/ratings?user_id=user-a`)).json();
  assert.deepEqual(other, {});
});

test("invalid bodies return 400", async () => {
  const cases = [
    { movie_id: 1, user_rating: 5 }, // no user_id
    { user_id: "", movie_id: 1, user_rating: 5 }, // empty user_id
    { user_id: "u", movie_id: 0, user_rating: 5 }, // movie_id <= 0
    { user_id: "u", movie_id: 1.5, user_rating: 5 }, // not an integer
    { user_id: "u", movie_id: 1, user_rating: 0 }, // below range
    { user_id: "u", movie_id: 1, user_rating: 11 }, // above range
    { user_id: "u", movie_id: 1, user_rating: "abc" }, // not a number
    {}, // empty body
  ];
  for (const body of cases) {
    const res = await fetch(`${base}/ratings`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(body)}`);
  }
});

test("GET without user_id returns 400", async () => {
  const res = await fetch(`${base}/ratings`);
  assert.equal(res.status, 400);
});

test("concurrent POSTs all survive (no lost updates)", async () => {
  const posts = [];
  for (let i = 1; i <= 30; i++) {
    posts.push(
      fetch(`${base}/ratings`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ user_id: "stress", movie_id: i, user_rating: ((i % 10) + 1) }),
      })
    );
  }
  const results = await Promise.all(posts);
  for (const r of results) assert.equal(r.status, 200);

  const data = await (await fetch(`${base}/ratings?user_id=stress`)).json();
  assert.equal(Object.keys(data).length, 30);
});

test("/tmdb without url returns 400", async () => {
  const res = await fetch(`${base}/tmdb`);
  assert.equal(res.status, 400);
});

test("maskApiKey hides the key wherever it appears", () => {
  const dirty =
    "request to https://api.themoviedb.org/3/movie/550?api_key=SECRET-VALUE failed";
  const clean = maskApiKey(dirty);
  assert.ok(clean.includes("api_key=***"));
  assert.ok(!clean.includes("SECRET-VALUE"));
  assert.equal(maskApiKey(undefined), "");
});

test("/tmdb error details never contain the api_key", async () => {
  const original = process.env.TMDB_API_KEY;
  process.env.TMDB_API_KEY = "SECRET-VALUE";
  try {
    // offline the request fails with the URL inside the message,
    // online TMDb answers 401 - either way the key must not leak
    const res = await fetch(`${base}/tmdb?url=/movie/550`);
    const body = await res.json();
    assert.ok(!JSON.stringify(body).includes("SECRET-VALUE"));
  } finally {
    process.env.TMDB_API_KEY = original;
  }
});
