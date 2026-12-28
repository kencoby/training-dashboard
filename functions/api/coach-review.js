// POST /api/coach-review — writes a fresh coach review on demand (the Home
// "↻ Refresh" button). Same job as the scheduled Claude coach: reads
// day_reports (last 7 days) and daily_reviews (today + last 3 days), asks the
// AI for one blunt review, appends it to today's list in daily_reviews.
//
// AI used, in order, falling through to the next if one fails: Anthropic (if
// ANTHROPIC_API_KEY is set), Gemini (GEMINI_API_KEY; GEMINI_MODEL to pin a model,
// COACH_USE_GEMINI=0 to skip it), Cloudflare Workers AI (binding "AI").
import { sbGet, sbSet } from './_supabase.js';

const CORS = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type'
};
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: CORS });

const EXAM = '2027-02-02'; // AKT
const OSCE = '2027-01-19'; // OSCE 19–21 Jan 2027, sitting all three days
const PLAN_RESTART = '2026-12-03';
const MIN_GAP_MIN = 3; // don't write two reviews within 3 minutes

function londonNow() {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'long', hourCycle: 'h23'
  }).formatToParts(new Date()).map(p => [p.type, p.value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, hm: `${parts.hour}:${parts.minute}`, h: +parts.hour, weekday: parts.weekday };
}
const addDays = (ds, n) => { const d = new Date(ds + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const daysBetween = (a, b) => Math.round((new Date(b + 'T12:00:00Z') - new Date(a + 'T12:00:00Z')) / 864e5);

const SYSTEM = `You are Phil's blunt, personal accountability coach. Write ONE review of his day so far. Work only from the data given — never invent numbers or events.

WHO PHIL IS: final-year medical student (Swansea), on placements, HCA bank shifts at weekends. UKMLA OSCE on 19–21 Jan 2027 (sitting all three days) and AKT on 2–3 Feb 2027 — the top priority. Daily revision order: (1) individual conditions on Geeky Medics, (2) deep dive on harder flagged topics, (3) 30 Passmedicine questions on the day's specialty, (4) OSCE stations, (5) evening Anki. Sundays are rest/catch-up days. Shorter shifts (e.g. 07:00–15:00) are one-system revision days; 12-hour shifts are no-revision days. Training: 12-week half marathon plan from 28 Dec 2026 to the half on Sun 21 Mar 2027 (goal 1:30–1:32, set by a 10K time trial in week 7). Week 1 is a 5K week: sub-19 5K attempt on Thu 31 Dec, no leg sessions. From 4 Jan: Mon Push, Tue threshold run + heavy Legs ~6 h later, Wed easy ride + Pull (easy 30–35 min run instead of the ride from week 5, except AKT week), Thu easy run + light Lower, Fri Upper, Sat rest, Sun long run. Paces: easy 5:15–5:45, threshold 4:10–4:15, HM 4:16–4:22 /km. Protect Tuesday's and Sunday's runs. Steps goal 20,000 (walking pad top-ups). Calorie/protein targets are in the report. Sleep goal 8h. He's trying to lose fat. The revision plan restarted on 3 Dec 2026 — nothing before that counts as missed revision.

HOW TO WRITE: talk to him directly like a real coach who knows him — second person, plain sentences, no bullet lists, no headings, no emoji. Be specific with numbers ("5 of 17 cardio topics, no questions yet", "1,450 kcal and only 46 g protein against 185 g"). Credit genuine wins plainly; call out misses bluntly and say what it costs (use the days-to-exam figure given). Connect areas when relevant (poor sleep → stalled revision; low protein on a gym day). Use earlier reviews to follow up on what was asked ("At lunch I said X — did it happen?") without repeating their wording. If something wasn't logged (no food, nothing ticked), call it a tracking miss, not a guess. If the report's updatedAt is old, say revision status is unknown since then rather than zero. Steps that look implausibly low during a shift may just be an unsynced phone — say so. On a genuinely good day say well done and mean it; on a bad day don't soften it, but end with what to do next. Finish with 1–3 concrete, specific instructions (what, and by when). Don't moralise, don't give medical advice, don't mention finances.

Reply with a single JSON object only, no markdown: {"score": <1-10 integer for the day so far, or the whole day for a final review>, "headline": "<max 70 chars, punchy, specific>", "text": "<the review; separate paragraphs with \\n\\n>"}`;

function extractJson(text) {
  const s = String(text || ''); const a = s.indexOf('{'), b = s.lastIndexOf('}');
  return JSON.parse(a >= 0 && b > a ? s.slice(a, b + 1) : s);
}

async function askAnthropic(env, system, user) {
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model: env.ANTHROPIC_MODEL || 'claude-sonnet-5-5', max_tokens: 1500, system, messages: [{ role: 'user', content: user }] })
  });
  const d = await res.json();
  if (!res.ok) throw new Error(`Anthropic: ${d.error?.message || res.status}`);
  return (d.content || []).filter(c => c.type === 'text').map(c => c.text).join('');
}
async function askGemini(env, system, user) {
  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${env.GEMINI_MODEL || 'gemini-flash-latest'}:generateContent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': env.GEMINI_API_KEY },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: system }] },
      contents: [{ role: 'user', parts: [{ text: user }] }],
      generationConfig: { maxOutputTokens: 8192, temperature: 0.7, responseMimeType: 'application/json' }
    })
  });
  const d = await res.json();
  if (!res.ok) throw new Error(`Gemini: ${d.error?.message || res.status}`);
  const text = (d.candidates?.[0]?.content?.parts || []).filter(p => p.text && !p.thought).map(p => p.text).join('');
  if (!text) throw new Error(`Gemini: empty reply (${d.candidates?.[0]?.finishReason || 'no candidates'})`);
  return text;
}
async function askWorkersAI(env, system, user) {
  const out = await env.AI.run('@cf/meta/llama-3.3-70b-instruct-fp8-fast', {
    messages: [{ role: 'system', content: system }, { role: 'user', content: user }], max_tokens: 1500
  });
  const r = out.response;
  return r == null ? '' : typeof r === 'string' ? r : JSON.stringify(r);
}
// Best available first; if one fails (quota, outage, bad JSON) the next one is tried.
async function ask(env, system, user) {
  const order = [];
  if (env.ANTHROPIC_API_KEY) order.push(['claude', askAnthropic]);
  if (env.GEMINI_API_KEY && env.COACH_USE_GEMINI !== '0') order.push(['gemini', askGemini]);
  if (env.AI) order.push(['workers-ai', askWorkersAI]);
  if (!order.length) throw new Error('No AI configured: add GEMINI_API_KEY (free at aistudio.google.com) in Cloudflare Pages');
  const errors = [];
  for (const [via, fn] of order) {
    try {
      const out = extractJson(await fn(env, system, user));
      if (out && out.text && out.headline) return { out, via };
      errors.push(`${via}: reply missing the review`);
    } catch (e) { errors.push(e.message); }
  }
  throw new Error(errors.join(' · '));
}

export async function onRequest({ request, env }) {
  if (request.method === 'OPTIONS') return json(200, {});
  if (request.method !== 'POST') return json(405, { error: 'Method not allowed' });
  if (!env.SUPABASE_URL || !env.SUPABASE_KEY) return json(500, { error: 'Supabase not configured' });

  const now = londonNow(), today = now.date;
  const kind = now.h < 11 ? 'morning' : now.h < 15 ? 'midday' : now.h < 20 ? 'evening' : 'final';
  const words = kind === 'final' ? '250–400 words: a full end-of-day review of every area, a verdict on the day and the plan for tomorrow'
    : kind === 'evening' ? '120–200 words: what\'s done, what\'s behind, focused on the rest of tonight'
    : kind === 'midday' ? '120–200 words: what\'s done, what\'s behind, what must happen this afternoon/evening'
    : '100–180 words: the day is only starting — a quick verdict on yesterday (from yesterday\'s report) and a realistic plan for today around the calendar. Do NOT criticise today for things not done yet: almost nothing is expected this early';

  let reports, reviews;
  try { [reports, reviews] = await Promise.all([sbGet(env, 'day_reports'), sbGet(env, 'daily_reviews')]); }
  catch (e) { return json(502, { error: e.message }); }
  reports = reports || {}; reviews = reviews || {};

  const todays = reviews[today] || [];
  const last = todays[todays.length - 1];
  if (last && last.at) {
    const [h, m] = last.at.split(':').map(Number), [nh, nm] = now.hm.split(':').map(Number);
    if ((nh * 60 + nm) - (h * 60 + m) < MIN_GAP_MIN && (nh * 60 + nm) >= (h * 60 + m)) return json(429, { error: 'A review was written a moment ago — try again in a few minutes', entry: last });
  }
  if (!reports[today]) return json(409, { error: 'No report for today yet — open the dashboard for a few seconds so it can send one' });

  const week = Object.fromEntries(Object.keys(reports).filter(d => d >= addDays(today, -6) && d <= today).sort().map(d => [d, reports[d]]));
  const pastReviews = Object.fromEntries(Object.keys(reviews).filter(d => d >= addDays(today, -3) && d <= today).sort().map(d => [d, reviews[d]]));
  // Spell out where each of today's calendar events sits relative to NOW, so
  // the model doesn't guess (it once claimed he was 6 h into a shift at 06:50).
  const nowMin = now.h * 60 + +now.hm.slice(3);
  const fmt = m => `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}`;
  const timeline = (reports[today].calendar || []).map(line => {
    const t = /^(\d{1,2}):(\d{2})\s*[–-]\s*(\d{1,2}):(\d{2})/.exec(line);
    if (!t) return `- ${line}`;
    const s0 = +t[1] * 60 + +t[2], e0 = +t[3] * 60 + +t[4];
    const st = nowMin < s0 ? `NOT STARTED — starts in ${fmt(s0 - nowMin)}` : nowMin < e0 ? `IN PROGRESS — ${fmt(nowMin - s0)} in, ${fmt(e0 - nowMin)} left` : 'FINISHED';
    return `- ${line} → ${st}`;
  }).join('\n') || '- nothing in the calendar';
  const user = `NOW: ${now.weekday} ${today} ${now.hm} (Europe/London) — ${fmt(nowMin)} into the day. Review kind: "${kind}" — ${words}.
TODAY'S CALENDAR RELATIVE TO NOW (trust this, don't work it out yourself):
${timeline}
TIMING RULES: only judge what could reasonably have been done by ${now.hm}. Every instruction's deadline must be later than ${now.hm} and must fit in a gap that isn't inside a calendar event above (e.g. no "revise by 14:00" during a 07:00–15:00 shift unless on a break). Food not logged yet before lunchtime is not a miss.
UKMLA OSCE (19–21 Jan, all three days) is ${daysBetween(today, OSCE)} days away; AKT (2–3 Feb) is ${daysBetween(today, EXAM)} days away. Plan restarted ${PLAN_RESTART}.

DAY REPORTS (last 7 days, today last; updatedAt is UTC):
${JSON.stringify(week)}

EARLIER REVIEWS (today and the last 3 days — follow up on what you told him):
${JSON.stringify(pastReviews)}`;

  let out, via;
  try { ({ out, via } = await ask(env, SYSTEM, user)); }
  catch (e) { return json(502, { error: e.message }); }
  const score = Math.max(1, Math.min(10, Math.round(+out.score || 0))) || null;
  if (!out.text || !out.headline) return json(502, { error: 'The AI reply was missing the review text' });
  const entry = { at: now.hm, kind, score, headline: String(out.headline).slice(0, 90), text: String(out.text), manual: true, via };

  const keepFrom = addDays(today, -13);
  const merged = { ...reviews, [today]: [...todays, entry] };
  const pruned = Object.fromEntries(Object.keys(merged).filter(d => d >= keepFrom).sort().map(d => [d, merged[d]]));
  try { await sbSet(env, 'daily_reviews', pruned); } catch (e) { return json(502, { error: e.message }); }
  return json(200, { ok: true, date: today, entry, data: pruned });
}
