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

// Mounted with the week as its key. No pick, QB or participant data enters this view.
export function FutureSchedule({ client, currentWeek, week, children }) {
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
  if (!games.length) return (
    <section className="card" role="status">
      {provisional ? "Horaire à confirmer" : "Aucun match admissible pour le moment"}
    </section>
  );

  return (
    <>
      {children(games)}
      {provisional && <p>D’autres matchs pourraient s’ajouter.</p>}
    </>
  );
}
