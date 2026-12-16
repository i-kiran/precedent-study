// Server-side receiver for the precedent-similarity study (Vercel serverless function).
// Needs env vars GITHUB_RESULTS_TOKEN and GITHUB_RESULTS_REPO (a PRIVATE results repo).
// Never expose either to client code.
const ORIGIN = "https://i-kiran.github.io";
const IDS = ["near_deep", "far_deep", "near_shallow", "far_shallow"];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function plain(v, max = 128) {
  if (v == null) return "";
  if (typeof v !== "string" || v.length > max || /[\r\n\0]/.test(v)) throw Error("Invalid metadata");
  return v;
}
function text(v, max = 2000) {
  if (typeof v !== "string" || v.length > max) throw Error("Invalid text field");
  return v;
}
function rating(v, min = 0) {
  if (!Number.isInteger(v) || v < min || v > 7) throw Error("Invalid rating");
  return v;
}
function csv(v) {
  let t = String(v == null ? "" : v);
  if (/^[\t\r\n ]*[=+\-@]/.test(t)) t = "'" + t; // CSV-injection guard
  return '"' + t.replace(/"/g, '""') + '"';
}
function validate(input) {
  const b = typeof input === "string" ? JSON.parse(input) : input;
  if (!b || typeof b !== "object" || Array.isArray(b)) throw Error("Invalid request");
  const id = plain(b.review_id, 36);
  if (!UUID.test(id)) throw Error("Invalid response ID");
  if (!Array.isArray(b.items) || b.items.length !== IDS.length) throw Error("Expected four items");
  const seen = new Set(), seenPos = new Set(), items = [];
  for (const r of b.items) {
    if (!r || !IDS.includes(r.id) || seen.has(r.id)) throw Error("Unexpected or duplicate item");
    if (!Number.isInteger(r.position) || r.position < 1 || r.position > 4 || seenPos.has(r.position)) throw Error("Invalid position");
    seen.add(r.id); seenPos.add(r.position);
    items.push({
      id: r.id, position: r.position,
      initial_sim: rating(r.initial_sim, 1), initial_just: text(r.initial_just),
      final_sim: rating(r.final_sim, 1), final_just: text(r.final_just)
    });
  }
  const study = String(b.study);
  if (!["1", "2", "3", "4", "5", "6", "7", "8", "9"].includes(study)) throw Error("Invalid study");
  return {
    id, items, study,
    pid: plain(b.pid), study_id: plain(b.study_id), session_id: plain(b.session_id),
    started_at: plain(b.started_at, 40),
    llm: rating(b.llm_likelihood),
    comments: text(b.comments || "")
  };
}

module.exports = async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Origin", ORIGIN);
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.headers.origin !== ORIGIN) return res.status(403).json({ saved: false, error: "Origin not permitted" });
  if (req.method === "OPTIONS") return res.status(204).end();
  if (req.method !== "POST") return res.status(405).json({ saved: false, error: "POST required" });
  if (Number(req.headers["content-length"] || 0) > 30000) return res.status(413).json({ saved: false, error: "Payload too large" });

  const token = process.env.GITHUB_RESULTS_TOKEN;
  const repository = process.env.GITHUB_RESULTS_REPO;
  const branch = process.env.GITHUB_RESULTS_BRANCH || "main";
  if (!token || !repository || !/^[\w.-]+\/[\w.-]+$/.test(repository))
    return res.status(503).json({ saved: false, error: "Study storage not configured" });

  let d;
  try { d = validate(req.body); } catch (e) { return res.status(400).json({ saved: false, error: e.message }); }

  const cols = ["review_id", "study", "prolific_pid", "prolific_study_id", "prolific_session_id", "started_at", "completed_at",
    "item_id", "position", "initial_weight_1_7", "initial_justification",
    "final_weight_1_7", "final_justification", "llm_likelihood_0_7", "comments"];
  const completed = new Date().toISOString();
  const rows = [cols.join(",")];
  for (const i of d.items.sort((a, b) => a.position - b.position)) {
    rows.push([d.id, d.study, d.pid, d.study_id, d.session_id, d.started_at, completed,
      i.id, i.position, i.initial_sim, i.initial_just, i.final_sim, i.final_just, d.llm, d.comments].map(csv).join(","));
  }
  const content = Buffer.from(rows.join("\r\n") + "\r\n", "utf8").toString("base64");
  const url = "https://api.github.com/repos/" + repository + "/contents/responses/study" + d.study + "_" + d.id + ".csv";
  const headers = {
    Accept: "application/vnd.github+json",
    Authorization: "Bearer " + token,
    "X-GitHub-Api-Version": "2022-11-28",
    "Content-Type": "application/json",
    "User-Agent": "precedent-study-collector"
  };
  try {
    const prior = await fetch(url + "?ref=" + encodeURIComponent(branch), { headers });
    let sha;
    if (prior.status === 200) sha = (await prior.json()).sha;
    else if (prior.status !== 404) throw Error("GitHub read error");
    const saved = await fetch(url, {
      method: "PUT", headers,
      body: JSON.stringify({ message: "Save responses " + d.id, content, branch, ...(sha ? { sha } : {}) })
    });
    if (!saved.ok) throw Error("GitHub write error");
    return res.status(200).json({ saved: true, review_id: d.id });
  } catch (e) {
    return res.status(502).json({ saved: false, error: "Response storage unavailable" });
  }
};
