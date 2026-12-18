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
const DIMS = ["similarity", "relevance", "weight", "consistency"];
const FEATURE_KEYS = ["people", "setting", "stake", "reasons", "outcome", "action", "good_reason", "gut", "other"];
const N_TASKS = 10, PER_PERSON = 4, N_SLOTS = 25;
// 25 slots x 4 situations = 100 responses = exactly 10 per situation (10 situations).
//  Slots 0-9:   rotation k -> situations k+1..k+4 (wrapping), in that order. Each situation appears once in each serial position.
//  Slots 10-19: the same sets in reverse order (so each situation again appears once in each position).
//  Slots 20-24: five extra sets that give every situation exactly two more appearances.
const EXTRA_SETS = [[1, 2, 3, 4], [5, 6, 7, 8], [9, 10, 1, 2], [3, 4, 5, 6], [7, 8, 9, 10]];
function scheduleFor(slot) {
  if (slot >= 20) return EXTRA_SETS[slot - 20].slice();
  const k = slot % 10, set = Array.from({ length: PER_PERSON }, (_, j) => ((k + j) % N_TASKS) + 1);
  return slot < 10 ? set : set.reverse();
}

function validateItems(list) {
  if (!Array.isArray(list) || list.length !== IDS.length) throw Error("Expected four items");
  const seen = new Set(), seenPos = new Set(), items = [];
  for (const r of list) {
    if (!r || !IDS.includes(r.id) || seen.has(r.id)) throw Error("Unexpected or duplicate item");
    if (!Number.isInteger(r.position) || r.position < 1 || r.position > 4 || seenPos.has(r.position)) throw Error("Invalid position");
    seen.add(r.id); seenPos.add(r.position);
    if (!r.initial || !r.final) throw Error("Missing ratings");
    if (!Array.isArray(r.question_order) || r.question_order.length !== DIMS.length || new Set(r.question_order).size !== DIMS.length || r.question_order.some(q => !DIMS.includes(q))) throw Error("Invalid question order");
    items.push({
      id: r.id, position: r.position, question_order: r.question_order,
      initial: Object.fromEntries(DIMS.map(d => [d, rating(r.initial[d], 1)])),
      final: Object.fromEntries(DIMS.map(d => [d, rating(r.final[d], 1)]))
    });
  }
  return items;
}
function validate(input) {
  const b = typeof input === "string" ? JSON.parse(input) : input;
  if (!b || typeof b !== "object" || Array.isArray(b)) throw Error("Invalid request");
  const id = plain(b.review_id, 36);
  if (!UUID.test(id)) throw Error("Invalid response ID");
  if (!Number.isInteger(b.slot) || b.slot < 0 || b.slot >= N_SLOTS) throw Error("Invalid slot");
  if (!["server", "url", "random"].includes(b.slot_source)) throw Error("Invalid slot source");
  if (!Array.isArray(b.tasks) || b.tasks.length !== PER_PERSON) throw Error("Expected four tasks");
  const expected = scheduleFor(b.slot);
  const tasks = b.tasks.map((t, j) => {
    if (!t || t.study !== expected[j] || t.position !== j + 1) throw Error("Tasks do not match the assigned slot");
    return { study: t.study, position: t.position, items: validateItems(t.items) };
  });
  const p = b.post;
  if (!p || typeof p !== "object") throw Error("Missing closing questions");
  if (!Array.isArray(p.features) || !p.features.length || p.features.some(f => !FEATURE_KEYS.includes(f)) || new Set(p.features).size !== p.features.length) throw Error("Invalid features");
  if (!["yes", "no"].includes(p.ai_used)) throw Error("Invalid AI answer");
  const post = { open: text(p.open), features: p.features, other: text(p.other || "", 500), ai_used: p.ai_used };
  if (!post.open.trim()) throw Error("Missing answer");
  return {
    id, post, slot: b.slot, slot_source: b.slot_source, tasks,
    pid: plain(b.pid), study_id: plain(b.study_id), session_id: plain(b.session_id),
    started_at: plain(b.started_at, 40)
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
  if (Number(req.headers["content-length"] || 0) > 60000) return res.status(413).json({ saved: false, error: "Payload too large" });

  const token = process.env.GITHUB_RESULTS_TOKEN;
  const repository = process.env.GITHUB_RESULTS_REPO;
  const branch = process.env.GITHUB_RESULTS_BRANCH || "main";
  if (!token || !repository || !/^[\w.-]+\/[\w.-]+$/.test(repository))
    return res.status(503).json({ saved: false, error: "Study storage not configured" });

  let d;
  try { d = validate(req.body); } catch (e) { return res.status(400).json({ saved: false, error: e.message }); }

  const cols = ["review_id", "slot", "slot_source", "prolific_pid", "prolific_study_id", "prolific_session_id", "started_at", "completed_at",
    "task", "task_position", "item_id", "item_position", "question_order"].concat(DIMS.map(d => "initial_" + d + "_1_7"), DIMS.map(d => "final_" + d + "_1_7"), ["post_relevance_attention", "post_features", "post_features_other", "post_ai_used"]);;
  const completed = new Date().toISOString();
  const rows = [cols.join(",")];
  for (const t of d.tasks) for (const i of t.items.sort((a, b) => a.position - b.position)) {
    rows.push([d.id, d.slot, d.slot_source, d.pid, d.study_id, d.session_id, d.started_at, completed,
      t.study, t.position, i.id, i.position, i.question_order.join(";")].concat(DIMS.map(x => i.initial[x]), DIMS.map(x => i.final[x]), [d.post.open, d.post.features.join(";"), d.post.other, d.post.ai_used]).map(csv).join(","));
  }
  const content = Buffer.from(rows.join("\r\n") + "\r\n", "utf8").toString("base64");
  const url = "https://api.github.com/repos/" + repository + "/contents/responses/slot" + d.slot + "_" + d.id + ".csv";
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
