import styles from './RoundStatus.module.css';

export default function RoundStatus({games, remaining, submission, clock, retry, emptyMenu, reuse, round}) {
  if (!round) return null;
  if (round.status === 'draft') return <p className="card">La ronde est en préparation.</p>;
  if (!submission && ['open','locked'].includes(round.status)) {
    if (!clock) return <p className="card" role="status">Vérification des matchs disponibles…</p>;
    if (clock.unavailable) return <div className="card" role="alert">
      <p>Impossible de vérifier les heures de début. Tes choix restent en mémoire.</p>
      <button type="button" className="button-secondary" onClick={retry}>Réessayer</button>
    </div>;
  }
  const count = remaining.length;
  const missed = games.filter(game => submission
    ? submission.missed_game_ids?.includes(game.id)
    : !remaining.includes(game));
  const title = submission ? 'Choix soumis' : count
    ? count + (count === 1 ? ' match disponible' : ' matchs disponibles') : 'Soumissions terminées';

  return <section className={styles.status} role="status" aria-live="polite">
    <strong className={styles.title}>{title}</strong>
    {submission ? <span>Tes choix sont définitifs.</span> : count > 0
      ? <span>{missed.length > 0 ? 'Tu peux encore participer. ' : ''}Chaque match et ses QB se verrouillent au coup d’envoi.</span>
      : <span>Le dernier match a commencé.</span>}
    {missed.length > 0 && <div className={styles.missed}>
      <strong>{missed.length} {missed.length === 1 ? 'match manqué' : 'matchs manqués'} · 0 point</strong>
      <div>{missed.map(game => game.away_team + ' @ ' + game.home_team).join(' · ')}</div>
    </div>}
    {emptyMenu && <p role="alert">Aucun QB disponible pour les matchs restants. Avise l’Admin avant le prochain coup d’envoi.</p>}
    {reuse && <p>Tous les QB encore admissibles ont déjà été utilisés. Tu peux exceptionnellement en choisir un de nouveau.</p>}
  </section>;
}
