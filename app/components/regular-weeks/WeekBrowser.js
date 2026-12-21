"use client";

import { useEffect, useState } from "react";
import { loadFutureSchedule, loadWeekIndex } from "../../../lib/seasons/regularSchedule.mjs";
import styles from "./WeekBrowser.module.css";

export function WeekNavigator({ client, currentWeek, viewedWeek, onChange, history = false }) {
  const [weeks, setWeeks] = useState([]);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!currentWeek) return;
    let cancelled = false;
    setFailed(false);
    loadWeekIndex(client, currentWeek, history).then(
      rows => { if (!cancelled) setWeeks(rows); },
      () => { if (!cancelled) setFailed(true); }
    );
    return () => { cancelled = true; };
  }, [client, currentWeek, history, attempt]);

  if (!currentWeek) return null;
  const index = weeks.indexOf(viewedWeek);
  const previous = index > 0 ? weeks[index - 1] : null;
  const next = index >= 0 ? weeks[index + 1] : null;
  return (
    <nav className={`card ${styles.navigator}`} aria-label="Semaines du pool">
      <div className={styles.controls}>
        <button type="button" aria-label="Semaine précédente" disabled={!previous}
          onClick={() => onChange(previous)}>‹</button>
        <div aria-live="polite" aria-atomic="true">
          <strong>Semaine {viewedWeek}</strong>
          <span>{viewedWeek === currentWeek ? "Semaine active" :
            viewedWeek > currentWeek ? "À venir · Lecture seule" : "Historique"}</span>
        </div>
        <button type="button" aria-label="Semaine suivante" disabled={!next}
          onClick={() => onChange(next)}>›</button>
      </div>
      {viewedWeek !== currentWeek && (
        <button className={styles.link} type="button" onClick={() => onChange(currentWeek)}>
          Retour à la semaine active ({currentWeek})
        </button>
      )}
      {failed && <button className={styles.link} type="button" onClick={() => setAttempt(n => n + 1)}>
        Semaines indisponibles · Réessayer
      </button>}
    </nav>
  );
}

function Team({ name, getTeamLogo, home }) {
  const logo = getTeamLogo(name);
  return (
    <div className={styles.team}>
      {home && <strong>{name}</strong>}
      {logo && <img alt="" src={logo} width="32" height="32" onError={e => { e.currentTarget.hidden = true; }} />}
      {!home && <strong>{name}</strong>}
    </div>
  );
}

// Mounted with the week as its key. No pick, QB or participant data enters this view.
export function FutureSchedule({ client, currentWeek, week, getTeamLogo }) {
  const [schedule, setSchedule] = useState(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let cancelled = false;
    setSchedule(null);
    loadFutureSchedule(client, currentWeek, week).then(
      result => { if (!cancelled) setSchedule(result); },
      () => { if (!cancelled) setSchedule({ failed: true }); }
    );
    return () => { cancelled = true; };
  }, [client, currentWeek, week, attempt]);

  if (!schedule) return <p role="status">Chargement du calendrier…</p>;
  if (schedule.failed) return <section className="card" role="alert">
    Calendrier indisponible.
    <button type="button" className={styles.link} onClick={() => setAttempt(n => n + 1)}>Réessayer</button>
  </section>;

  const { games, provisional } = schedule;
  const count = games.length;
  return (
    <section className={`card ${styles.schedule}`} aria-label="Calendrier de la semaine">
      <h2>{count ? `${count} match${count > 1 ? "s admissibles" : " admissible"}` :
        provisional ? "Horaire à confirmer" : "Aucun match admissible pour le moment"}</h2>
      <p>Les choix ouvriront quand la semaine {week} sera active.</p>
      {count > 0 && <p>Heure de Toronto{provisional && " · D’autres matchs pourraient s’ajouter."}</p>}
      {games.map((game, i) => (
        <div key={game.id}>
          {(i === 0 || game.slot?.day !== games[i - 1].slot?.day) &&
            <h3>{game.slot?.day || "Horaire à confirmer"}</h3>}
          <div className={styles.game}>
            {game.slot && <time dateTime={game.game_date}>{game.slot.time}</time>}
            <div className={styles.teams}>
              <Team name={game.away_team} getTeamLogo={getTeamLogo} />
              <span>@</span>
              <Team name={game.home_team} home getTeamLogo={getTeamLogo} />
            </div>
          </div>
        </div>
      ))}
    </section>
  );
}
