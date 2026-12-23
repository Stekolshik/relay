import express from "express";
import fetch from "node-fetch";
import dotenv from "dotenv";
import fs from "fs/promises";
import path from "path";
import crypto from "crypto";
import { createClient } from "@libsql/client";

dotenv.config();

// every log line or error detail that could contain the key passes here
export function maskApiKey(text) {
  return String(text ?? "").replace(/api_key=[^&]+/g, "api_key=***");
}

const app = express();

// JSON body parser for POST/DELETE requests
app.use(express.json());

// CORS
app.use((req, res, next) => {
  res.header("Access-Control-Allow-Origin", "*");
  res.header("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  res.header("Access-Control-Allow-Headers", "Content-Type, Authorization");
  next();
});

// ====== TMDB proxy ======
app.get("/tmdb", async (req, res) => {
  try {
    const { url, ...params } = req.query;
    if (!url) {
      return res.status(400).json({ error: 'Missing required parameter "url"' });
    }

    const searchParams = new URLSearchParams(params);
    searchParams.set("api_key", process.env.TMDB_API_KEY);

    const fullUrl = `https://api.themoviedb.org/3${url}?${searchParams.toString()}`;
    // logs are private, but they get copied into tickets/screenshots all the
    // time, so the key itself is never printed
    console.log("Full URL:", maskApiKey(fullUrl));

    const response = await fetch(fullUrl);
    if (!response.ok) throw new Error(`TMDb API error: ${response.status}`);

    const data = await response.json();
    res.json(data);
  } catch (err) {
    // node-fetch embeds the full URL (with the key) into error messages,
    // so every path that prints or returns err.message is masked too
    const safeMessage = maskApiKey(err?.message);
    console.error("TMDb Proxy error:", safeMessage);
    res.status(500).json({ error: "TMDb proxy failed", details: safeMessage });
  }
});

// ====== Proxy Images ======
app.get("/image", async (req, res) => {
  try {
    const { path: imgPath } = req.query;
    if (!imgPath) return res.status(400).json({ error: "Missing image path" });

    const imageUrl = `https://image.tmdb.org/t/p${imgPath}`;
    console.log("Image URL:", imageUrl);

    const response = await fetch(imageUrl);
    if (!response.ok) {
      return res.status(response.status).end();
    }

    res.setHeader("Content-Type", response.headers.get("content-type"));
    response.body.pipe(res);
  } catch (error) {
    console.error("Image proxying error:", error.message);
    res.status(500).json({ error: "Image proxy failed", details: error.message });
  }
});

// ====== Ratings storage (libSQL / Turso) ======
// With TURSO_URL + TURSO_TOKEN set (e.g. on Render) the data lives in Turso
// and survives container redeploys. Without them the driver falls back to a
// local SQLite file, so local dev and tests keep working unchanged.
const DB_URL = process.env.TURSO_URL || "file:ratings.db";
const db = createClient({
  url: DB_URL,
  authToken: process.env.TURSO_TOKEN,
});

await db.execute(`
  CREATE TABLE IF NOT EXISTS ratings (
    user_id     TEXT    NOT NULL,
    movie_id    INTEGER NOT NULL,
    user_rating INTEGER NOT NULL,
    updated_at  TEXT    NOT NULL,
    PRIMARY KEY (user_id, movie_id)
  )
`);

// one-time migration of the legacy ratings.json file into the database
async function migrateLegacyJson() {
  if (!DB_URL.startsWith("file:")) return;
  const legacyFile = path.join(process.cwd(), "ratings.json");
  try {
    const raw = await fs.readFile(legacyFile, "utf-8");
    const data = JSON.parse(raw);

    const statements = [];
    const now = new Date().toISOString();
    for (const [userId, movies] of Object.entries(data)) {
      for (const [movieId, entry] of Object.entries(movies)) {
        const rating = entry?.user_rating;
        if (typeof rating === "number") {
          statements.push({
            sql: `INSERT OR IGNORE INTO ratings (user_id, movie_id, user_rating, updated_at)
                  VALUES (?, ?, ?, ?)`,
            args: [String(userId), Number(movieId), rating, now],
          });
        }
      }
    }
    if (statements.length) {
      await db.batch(statements, "write");
    }

    await fs.rename(legacyFile, `${legacyFile}.imported`);
    console.log(`Migrated ${statements.length} ratings from ratings.json`);
  } catch (err) {
    if (err.code !== "ENOENT") {
      console.warn("Legacy ratings.json migration skipped:", err.message);
    }
  }
}
await migrateLegacyJson();

// the only request shape we accept; anything else -> 400
function parseRatingInput(body = {}) {
  const { user_id, movie_id, user_rating } = body;
  if (typeof user_id !== "string" || !user_id.trim() || user_id.length > 64) {
    return null;
  }
  const movieId = Number(movie_id);
  if (!Number.isInteger(movieId) || movieId <= 0) {
    return null;
  }
  if (user_rating === null || user_rating === undefined) {
    return { userId: user_id, movieId, rating: null };
  }
  const rating = Number(user_rating);
  if (!Number.isInteger(rating) || rating < 1 || rating > 10) {
    return null;
  }
  return { userId: user_id, movieId, rating };
}

// Get all user ratings
app.get("/ratings", async (req, res) => {
  try {
    const { user_id } = req.query;
    if (typeof user_id !== "string" || !user_id.trim() || user_id.length > 64) {
      return res.status(400).json({ error: "Missing user_id" });
    }

    const rs = await db.execute({
      sql: "SELECT movie_id, user_rating FROM ratings WHERE user_id = ?",
      args: [String(user_id)],
    });

    const data = {};
    for (const row of rs.rows) {
      data[row.movie_id] = { user_rating: row.user_rating };
    }

    res.json(data);
  } catch (err) {
    console.error("Error reading ratings:", err.message);
    res.status(500).json({ error: "Ratings read failed", details: err.message });
  }
});

// Save/update or delete the score
app.post("/ratings", async (req, res) => {
  try {
    const input = parseRatingInput(req.body);
    if (!input) {
      return res.status(400).json({
        error:
          "Invalid body: user_id (string), movie_id (positive integer), user_rating (integer 1-10 or null)",
      });
    }

    if (input.rating === null) {
      await db.execute({
        sql: "DELETE FROM ratings WHERE user_id = ? AND movie_id = ?",
        args: [input.userId, input.movieId],
      });
    } else {
      await db.execute({
        sql: `INSERT INTO ratings (user_id, movie_id, user_rating, updated_at)
              VALUES (?, ?, ?, ?)
              ON CONFLICT(user_id, movie_id)
              DO UPDATE SET user_rating = excluded.user_rating,
                            updated_at = excluded.updated_at`,
        args: [input.userId, input.movieId, input.rating, new Date().toISOString()],
      });
    }

    res.json({ success: true });
  } catch (err) {
    console.error("Error recording ratings:", err.message);
    res.status(500).json({ error: "Ratings write failed", details: err.message });
  }
});

// Delete a score via DELETE
app.delete("/ratings", async (req, res) => {
  try {
    const input = parseRatingInput(req.body);
    if (!input) {
      return res.status(400).json({ error: "Invalid body: need user_id and movie_id" });
    }

    await db.execute({
      sql: "DELETE FROM ratings WHERE user_id = ? AND movie_id = ?",
      args: [input.userId, input.movieId],
    });

    res.json({ success: true });
  } catch (err) {
    console.error("Rating delete error:", err.message);
    res.status(500).json({ error: "Ratings delete failed", details: err.message });
  }
});

// ====== Generating a new user_id ======
app.get("/new-user", (req, res) => {
  const id = crypto.randomUUID();
  res.json({ user_id: id });
});

// ====== Launch ======
const PORT = process.env.PORT || 4000;
export const server = app.listen(PORT, () => {
  console.log(`🔁 TMDb proxy server + ratings launched on port ${PORT}`);
});

// ready resolves once the port is listening; tests import it
// instead of guessing a hardcoded port
export const ready = new Promise((resolve) => server.once("listening", resolve));

export default app;
