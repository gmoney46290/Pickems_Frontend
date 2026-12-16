// Add every bowl/CFP game that has both teams set and hasn't kicked off (same as the page's
// "Add bowls from ESPN" button). Safe to re-run: only new games are added.
//   node --env-file=.env scripts/load-bowls.mjs
import { createClient } from '@supabase/supabase-js';
import { getJson } from './legacy-codes.mjs';

const season = new Date().getMonth() < 6 ? new Date().getFullYear() - 1 : new Date().getFullYear();
const sb = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });

const d = await getJson(`https://site.api.espn.com/apis/site/v2/sports/football/college-football/scoreboard?seasontype=3&week=1&dates=${season}&groups=80&limit=400`);
const have = new Set(((await sb.from('bowl_games').select('id').eq('season', season)).data ?? []).map(r => r.id));

const games = [], teams = new Map(), skipped = [];
for (const e of d.events ?? []) {
  const c = e.competitions[0];
  const home = c.competitors.find(t => t.homeAway === 'home'), away = c.competitors.find(t => t.homeAway === 'away');
  const name = c.notes?.[0]?.headline ?? e.name;
  if (have.has(e.id)) continue;
  if (e.status?.type?.state !== 'pre' || Date.parse(e.date) <= Date.now()) { skipped.push(`${name} (already started)`); continue; }
  if ([home, away].some(t => !t?.team?.id || /TBD/i.test(t.team.abbreviation ?? ''))) { skipped.push(`${name} (teams TBD)`); continue; }
  const o = c.odds?.[0];
  let spread = null;
  if (o && typeof o.spread === 'number') spread = (o.homeTeamOdds?.favorite ?? String(o.details ?? '').startsWith(home.team.abbreviation + ' ')) ? -Math.abs(o.spread) : Math.abs(o.spread);
  for (const t of [home.team, away.team])
    // no legacy_code key: an upsert only touches the columns it sends, so old sheet codes survive
    teams.set(`cfb-${t.id}`, { id: `cfb-${t.id}`, league: 'cfb', espn_id: t.id, abbr: t.abbreviation, short_name: t.shortDisplayName, name: t.displayName, logo: t.logo ?? null, color: t.color ? `#${t.color}` : null, alt_color: t.alternateColor ? `#${t.alternateColor}` : null });
  games.push({ id: e.id, season, name, is_cfp: /college football playoff/i.test(name), kickoff: e.date, away_team_id: `cfb-${away.team.id}`, home_team_id: `cfb-${home.team.id}`, neutral: !!c.neutralSite, home_spread: spread ?? 0, market_spread: spread, _label: `${e.shortName} ${o?.details ?? 'no line (PK)'}` });
}

if (teams.size) { const { error } = await sb.from('teams').upsert([...teams.values()]); if (error) throw new Error(error.message); }
if (games.length) { const { error } = await sb.from('bowl_games').insert(games.map(({ _label, ...g }) => g)); if (error) throw new Error(error.message); }
console.log(`added ${games.length} games (season ${season}); skipped ${skipped.length}`);
for (const g of games) console.log('  +', g.kickoff.slice(5, 16), g.is_cfp ? '[CFP]' : '     ', g.name.slice(0, 44).padEnd(44), g._label);
for (const s of skipped) console.log('  -', s);
