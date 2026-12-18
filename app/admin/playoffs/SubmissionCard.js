import styles from './playoffs.module.css';

const toronto = new Intl.DateTimeFormat('fr-CA', {
  weekday: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'America/Toronto',
});

export default function SubmissionCard({summary, roundName}) {
  const {total, completed, onTime, percentage, pending, submitted, late, remaining} = summary;
  const closed = remaining === 0;
  return (
    <section className={`card ${styles.tracker}`} aria-labelledby="submission-title">
      <div className={styles.trackerHeader}>
        <div>
          <p className={styles.eyebrow}>{roundName}</p>
          <h2 id="submission-title">Suivi des choix</h2>
        </div>
        <strong className={styles.trackerScore}>
          {completed} / {total} <span>· {percentage} %</span>
        </strong>
      </div>
      <progress max={100} value={percentage} aria-label="Soumissions reçues" />
      <div className={styles.trackerMeta}>
        <span><strong>{onTime}</strong> à temps</span>
        <span><strong>{late}</strong> en retard</span>
        <span><strong>{pending.length}</strong> sans soumission</span>
        <span className={styles.availability}>
          {closed ? 'Soumissions fermées' : `${remaining} match${remaining > 1 ? 's' : ''} encore disponible${remaining > 1 ? 's' : ''}`}
        </span>
      </div>
      {pending.length > 0 && (
        <div className={styles.pendingPlayers}>
          <strong>{closed ? 'N’ont pas soumis' : 'Peuvent encore soumettre'}</strong>
          <ul>{pending.map((name, index) => <li key={index}>{name}</li>)}</ul>
        </div>
      )}
      {completed > 0 && (
        <details className={styles.trackerDetails}>
          <summary>Choix soumis ({completed}) · Heure de Toronto</summary>
          <ul>
            {submitted.map(({name, missed, submittedAt}, index) => (
              <li key={index}>
                <strong>{name}</strong>
                <time dateTime={submittedAt || undefined}>
                  {Number.isFinite(Date.parse(submittedAt)) ? toronto.format(new Date(submittedAt)) : '—'}
                </time>
                <span className={missed ? styles.late : styles.onTime}>
                  {missed ? `${missed} match${missed > 1 ? 's' : ''} manqué${missed > 1 ? 's' : ''}` : 'À temps'}
                </span>
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}
