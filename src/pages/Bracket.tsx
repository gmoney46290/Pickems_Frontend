import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { Avatar } from '../components/Avatar';
import { useToast } from '../components/Toast';
import { fireParty, firePick } from '../components/fun';
import { bySeed, clean, complete, emptyPicks, normPicks, pickedCount, POINTS, QUADS, qfTeams, results, scoreEntry, UPSET_BONUS, type Entry, type Picks } from '../lib/bracket';
import { useLeague } from '../lib/league';
import { fetchCfp, type CfpGame, type CfpRound, type SeedTeam } from '../lib/postseason';
import { supabase } from '../lib/supabase';

/** College Football Playoff bracket (separate side game). */

const SEASON = new Date().getMonth() < 6 ? new Date().getFullYear() - 1 : new Date().getFullYear();
const when = (iso: string) => new Date(iso).toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

export function BracketPage() {
  const { me, players } = useLeague();
  const toast = useToast();
  const [season, setSeason] = useState<{ seeds: SeedTeam[]; locks_at: string } | null | undefined>(undefined);
  const [espn, setEspn] = useState<{ seeds: SeedTeam[]; games: CfpGame[] } | null>(null);
  const [entries, setEntries] = useState<Entry[]>([]);
  const [draft, setDraft] = useState<Picks>(emptyPicks());
  const [total, setTotal] = useState('');
  const [viewing, setViewing] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const s = await supabase.from('bracket_seasons').select('*').eq('season', SEASON).maybeSingle();
    if (s.error) return setErr(s.error.message);
    setSeason(s.data && Array.isArray(s.data.seeds) ? { seeds: s.data.seeds, locks_at: s.data.locks_at } : null);
    const e = await supabase.from('bracket_entries').select('*').eq('season', SEASON);
    setEntries(((e.data as Entry[]) ?? []).map(x => ({ ...x, picks: normPicks(x.picks) })));
  }, []);

  useEffect(() => {
    load();
    const refresh = () => fetchCfp(SEASON).then(setEspn).catch(() => {});
    refresh();
    const ch = supabase.channel('bracket').on('postgres_changes', { event: '*', schema: 'public', table: 'bracket_entries' }, () => load()).subscribe();
    const t = setInterval(refresh, 120_000);
    return () => { supabase.removeChannel(ch); clearInterval(t); };
  }, [load]);

  const mine = entries.find(e => e.player_id === me?.id);
  useEffect(() => {
    if (mine) {
      setDraft(mine.picks);
      setTotal(mine.sb_total?.toString() ?? '');
    }
  }, [mine?.player_id, season?.locks_at]); // eslint-disable-line

  const seeds = season?.seeds ?? (espn && espn.seeds.length === 12 ? espn.seeds : null);
  const games = espn?.games ?? [];
  const practice = season === null;
  const locked = !!season && Date.parse(season.locks_at) <= Date.now();
  const teamById = useMemo(() => new Map((seeds ?? []).map(t => [t.id, t])), [seeds]);
  const seedOf = (id: string) => teamById.get(id)?.seed ?? 99;
  const res = useMemo(() => results(games, seedOf), [games, teamById]); // eslint-disable-line

  const shown = viewing ? entries.find(e => e.player_id === viewing)?.picks ?? emptyPicks() : draft;
  const editable = !viewing && !locked && !!seeds;

  const pick = (mutate: (p: Picks) => void, el?: HTMLElement) => {
    if (!editable || !seeds) return;
    const next = normPicks(JSON.parse(JSON.stringify(draft)));
    mutate(next);
    setDraft(clean(seeds, next));
    if (el) firePick(el);
  };

  const save = async () => {
    if (!me) return toast('Log in first', true);
    if (practice) return toast('Brackets open once the commish locks in the seeds', true);
    const { error } = await supabase.from('bracket_entries').upsert({ season: SEASON, player_id: me.id, picks: draft, sb_total: total === '' ? null : Number(total), updated_at: new Date().toISOString() });
    if (error) return toast(error.message.includes('row-level') ? 'Brackets are locked 🔒' : error.message, true);
    toast(complete(draft) ? '🏆 Bracket saved!' : `Saved (${pickedCount(draft)}/11 picked)`);
    if (complete(draft)) fireParty();
    load();
  };

  const openBrackets = async () => {
    setBusy(true);
    try {
      const r = await fetchCfp(SEASON);
      if (r.seeds.length !== 12) return toast(`ESPN only shows ${r.seeds.length} seeded teams so far`, true);
      const first = r.games.filter(g => g.round === 'fr').map(g => g.kickoff).sort()[0];
      if (!first) return toast("Couldn't find the first-round schedule", true);
      const { error } = await supabase.from('bracket_seasons').upsert({ season: SEASON, seeds: r.seeds, locks_at: first });
      if (error) throw error;
      toast(`🏈 Brackets open until ${when(first)}`);
      load();
    } catch (e: any) {
      toast(e.message ?? String(e), true);
    } finally {
      setBusy(false);
    }
  };

  const board = useMemo(
    () =>
      entries
        .map(e => {
          const pl = players.find(p => p.id === e.player_id);
          const title = games.find(g => g.round === 'final' && g.live.state === 'post');
          const tiebreak = title && e.sb_total != null ? Math.abs(e.sb_total - (title.live.away + title.live.home)) : null;
          return pl ? { pl, e, ...scoreEntry(e.picks, res), tiebreak, done: complete(e.picks) } : null;
        })
        .filter((x): x is NonNullable<typeof x> => !!x)
        .sort((a, b) => b.pts - a.pts || (a.tiebreak ?? 999) - (b.tiebreak ?? 999) || b.max - a.max),
    [entries, players, res, games],
  );

  if (err) return <div className="card panel" style={{ background: 'var(--loss-bg)' }}>💥 The bracket isn't set up yet ({err}).</div>;
  if (season === undefined) return <div className="empty" style={{ color: 'white' }}><div className="spinner">🏆</div></div>;
  if (!seeds) return <div className="card empty"><div className="big">🏆</div><p>Waiting on ESPN for the 12-team field…</p></div>;

  const TeamBtn = ({ id, round, onPick }: { id: string | null; round: CfpRound | null; onPick?: (el: HTMLElement) => void }) => {
    const t = id ? teamById.get(id) : null;
    if (!t) return <div className="br-team empty">TBD</div>;
    const st = round ? res.status(round, id) : 'pending';
    return (
      <button className={`br-team ${st}`} disabled={!onPick} onClick={e => onPick?.(e.currentTarget)} title={t.name}>
        <span className="br-seed">{t.seed}</span>
        {t.logo && <img src={t.logo} alt="" />}
        <span className="br-abbr">{t.name}</span>
      </button>
    );
  };

  const Matchup = ({ a, b, winner, round, onPick, label }: { a: string | null; b: string | null; winner: string | null; round: CfpRound; onPick: (id: string, el: HTMLElement) => void; label?: string }) => (
    <div className="bk-m">
      {label && <div className="br-label">{label}</div>}
      {[a, b].map((id, i) => (
        <div key={i} className={`br-slot ${winner && id === winner ? 'picked' : ''} ${winner && id && id !== winner ? 'faded' : ''}`}>
          <TeamBtn id={id} round={winner === id ? round : null} onPick={id && editable ? el => onPick(id, el) : undefined} />
          {winner && id === winner && (
            <span className={`br-mark ${res.status(round, id)}`}>{res.status(round, id) === 'win' ? `+${res.pointsFor(round, id)}` : res.status(round, id) === 'loss' ? '✗' : '→'}</span>
          )}
        </div>
      ))}
    </div>
  );

  // Quarterfinal bowl names: the QF game whose known team is that quarter's bye seed.
  const qfBowl = (i: number) => games.find(g => g.round === 'qf' && [g.homeId, g.awayId].includes(bySeed(seeds, QUADS[i][0])))?.bowl.replace(/^Quarterfinal at the /i, '').replace(/ Presented by.*$/i, '');

  const shortBowl = (name?: string) => name?.replace(/^(Chick-fil-A|Vrbo|Goodyear|Capital One|Allstate) /, '').replace(/ Classic$/, '');
  const frMatch = (i: number) => (
    <Matchup key={`fr${i}`} label={`#${QUADS[i][1]} vs #${QUADS[i][2]}`} a={bySeed(seeds, QUADS[i][1])} b={bySeed(seeds, QUADS[i][2])} winner={shown.fr[i]} round="fr" onPick={(id, el) => pick(n => { n.fr[i] = n.fr[i] === id ? null : id; }, el)} />
  );
  const qfMatch = (i: number) => {
    const [qa, qb] = qfTeams(seeds, shown, i);
    return <Matchup key={`qf${i}`} label={shortBowl(qfBowl(i)) ?? 'Quarterfinal'} a={qa} b={qb} winner={shown.qf[i]} round="qf" onPick={(id, el) => pick(n => { n.qf[i] = n.qf[i] === id ? null : id; }, el)} />;
  };
  const sfMatch = (h: 0 | 1) => (
    <Matchup key={`sf${h}`} label="Semifinal" a={shown.qf[2 * h]} b={shown.qf[2 * h + 1]} winner={shown.sf[h]} round="sf" onPick={(id, el) => pick(n => { n.sf[h] = n.sf[h] === id ? null : id; }, el)} />
  );
  const champ = shown.champ ? teamById.get(shown.champ) : null;

  const viewingEntry = viewing ? entries.find(e => e.player_id === viewing) : null;

  return (
    <div className="bracket">
      <div className="card panel side-hero">
        <div>
          <div className="sticker" style={{ background: 'var(--ink)', color: 'var(--yellow)', fontSize: 24 }}>🏆 CFP Bracket</div>
          <p style={{ margin: '10px 0 0', fontWeight: 500 }}>
            Pick the whole 12-team College Football Playoff. Points double each round: First Round {POINTS.fr}, Quarterfinal {POINTS.qf}, Semifinal {POINTS.sf}, Champion {POINTS.final}.
            A pick scores when your team wins that round. 🐶 <b>+{UPSET_BONUS} upset bonus</b> every time you call a lower seed winning. Tiebreaker: total points in the title game.
          </p>
          <p style={{ margin: '6px 0 0', fontSize: 13 }} className="muted">
            {practice ? '🧪 Practice mode until the commish opens brackets.' : locked ? '🔒 Brackets are locked. Scores update live.' : `⏰ Brackets lock ${when(season!.locks_at)} (first kickoff).`}
            {!me && <> <Link to="/login">Log in</Link> to make yours.</>}
          </p>
        </div>
        {me?.is_admin && practice && (
          <button className="btn yellow" disabled={busy} onClick={openBrackets} title="Save the 12 seeds and lock brackets at the first kickoff">
            🔒 {busy ? 'Opening…' : 'Open brackets'}
          </button>
        )}
      </div>

      {(entries.length > 0 || locked) && (
        <div className="card panel">
          <div className="row wrap" style={{ marginBottom: 8 }}>
            <b className="display">📊 Bracket standings</b>
            {!locked && <span className="muted" style={{ fontSize: 13, fontWeight: 700 }}>Brackets stay hidden until lock. Here's who's in:</span>}
          </div>
          <div className="row wrap" style={{ gap: 8 }}>
            {board.map((r, i) => {
              const champ = r.e.picks.champ ? teamById.get(r.e.picks.champ) : null;
              return (
                <button key={r.pl.id} className={`chip ${viewing === r.pl.id ? 'pink' : i === 0 && r.pts > 0 ? 'yellow' : ''}`} style={{ fontSize: 14, padding: '4px 10px', cursor: locked ? 'pointer' : 'default' }} onClick={() => locked && setViewing(viewing === r.pl.id ? null : r.pl.id)}>
                  <Avatar p={r.pl} size="sm" /> {r.pl.name}
                  {locked ? <> <b>{r.pts}</b><span className="muted"> (max {r.max})</span></> : r.done ? ' ✅' : ' ✏️'}
                  {locked && champ?.logo && <img src={champ.logo} alt="" style={{ width: 18, height: 18 }} title={`Champion: ${champ.name}`} />}
                </button>
              );
            })}
          </div>
          {viewingEntry && <div className="muted" style={{ marginTop: 6, fontSize: 13, fontWeight: 700 }}>Viewing {players.find(p => p.id === viewing)?.name}'s bracket · title-game total guess: {viewingEntry.sb_total ?? '—'} · <a href="#" onClick={e => { e.preventDefault(); setViewing(null); }}>back to mine</a></div>}
        </div>
      )}

      <div className="card panel bk-card">
        <div className="bk-scroll">
          <div className="bk">
            <div className="bk-head">First Round · {POINTS.fr}</div>
            <div className="bk-head">Quarterfinals · {POINTS.qf}</div>
            <div className="bk-head">Semifinals · {POINTS.sf}</div>
            <div className="bk-head">Championship · {POINTS.final}</div>
            <div className="bk-head">Semifinals · {POINTS.sf}</div>
            <div className="bk-head">Quarterfinals · {POINTS.qf}</div>
            <div className="bk-head">First Round · {POINTS.fr}</div>

            <div className="bk-col left fr">{frMatch(0)}{frMatch(1)}</div>
            <div className="bk-col left qf">{qfMatch(0)}{qfMatch(1)}</div>
            <div className="bk-col left sf">{sfMatch(0)}</div>
            <div className="bk-col final">
              <div className="bk-trophy">
                <span>🏆</span>
                {champ ? (
                  <span className="bk-champ">{champ.logo && <img src={champ.logo} alt="" />}{champ.name}</span>
                ) : (
                  <span className="muted" style={{ fontSize: 12, fontWeight: 700 }}>pick your champ</span>
                )}
              </div>
              <Matchup label="National Championship" a={shown.sf[0]} b={shown.sf[1]} winner={shown.champ} round="final" onPick={(id, el) => pick(n => { n.champ = n.champ === id ? null : id; }, el)} />
            </div>
            <div className="bk-col right sf">{sfMatch(1)}</div>
            <div className="bk-col right qf">{qfMatch(2)}{qfMatch(3)}</div>
            <div className="bk-col right fr">{frMatch(2)}{frMatch(3)}</div>
          </div>
        </div>
        <div className="bk-swipe muted">← swipe to see the whole bracket →</div>
      </div>

      <div className="card panel br-sb">
        {!viewing && (
          <div className="row wrap" style={{ justifyContent: 'center', gap: 10 }}>
            <label className="row" style={{ fontWeight: 700 }}>
              Tiebreaker: total points in the title game
              <input className="input" style={{ width: 80 }} inputMode="numeric" value={total} disabled={!editable} onChange={e => setTotal(e.target.value.replace(/\D/g, ''))} />
            </label>
            {editable && (
              <button className="btn primary" onClick={save} disabled={!me}>
                {practice ? '🧪 Practice (not saved)' : complete(draft) ? '💾 Save bracket' : `💾 Save (${pickedCount(draft)}/11 picked)`}
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
