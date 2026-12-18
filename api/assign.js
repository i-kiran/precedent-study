// Hands out the next least-filled counterbalancing slot (0..24). Vercel serverless function.
// Needs GITHUB_RESULTS_TOKEN and GITHUB_RESULTS_REPO (same private results repo as submit.js).
// Completed responses live in responses/slot<k>_<uuid>.csv; open assignments are recorded in
// claims/<epoch-ms>_slot<k>_<uuid>.txt and count for 90 minutes unless the response has arrived.
const ORIGIN = "https://i-kiran.github.io";
const N_SLOTS = 25, HOLD_MS = 90 * 60 * 1000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

module.exports = async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Origin", ORIGIN);
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.headers.origin !== ORIGIN) return res.status(403).json({ error: "Origin not permitted" });
  if (req.method === "OPTIONS") return res.status(204).end();
  if (req.method !== "POST") return res.status(405).json({ error: "POST required" });

  const token = process.env.GITHUB_RESULTS_TOKEN;
  const repository = process.env.GITHUB_RESULTS_REPO;
  const branch = process.env.GITHUB_RESULTS_BRANCH || "main";
  if (!token || !repository || !/^[\w.-]+\/[\w.-]+$/.test(repository)) return res.status(503).json({ error: "Not configured" });
  const b = typeof req.body === "string" ? JSON.parse(req.body || "{}") : (req.body || {});
  if (!UUID.test(String(b.review_id || ""))) return res.status(400).json({ error: "Invalid ID" });

  const headers = { Accept: "application/vnd.github+json", Authorization: "Bearer " + token,
    "X-GitHub-Api-Version": "2022-11-28", "Content-Type": "application/json", "User-Agent": "precedent-study-collector" };
  const base = "https://api.github.com/repos/" + repository + "/contents/";
  const list = async dir => {
    const r = await fetch(base + dir + "?ref=" + encodeURIComponent(branch), { headers });
    if (r.status === 404) return [];
    if (!r.ok) throw Error("GitHub read error");
    return (await r.json()).map(f => f.name);
  };
  try {
    const [done, claims] = await Promise.all([list("responses"), list("claims")]);
    const finished = new Set(), count = Array(N_SLOTS).fill(0), now = Date.now();
    for (const n of done) { const m = n.match(/^slot(\d+)_(.+)\.csv$/); if (m && +m[1] < N_SLOTS) { count[+m[1]]++; finished.add(m[2]); } }
    for (const n of claims) {
      const m = n.match(/^(\d+)_slot(\d+)_(.+)\.txt$/);
      if (m && +m[2] < N_SLOTS && !finished.has(m[3]) && now - Number(m[1]) < HOLD_MS) count[+m[2]]++;
    }
    const min = Math.min(...count);
    const open = count.map((c, i) => c === min ? i : -1).filter(i => i >= 0);
    const slot = open[Math.floor(Math.random() * open.length)];
    const put = await fetch(base + "claims/" + now + "_slot" + slot + "_" + b.review_id + ".txt", {
      method: "PUT", headers,
      body: JSON.stringify({ message: "Claim slot " + slot, content: Buffer.from(new Date(now).toISOString()).toString("base64"), branch })
    });
    if (!put.ok) throw Error("GitHub write error");
    return res.status(200).json({ slot });
  } catch (e) {
    return res.status(502).json({ error: "Assignment unavailable" });
  }
};
