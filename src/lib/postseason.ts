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

// ---------------------------------------------------------------- NFL playoffs

export type Conf = 'AFC' | 'NFC';
export interface SeedTeam { id: string; abbr: string; name: string; logo: string | null; record: string; seed: number; conf: Conf; clinched: string | null }

/** Current playoff seeds 1–7 per conference (projected until the season ends). */
export async function fetchNflSeeds(season: number): Promise<Record<Conf, SeedTeam[]>> {
  const d = await getJson(`https://site.api.espn.com/apis/v2/sports/football/nfl/standings?season=${season}&seasontype=2`);
  const out = { AFC: [] as SeedTeam[], NFC: [] as SeedTeam[] };
  for (const conf of d.children ?? []) {
    const c = conf.abbreviation as Conf;
    if (c !== 'AFC' && c !== 'NFC') continue;
    for (const e of conf.standings?.entries ?? []) {
      const st = Object.fromEntries((e.stats ?? []).map((s: any) => [s.name, s.displayValue]));
      const seed = Number(st.playoffSeed);
      if (!seed || seed > 7) continue;
      out[c].push({ id: e.team.id, abbr: e.team.abbreviation, name: e.team.shortDisplayName ?? e.team.displayName, logo: e.team.logos?.[0]?.href ?? null, record: st.overall ?? '', seed, conf: c, clinched: st.clincher && st.clincher !== '-' ? st.clincher : null });
    }
    out[c].sort((a, b) => a.seed - b.seed);
  }
  return out;
}

export type Round = 'wc' | 'div' | 'conf' | 'sb';
export interface PlayoffGame { id: string; round: Round; kickoff: string; awayId: string | null; homeId: string | null; live: LiveScore; winnerId: string | null }

const ROUND_WEEKS: [Round, number][] = [['wc', 1], ['div', 2], ['conf', 3], ['sb', 5]];

/** Every NFL postseason game by round, with winners once final. */
export async function fetchNflPlayoffs(season: number): Promise<PlayoffGame[]> {
  const out: PlayoffGame[] = [];
  for (const [round, week] of ROUND_WEEKS) {
    const d = await getJson(`${SITE}/nfl/scoreboard?seasontype=3&week=${week}&dates=${season}`).catch(() => ({ events: [] }));
    for (const e of d.events ?? []) {
      const c = e.competitions[0];
      const side = (ha: string) => c.competitors.find((x: any) => x.homeAway === ha);
      const live = liveOf(e);
      const a = side('away'), h = side('home');
      const winner = live.state === 'post' ? (c.competitors.find((x: any) => x.winner) ?? null) : null;
      out.push({ id: e.id, round, kickoff: e.date, awayId: a?.team?.id && a.team.abbreviation !== 'TBD' ? a.team.id : null, homeId: h?.team?.id && h.team.abbreviation !== 'TBD' ? h.team.id : null, live, winnerId: winner?.team?.id ?? null });
    }
  }
  return out;
}
