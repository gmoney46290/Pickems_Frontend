import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { Avatar } from '../components/Avatar';
import { useToast } from '../components/Toast';
import { fireDD, firePick } from '../components/fun';
import { teamRow } from '../lib/espn';
import { useLeague } from '../lib/league';
import { fetchBowls, type LiveScore } from '../lib/postseason';
import { fmtSpread } from '../lib/scoring';
import { supabase } from '../lib/supabase';

/** Bowl Mania: every remaining bowl + CFP game against the spread. Separate from the main standings. */

interface BowlGame {
  id: string; season: number; name: string; is_cfp: boolean; kickoff: string;
  away_team_id: string; home_team_id: string; neutral: boolean; home_spread: number; market_spread: number | null;
}
interface BowlPick { game_id: string; player_id: string; season: number; pick_team_id: string; is_lock: boolean }

// Bowl season runs Dec–Jan; it belongs to the season that started in the fall.
const SEASON = new Date().getMonth() < 6 ? new Date().getFullYear() - 1 : new Date().getFullYear();

/** 'win' | 'loss' | 'push' | null (not final / no pick) and points for a pick */
function grade(g: BowlGame, p: BowlPick | undefined, live?: LiveScore) {
  if (!p || !live || live.state === 'pre') return { outcome: null as null | 'win' | 'loss' | 'push', pts: 0, final: false };
  if (live.canceled) return { outcome: 'push' as const, pts: 0, final: true };
  const homeMargin = live.home - live.away + Number(g.home_spread);
  const side = homeMargin > 0 ? g.home_team_id : homeMargin < 0 ? g.away_team_id : null;
  const outcome = side == null ? 'push' : side === p.pick_team_id ? 'win' : 'loss';
  const pts = outcome === 'win' ? (p.is_lock ? 2 : 1) : outcome === 'loss' && p.is_lock ? -1 : 0;
  return { outcome, pts, final: live.state === 'post' } as const;
}

export function BowlManiaPage() {
  const { me, players, teams, reload } = useLeague();
  const toast = useToast();
  const [games, setGames] = useState<BowlGame[] | null>(null);
  const [picks, setPicks] = useState<BowlPick[]>([]);
  const [live, setLive] = useState<Map<string, LiveScore>>(new Map());
  const [err, setErr] = useState<string | null>(null);
  const [actingId, setActingId] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(Date.now());

  const actor = (me?.is_admin && actingId && players.find(p => p.id === actingId)) || me;

  const load = useCallback(async () => {
    const [g, p] = await Promise.all([
      supabase.from('bowl_games').select('*').eq('season', SEASON).order('kickoff'),
      supabase.from('bowl_picks').select('*').eq('season', SEASON),
    ]);
    if (g.error) return setErr(g.error.message);
    setGames(g.data as BowlGame[]);
    setPicks((p.data as BowlPick[]) ?? []);
  }, []);

  const refreshScores = useCallback(() => {
    fetchBowls(SEASON).then(r => setLive(r.live)).catch(() => {});
  }, []);

  useEffect(() => {
    load();
    refreshScores();
    const ch = supabase.channel('bowls').on('postgres_changes', { event: '*', schema: 'public', table: 'bowl_picks' }, () => load()).subscribe();
    const t = setInterval(() => { refreshScores(); setNow(Date.now()); }, 60_000);
    return () => { supabase.removeChannel(ch); clearInterval(t); };
  }, [load, refreshScores]);

  const pickOf = (gid: string, pid: string) => picks.find(p => p.game_id === gid && p.player_id === pid);
  const locked = (g: BowlGame) => Date.parse(g.kickoff) <= now || (live.get(g.id)?.state ?? 'pre') !== 'pre';

  const board = useMemo(() => {
    if (!games) return [];
    return players
      .map(pl => {
        let pts = 0, wins = 0, losses = 0, cfp = 0, made = 0;
        let lock: BowlPick | undefined;
        for (const g of games) {
          const p = pickOf(g.id, pl.id);
          if (!p) continue;
          made++;
          if (p.is_lock) lock = p;
          const r = grade(g, p, live.get(g.id));
          if (!r.final) continue;
          pts += r.pts;
          if (r.outcome === 'win') { wins++; if (g.is_cfp) cfp++; }
          if (r.outcome === 'loss') losses++;
        }
        return { pl, pts, wins, losses, cfp, made, lock };
      })
      .filter(r => r.made > 0)
      .sort((a, b) => b.pts - a.pts || b.cfp - a.cfp);
  }, [games, picks, live, players]); // eslint-disable-line

  const save = async (g: BowlGame, patch: Partial<BowlPick> | null, el?: HTMLElement) => {
    if (!actor) return toast('Log in to play 🥣', true);
    if (locked(g) && !me?.is_admin) return toast('Locked 🔒', true);
    const cur = pickOf(g.id, actor.id);
    const { error } = patch == null
      ? await supabase.from('bowl_picks').delete().match({ game_id: g.id, player_id: actor.id })
      : await supabase.from('bowl_picks').upsert({ game_id: g.id, player_id: actor.id, season: SEASON, pick_team_id: cur?.pick_team_id, is_lock: cur?.is_lock ?? false, ...patch, updated_at: new Date().toISOString() });
    if (error) return toast(error.message.includes('row-level') ? 'Too late, that one kicked off 🔒' : error.message, true);
    if (el) firePick(el);
    load();
  };

  const choose = (g: BowlGame, teamId: string, el: HTMLElement) => {
    const cur = actor && pickOf(g.id, actor.id);
    if (cur?.pick_team_id === teamId) return save(g, null); // tap again to clear
    save(g, { pick_team_id: teamId }, el);
  };

  const toggleLock = async (g: BowlGame, el: HTMLElement) => {
    if (!actor) return;
    const cur = pickOf(g.id, actor.id);
    if (!cur) return toast('Pick a side first, then lock it in', true);
    if (cur.is_lock) return save(g, { is_lock: false });
    const old = games?.find(x => pickOf(x.id, actor.id)?.is_lock);
    if (old) {
      if (locked(old) && !me?.is_admin) return toast('Your lock already kicked off. No take-backs 🔒', true);
      const { error } = await supabase.from('bowl_picks').update({ is_lock: false }).match({ game_id: old.id, player_id: actor.id });
      if (error) return toast(error.message, true);
    }
    await save(g, { is_lock: true });
    fireDD(el);
  };

  const addFromEspn = async () => {
    setBusy(true);
    try {
      const { games: slate } = await fetchBowls(SEASON);
      const have = new Set((games ?? []).map(g => g.id));
      const fresh = slate.filter(g => !have.has(g.eventId) && !g.tbd && Date.parse(g.kickoff) > Date.now());
      if (!fresh.length) return toast('No new matchups yet. Check back as CFP slots fill in.');
      // leave out legacy_code so existing teams keep their old sheet codes (upsert only sets sent columns)
      const teamRows = new Map(fresh.flatMap(g => [g.away, g.home]).map(t => { const { legacy_code, ...r } = teamRow(t, 'cfb'); void legacy_code; return [r.id, r]; }));
      let { error } = await supabase.from('teams').upsert([...teamRows.values()]);
      if (error) throw error;
      ({ error } = await supabase.from('bowl_games').insert(fresh.map(g => ({
        id: g.eventId, season: SEASON, name: g.bowl, is_cfp: g.isCfp, kickoff: g.kickoff,
        away_team_id: `cfb-${g.away.id}`, home_team_id: `cfb-${g.home.id}`, neutral: g.neutral,
        home_spread: g.homeSpread ?? 0, market_spread: g.homeSpread,
      }))));
      if (error) throw error;
      toast(`🥣 Added ${fresh.length} game${fresh.length === 1 ? '' : 's'}${fresh.some(g => g.homeSpread == null) ? ' (some have no line yet: PK until you edit)' : ''}`);
      await reload(); // pick up new teams
      await load();
    } catch (e: any) {
      toast(e.message ?? String(e), true);
    } finally {
      setBusy(false);
    }
  };

  const setLine = async (g: BowlGame, favHome: boolean, pts: number) => {
    const { error } = await supabase.from('bowl_games').update({ home_spread: favHome ? -Math.abs(pts) : Math.abs(pts) }).eq('id', g.id);
    if (error) return toast(error.message, true);
    setEditing(null);
    load();
  };

  if (err)
    return <div className="card panel" style={{ background: 'var(--loss-bg)' }}>💥 Bowl Mania isn't set up yet ({err}). The commish needs to run the setup SQL.</div>;
  if (!games) return <div className="empty" style={{ color: 'white' }}><div className="spinner">🥣</div></div>;

  const myPicks = actor ? games.filter(g => pickOf(g.id, actor.id)).length : 0;
  const myLock = actor ? games.find(g => pickOf(g.id, actor.id)?.is_lock) : undefined;
  const byDay = new Map<string, BowlGame[]>();
  for (const g of games) {
    const day = new Date(g.kickoff).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
    byDay.set(day, [...(byDay.get(day) ?? []), g]);
  }

  return (
    <div className="bowls">
      <div className="card panel side-hero">
        <div>
          <div className="sticker" style={{ background: 'var(--orange)', color: 'white', fontSize: 24 }}>🥣 Bowl Mania</div>
          <p style={{ margin: '10px 0 0', fontWeight: 500 }}>
            Every bowl and Playoff game against the spread. +1 for each cover. Pick one <b>🔒 Lock of the Bowl Season</b>: +2 if right, −1 if wrong.
            Ties go to whoever nailed more Playoff games. Totally separate from the main standings.
            {!me && <> <Link to="/login">Log in</Link> to play.</>}
          </p>
        </div>
        {me?.is_admin && (
          <button className="btn yellow" disabled={busy} onClick={addFromEspn} title="Adds every bowl/CFP game with both teams set that hasn't kicked off">
            📡 {busy ? 'Loading…' : 'Add bowls from ESPN'}
          </button>
        )}
      </div>

      {me?.is_admin && (
        <div className="card panel row wrap" style={{ padding: '10px 14px', background: actor?.id !== me.id ? 'var(--yellow)' : undefined }}>
          <b className="display" style={{ fontSize: 14 }}>✍️ Picking for:</b>
          {players.map(p => (
            <button key={p.id} className={`btn small ${actor?.id === p.id ? 'primary' : ''}`} onClick={() => setActingId(p.id === me.id ? null : p.id)}>
              <Avatar p={p} size="sm" /> {p.name} <span style={{ opacity: 0.7 }}>{games.filter(g => pickOf(g.id, p.id)).length}/{games.length}</span>
            </button>
          ))}
        </div>
      )}

      <div className="card panel">
        <div className="row wrap" style={{ marginBottom: 8 }}>
          <b className="display">🏆 Bowl Mania standings</b>
          {actor && (
            <span className="chip">
              {actor.id !== me?.id ? `${actor.name}: ` : ''}{myPicks}/{games.length} picked · {myLock ? `🔒 ${teams.get(pickOf(myLock.id, actor.id)!.pick_team_id)?.abbr}` : '🔒 no lock yet'}
            </span>
          )}
        </div>
        {board.length === 0 ? (
          <div className="muted">No picks yet{games.length ? '. Get in there.' : '. The commish needs to add the bowls.'}</div>
        ) : (
          <div className="row wrap" style={{ gap: 8 }}>
            {board.map((r, i) => (
              <span key={r.pl.id} className={`chip ${i === 0 && r.pts > 0 ? 'yellow' : ''}`} style={{ fontSize: 14, padding: '4px 10px' }}>
                <Avatar p={r.pl} size="sm" /> {r.pl.name} <b>{r.pts}</b>
                <span className="muted"> ({r.wins}-{r.losses}{r.cfp ? ` · ${r.cfp} CFP` : ''})</span>
              </span>
            ))}
          </div>
        )}
      </div>

      {games.length === 0 && (
        <div className="card empty"><div className="big">🥣</div><p>No bowls loaded yet{me?.is_admin ? '. Hit 📡 Add bowls from ESPN.' : '.'}</p></div>
      )}

      {[...byDay].map(([day, gs]) => (
        <section key={day}>
          <div className="section-title">📅 {day}</div>
          <div className="games">
            {gs.map(g => {
              const away = teams.get(g.away_team_id), home = teams.get(g.home_team_id);
              if (!away || !home) return null;
              const l = live.get(g.id);
              const isLocked = locked(g);
              const mine = actor ? pickOf(g.id, actor.id) : undefined;
              const r = grade(g, mine, l);
              const tweaked = g.market_spread != null && Number(g.market_spread) !== Number(g.home_spread);
              const side = (t: typeof away, isHome: boolean) => {
                const spread = isHome ? Number(g.home_spread) : -Number(g.home_spread);
                const picked = mine?.pick_team_id === t.id;
                const pickers = players.filter(p => pickOf(g.id, p.id)?.pick_team_id === t.id);
                return (
                  <button className={`team-btn ${picked ? 'picked' : ''} ${mine && !picked ? 'faded' : ''}`} disabled={!actor || (isLocked && !me?.is_admin)} onClick={e => choose(g, t.id, e.currentTarget)} style={picked ? ({ ['--team' as any]: t.color ?? undefined }) : undefined}>
                    <span className="team-logo-wrap">{t.logo ? <img className="team-logo" src={t.logo} alt="" loading="lazy" /> : <span className="team-logo" />}</span>
                    <span className="team-name">{t.short_name}</span>
                    {l && l.state !== 'pre' && <span className="team-score">{isHome ? l.home : l.away}</span>}
                    <span className="team-spread">{fmtSpread(spread)}</span>
                    {pickers.length > 0 && <span className="bowl-pickers">{pickers.map(p => <span key={p.id} title={p.name}>{p.emoji}{pickOf(g.id, p.id)?.is_lock ? '🔒' : ''}</span>)}</span>}
                  </button>
                );
              };
              return (
                <div key={g.id} className={`game ${mine?.is_lock ? 'dd lock' : ''}`}>
                  <div className="game-top">
                    <span className="row" style={{ gap: 6 }}>
                      {l?.state === 'in' ? <span style={{ color: 'var(--loss)' }}><span className="live-dot" />{l.detail}</span>
                        : l?.state === 'post' ? <span className="chip dark">{l.detail || 'Final'}</span>
                        : <span>{new Date(g.kickoff).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}{isLocked ? ' · 🔒' : ''}</span>}
                    </span>
                    {g.is_cfp && <span className="chip pink">🏆 CFP</span>}
                  </div>
                  <div className="bowl-name">{g.name.replace(/^College Football Playoff /i, 'CFP ')}</div>
                  <div className="matchup">
                    {side(away, false)}
                    <span className="at">{g.neutral ? 'vs' : '@'}</span>
                    {side(home, true)}
                  </div>
                  {r.final && r.outcome && (
                    <div className={`stamp ${r.outcome}`}>{r.outcome === 'win' ? 'CASH' : r.outcome === 'loss' ? 'BUST' : 'PUSH'} {r.pts > 0 ? `+${r.pts}` : r.pts < 0 ? r.pts : ''}</div>
                  )}
                  <div className="game-actions">
                    <button className={`btn small ${mine?.is_lock ? 'on' : ''}`} disabled={!actor || !mine || (isLocked && !me?.is_admin)} onClick={e => toggleLock(g, e.currentTarget)} title="+2 if right, −1 if wrong. One per bowl season.">
                      🔒 {mine?.is_lock ? 'My lock!' : 'Lock it'}
                    </button>
                    {tweaked && <span className="chip yellow">🌶️ Vegas {Number(g.market_spread) <= 0 ? home.abbr : away.abbr} {fmtSpread(-Math.abs(Number(g.market_spread)))}</span>}
                    {me?.is_admin && !isLocked && <button className="btn small" onClick={() => setEditing(editing === g.id ? null : g.id)}>✏️ Line</button>}
                  </div>
                  {editing === g.id && <LineEditor g={g} awayAbbr={away.abbr} homeAbbr={home.abbr} onSave={setLine} />}
                </div>
              );
            })}
          </div>
        </section>
      ))}
    </div>
  );
}

function LineEditor({ g, awayAbbr, homeAbbr, onSave }: { g: BowlGame; awayAbbr: string; homeAbbr: string; onSave: (g: BowlGame, favHome: boolean, pts: number) => void }) {
  const [favHome, setFavHome] = useState(Number(g.home_spread) <= 0);
  const [pts, setPts] = useState(String(Math.abs(Number(g.home_spread))));
  return (
    <div className="row wrap" style={{ gap: 6 }}>
      <select className="input" value={favHome ? 'home' : 'away'} onChange={e => setFavHome(e.target.value === 'home')}>
        <option value="away">{awayAbbr}</option>
        <option value="home">{homeAbbr}</option>
      </select>
      <span>−</span>
      <input className="input" style={{ width: 80 }} type="number" step="0.5" min="0" value={pts} onChange={e => setPts(e.target.value)} />
      <button className="btn small primary" onClick={() => onSave(g, favHome, Number(pts) || 0)}>Save</button>
    </div>
  );
}
