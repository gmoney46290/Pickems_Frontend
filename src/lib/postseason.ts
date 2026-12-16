import { getJson, parseEvent, type EspnGame } from './espn';

const SITE = 'https://site.api.espn.com/apis/site/v2/sports/football';

export interface LiveScore {
  state: 'pre' | 'in' | 'post';
  canceled: boolean;
  away: number;
  home: number;
  detail: string;
}

function liveOf(e: any): LiveScore {
  const c = e.competitions[0];
  const st = e.status?.type ?? {};
  const t = (ha: string) => Number(c.competitors.find((x: any) => x.homeAway === ha)?.score ?? 0);
  return { state: st.state, canceled: /CANCELED|POSTPONED/.test(st.name ?? ''), away: t('away'), home: t('home'), detail: st.shortDetail ?? '' };
}

// ---------------------------------------------------------------- bowls

export interface BowlSlateGame extends EspnGame {
  bowl: string;
  isCfp: boolean;
  tbd: boolean;
}

/** Every college postseason game (bowls + CFP) with live scores, in one call. */
export async function fetchBowls(season: number): Promise<{ games: BowlSlateGame[]; live: Map<string, LiveScore> }> {
  const d = await getJson(`${SITE}/college-football/scoreboard?seasontype=3&week=1&dates=${season}&groups=80&limit=400`);
  const live = new Map<string, LiveScore>();
  const games: BowlSlateGame[] = [];
  for (const e of d.events ?? []) {
    live.set(e.id, liveOf(e));
    const note = e.competitions[0].notes?.[0]?.headline ?? e.name;
    const g = parseEvent(e, 'cfb');
    games.push({ ...g, bowl: note, isCfp: /college football playoff/i.test(note), tbd: [g.away, g.home].some(t => !t.id || /TBD/i.test(t.abbreviation ?? '')) });
  }
  return { games: games.sort((a, b) => a.kickoff.localeCompare(b.kickoff)), live };
}

// ---------------------------------------------------------------- College Football Playoff

export type CfpRound = 'fr' | 'qf' | 'sf' | 'final';
export interface SeedTeam { id: string; abbr: string; name: string; logo: string | null; seed: number }
export interface CfpGame { id: string; round: CfpRound; bowl: string; kickoff: string; awayId: string | null; homeId: string | null; live: LiveScore; winnerId: string | null }

const roundOf = (note: string): CfpRound | null =>
  /first round/i.test(note) ? 'fr' : /quarterfinal/i.test(note) ? 'qf' : /semifinal/i.test(note) ? 'sf' : /national championship/i.test(note) ? 'final' : null;

/** CFP games by round plus the 12 seeds (ESPN's committee rank on the playoff games). */
export async function fetchCfp(season: number): Promise<{ seeds: SeedTeam[]; games: CfpGame[] }> {
  const d = await getJson(`${SITE}/college-football/scoreboard?seasontype=3&week=1&dates=${season}&groups=80&limit=400`);
  const seeds = new Map<string, SeedTeam>();
  const games: CfpGame[] = [];
  for (const e of d.events ?? []) {
    const c = e.competitions[0];
    const note = c.notes?.[0]?.headline ?? '';
    const round = roundOf(note);
    if (!/college football playoff/i.test(note) || !round) continue;
    const known = (t: any) => (t?.team?.id && !String(t.team.id).startsWith('-') && !/TBD/i.test(t.team.abbreviation ?? '') ? t : null);
    const away = known(c.competitors.find((x: any) => x.homeAway === 'away'));
    const home = known(c.competitors.find((x: any) => x.homeAway === 'home'));
    for (const t of [away, home]) {
      const seed = t?.curatedRank?.current;
      if (t && seed >= 1 && seed <= 12 && (round === 'fr' || round === 'qf'))
        seeds.set(t.team.id, { id: t.team.id, abbr: t.team.abbreviation, name: t.team.shortDisplayName ?? t.team.displayName, logo: t.team.logo ?? null, seed });
    }
    const live = liveOf(e);
    const winner = live.state === 'post' ? c.competitors.find((x: any) => x.winner) : null;
    games.push({ id: e.id, round, bowl: note.replace(/^College Football Playoff /i, ''), kickoff: e.date, awayId: away?.team.id ?? null, homeId: home?.team.id ?? null, live, winnerId: winner?.team?.id ?? null });
  }
  return { seeds: [...seeds.values()].sort((a, b) => a.seed - b.seed), games: games.sort((a, b) => a.kickoff.localeCompare(b.kickoff)) };
}
