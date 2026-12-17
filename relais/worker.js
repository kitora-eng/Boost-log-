// Relais Boost Log pour Cloudflare Workers.
// Il garde ta clé Ballchasing côté serveur et renvoie tes matchs au format Boost Log.
//
// Réglages à faire dans Cloudflare (Settings, Variables and Secrets) :
//   BALLCHASING_TOKEN  (type Secret)  ta clé d'API Ballchasing
//   ALLOWED_ORIGIN     (type Text, facultatif)  adresse du site, sans / final.
//                      Par défaut : https://kitora-eng.github.io
//   DEBUG              (type Text, facultatif)  mets 1 pour ajouter "raw" à la réponse.

const API = 'https://ballchasing.com/api';
const DEFAULT_ORIGIN = 'https://kitora-eng.github.io';
const MAX_DEFAULT = 25;
const MAX_CAP = 40; // 1 liste + 40 détails = 41 appels, sous la limite de 50 de Cloudflare

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function allowedOrigin(env) {
  return String(env.ALLOWED_ORIGIN || DEFAULT_ORIGIN).trim().replace(/\/+$/, '');
}

function corsHeaders(env, req) {
  const allowed = allowedOrigin(env);
  const origin = req.headers.get('Origin') || '';
  const h = {
    'Vary': 'Origin',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400'
  };
  if (allowed === '*') h['Access-Control-Allow-Origin'] = '*';
  else if (origin === allowed) h['Access-Control-Allow-Origin'] = origin;
  return h;
}

function json(body, status, env, req) {
  return new Response(JSON.stringify(body), {
    status,
    headers: Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }, corsHeaders(env, req))
  });
}

function originOk(env, req) {
  const allowed = allowedOrigin(env);
  return allowed === '*' || req.headers.get('Origin') === allowed;
}

async function bc(env, path) {
  for (let essai = 0; essai < 3; essai++) {
    const res = await fetch(API + path, { headers: { Authorization: env.BALLCHASING_TOKEN } });
    if (res.status === 429) { await sleep(1500 * (essai + 1)); continue; }
    if (res.status === 401 || res.status === 403) throw new HttpError(502, 'Ballchasing refuse la clé. Vérifie le secret BALLCHASING_TOKEN dans Cloudflare.');
    if (!res.ok) throw new HttpError(502, 'Ballchasing a répondu ' + res.status + '.');
    return res.json();
  }
  throw new HttpError(429, 'Ballchasing limite les requêtes. Réessaie dans quelques minutes.');
}

function mode(r) {
  const p = String(r.playlist_id || '').toLowerCase();
  const m = p.match(/^(?:un)?ranked-(?:solo-)?(duels?|doubles|standard)$/);
  if (!m) return null; // privé, hors ligne, saison, chaos, Hoops, Rumble...
  return m[1].startsWith('duel') ? '1v1' : m[1] === 'doubles' ? '2v2' : '3v3';
}

function teamGoals(team) {
  if (!team) return 0;
  if (typeof team.goals === 'number') return team.goals;
  const core = team.stats && team.stats.core;
  if (core && typeof core.goals === 'number') return core.goals;
  return (team.players || []).reduce((s, p) => s + ((p.stats && p.stats.core && p.stats.core.goals) || 0), 0);
}

function sinceIso(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(s || ''))) return null;
  const d = new Date(s + 'T00:00:00Z');
  if (isNaN(d)) return null;
  d.setUTCDate(d.getUTCDate() - 1); // un jour de marge, les doublons sont écartés par le site
  return d.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

async function listReplays(env, nameParam, max, since) {
  let path = '/replays?count=' + max + '&sort-by=replay-date&sort-dir=desc&player-name=' + encodeURIComponent(nameParam);
  if (since) path += '&replay-date-after=' + encodeURIComponent(since);
  const page = await bc(env, path);
  return (page && page.list) || [];
}

// La liste donne déjà les joueurs de chaque équipe : on écarte les replays sans toi avant les appels de détail.
function inReplay(item, cible) {
  const names = [];
  for (const s of ['blue', 'orange']) {
    for (const p of ((item[s] && item[s].players) || [])) names.push(String(p.name).toLowerCase());
  }
  return names.length === 0 || names.includes(cible);
}

async function matches(env, player, max, since, debug) {
  // Entre guillemets, Ballchasing cherche le nom exact. Sans guillemets, tout nom qui contient le mot.
  const clean = player.replace(/"/g, '');
  let list = await listReplays(env, '"' + clean + '"', max, since);
  if (!list.length) list = await listReplays(env, clean, max, since);

  const info = { listed: list.length, skippedMode: 0, skippedPlayer: 0, skippedTie: 0 };
  const out = [];
  let raw = null;
  const cible = clean.toLowerCase();

  for (const item of list) {
    const m = mode(item);
    if (!m) { info.skippedMode++; continue; }
    if (!inReplay(item, cible)) { info.skippedPlayer++; continue; }
    await sleep(550); // Ballchasing accepte 2 requêtes par seconde
    const r = await bc(env, '/replays/' + encodeURIComponent(item.id));
    if (debug && raw === null) raw = r;

    let side = null, me = null;
    for (const s of ['blue', 'orange']) {
      const p = ((r[s] && r[s].players) || []).find((x) => String(x.name).toLowerCase() === cible);
      if (p) { side = s; me = p; }
    }
    if (!me) { info.skippedPlayer++; continue; }

    const mine = teamGoals(r[side]);
    const theirs = teamGoals(r[side === 'blue' ? 'orange' : 'blue']);
    if (mine === theirs) { info.skippedTie++; continue; }

    const core = (me.stats && me.stats.core) || {};
    out.push({
      date: String(r.date || item.date || r.created || '').slice(0, 10),
      pl: m,
      win: mine > theirs,
      score: core.score != null ? core.score : (me.score || 0),
      goals: core.goals || 0,
      assists: core.assists || 0,
      saves: core.saves || 0,
      shots: core.shots || 0,
      mvp: !!(core.mvp || me.mvp),
      bc: item.id
    });
  }

  out.reverse(); // du plus ancien au plus récent
  const body = { player, matches: out, limit: max, truncated: list.length >= max, info };
  if (debug) body.raw = raw;
  return body;
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);

    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: corsHeaders(env, req) });
    if (url.pathname === '/') {
      return new Response('Relais Boost Log actif.', { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
    }
    if (url.pathname !== '/matches' || req.method !== 'GET') return json({ error: 'Adresse inconnue.' }, 404, env, req);
    if (!env.BALLCHASING_TOKEN) return json({ error: 'Le secret BALLCHASING_TOKEN n\'est pas défini dans Cloudflare.' }, 500, env, req);
    if (!originOk(env, req)) return json({ error: 'Origine non autorisée. Vérifie la variable ALLOWED_ORIGIN.' }, 403, env, req);

    const player = (url.searchParams.get('player') || '').trim();
    if (!player || player.length > 40) return json({ error: 'Pseudo manquant ou trop long.' }, 400, env, req);
    const max = Math.min(Math.max(parseInt(url.searchParams.get('max') || '', 10) || MAX_DEFAULT, 1), MAX_CAP);

    try {
      const body = await matches(env, player, max, sinceIso(url.searchParams.get('since')), String(env.DEBUG) === '1');
      return json(body, 200, env, req);
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.message }, e.status, env, req);
      return json({ error: 'Erreur inattendue du relais.' }, 500, env, req);
    }
  }
};
