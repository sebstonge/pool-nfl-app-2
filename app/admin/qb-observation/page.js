'use client';

import { useCallback, useEffect, useState } from 'react';
import { supabase } from '../../../lib/supabase';
import { torontoDate } from '../../../lib/notifications/adminLog.mjs';
import Recommendations from './Recommendations';
import styles from './journal.module.css';

const SIGNAL_LIMIT = 100;
const JOURNAL_LIMIT = 20;

const RUN_STATUS = {
  pending: 'En attente',
  completed: 'Terminée',
  skipped: 'Ignorée',
  failed: 'Échec de la collecte',
  dispatch_failed: 'Échec du lancement',
  response_failed: 'Réponse invalide ou indisponible',
};

const ENTRY_STATUS = {
  proposed: 'Annonce de titulaire confirmée',
  ambiguous: 'Annonce ambiguë',
  rejected: 'Annonce écartée',
};

const ENTRY_REASON = {
  calendar_unavailable: 'Calendrier indisponible',
  conflicting_announcements: 'Annonces contradictoires',
  contradictory_article: 'Article contradictoire',
  duplicate_evidence: 'Annonce déjà relevée',
  fixture_mismatch: 'Annonce concernant un autre match',
  fixture_unconfirmed: 'Match non confirmé',
  future_publication: 'Date de publication future',
  future_update: 'Date de mise à jour future',
  invalid_run_window: 'Fenêtre d’observation invalide',
  invalid_update: 'Date de mise à jour invalide',
  late_publication: 'Article publié après le gel',
  late_update: 'Article mis à jour après le gel',
  missing_publication: 'Date de publication absente',
  multiple_candidates: 'Plusieurs QB possibles',
  no_starter_announcement: 'Aucune annonce de titulaire',
  older_than_previous: 'Annonce antérieure à la référence',
  previous_unknown: 'QB précédent inconnu',
  nflverse_projection: 'Titulaire indiqué par nflverse',
  sleeper_unavailable: 'Indisponibilité signalée par Sleeper · aucun remplaçant confirmé',
  sleeper_return_review: 'Retour ou disponibilité à confirmer après une absence',
  source_conflict: 'Sources contradictoires · validation nécessaire',
  source_missing: 'Identité ou données récentes insuffisantes',
  qb_ineligible: 'QB non admissible selon ESPN',
  qualified_announcement: 'Annonce conditionnelle',
  same_qb: 'QB inchangé',
  stale_article: 'Article trop ancien',
  starter_confirmed: 'Titulaire confirmé par la source',
  starter_denied: 'Source indiquant que le QB ne jouera pas',
  superseded: 'Annonce remplacée par une plus récente',
  unattributed_report: 'Annonce sans attribution confirmée',
  untrusted_source: 'Source hors du périmètre de collecte',
};

function sourceHref(value) {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password) return url.href;
  } catch {
    // Journal entries can have a missing or rejected source.
  }
  return null;
}

function Run({ run }) {
  const date = run.observedAt ?? run.dispatchedAt ?? run.openedAt;
  return (
    <details className={styles.row}>
      <summary>
        <strong>Saison {run.season} · {run.roundName ?? `Semaine ${run.week}`}</strong>
        <span className={styles.note}>{RUN_STATUS[run.status] ?? run.status} · {torontoDate(date)}</span>
      </summary>
      <dl className={styles.fields}>
        <dt>Ouverture</dt><dd>{torontoDate(run.openedAt)}</dd>
        <dt>Premier coup d’envoi</dt><dd>{torontoDate(run.firstKickoffAt)}</dd>
        <dt>Lancement</dt><dd>{torontoDate(run.dispatchedAt)}</dd>
        <dt>Observation</dt><dd>{torontoDate(run.observedAt)}</dd>
        <dt>Réception</dt><dd>{torontoDate(run.harvestedAt)}</dd>
        {run.reason && <><dt>Motif</dt><dd>{run.reason}</dd></>}
        {run.httpStatus != null && <><dt>Statut HTTP</dt><dd>{run.httpStatus}</dd></>}
        {run.counts && <>
          <dt>Éléments analysés</dt><dd>{run.counts.analyzed ?? '—'}</dd>
          <dt>Erreurs de collecte</dt><dd>{run.counts.sourceErrors ?? '—'}</dd>
        </>}
      </dl>
      {run.errors?.length > 0 && <ul className={styles.errors} aria-label="Erreurs de collecte">
        {run.errors.map((error, index) => (
          <li key={index}>
            {error.team ?? error.url ?? 'Collecte'} · {error.message ?? 'Erreur sans détail'}
            {error.status != null && ` (HTTP ${error.status})`}
          </li>
        ))}
      </ul>}
    </details>
  );
}

function Entry({ entry, receipt }) {
  const source = sourceHref(entry.url);
  let status = ENTRY_STATUS[entry.status] ?? entry.status;
  if (receipt?.outcome === 'maintained') status = 'Titulaire maintenu par l’Admin';
  else if (receipt?.outcome === 'confirmed' || entry.reviewOutcome === 'confirmed') status = 'Titulaire confirmé par l’Admin';
  else if (entry.reviewOutcome === 'excluded') status = 'Offre retirée par l’Admin';
  else if (entry.reviewOutcome === 'restored') status = 'Titulaire réintégré par l’Admin';
  else if (entry.dismissedAt) status = 'Signal écarté';
  else if (entry.reason === 'nflverse_projection') status = 'Titulaire indiqué · à confirmer';
  else if (['sleeper_unavailable', 'sleeper_return_review', 'source_conflict', 'source_missing'].includes(entry.reason)) {
    status = 'Disponibilité à vérifier';
  }
  return (
    <details className={styles.row}>
      <summary>
        <strong>
          {entry.team ?? 'Équipe inconnue'}
          {entry.match?.opponent && ` c. ${entry.match.opponent}`}
          {entry.newQB?.name && ` · ${entry.newQB.name}`}
        </strong>
        <span className={styles.note}>
          Saison {entry.season} · {entry.roundName ?? `Semaine ${entry.week}`} · {status}
        </span>
      </summary>
      <dl className={styles.fields}>
        <dt>Match ESPN</dt><dd>{entry.match?.id ?? '—'}</dd>
        <dt>Coup d’envoi</dt><dd>{torontoDate(entry.match?.kickoffAt)}</dd>
        <dt>QB précédent</dt><dd>{entry.previousQB?.name ?? '—'}</dd>
        <dt>Nouveau QB détecté</dt><dd>{entry.newQB?.name ?? '—'}</dd>
        <dt>Identifiant ESPN</dt><dd>{entry.espnAthleteId ?? '—'}</dd>
        <dt>Motif</dt><dd>{ENTRY_REASON[entry.reason] ?? entry.reason ?? '—'}</dd>
        {entry.status === 'proposed' && <>
          <dt>Admissible comme proposition</dt><dd>{entry.proposalEligible ? 'Oui' : 'Non'}</dd>
        </>}
        <dt>Publication</dt><dd>{torontoDate(entry.publishedAt)}</dd>
        <dt>Première détection</dt><dd>{torontoDate(entry.firstDetectedAt)}</dd>
        <dt>Dernière détection</dt><dd>{torontoDate(entry.lastDetectedAt)}</dd>
        <dt>Source</dt><dd>{source ? (
          <a className={styles.source} href={source} target="_blank" rel="noreferrer">
            {new URL(source).hostname}{entry.title && ` · ${entry.title}`}
          </a>
        ) : entry.title || '—'}</dd>
      </dl>
      {entry.evidence && <p className={styles.evidence}>{entry.evidence}</p>}
    </details>
  );
}

export default function QbObservationPage() {
  const [result, setResult] = useState(null);
  const [refresh, setRefresh] = useState(0);
  const [notice, setNotice] = useState(null);

  useEffect(() => {
    const controller = new AbortController();

    async function load() {
      try {
        const { data: { session }, error: sessionError } = await supabase.auth.getSession();
        if (controller.signal.aborted) return;
        if (sessionError) throw sessionError;
        if (!session) {
          setResult({ error: 'Connecte-toi pour consulter le journal.' });
          return;
        }

        const [{ data, error }, menuResult] = await Promise.all([
          supabase.rpc('read_qb_observation_log', { p_limit: SIGNAL_LIMIT }, { get: true })
            .abortSignal(controller.signal),
          supabase.rpc('read_regular_qb_menu_admin', {}, { get: true })
            .abortSignal(controller.signal),
        ]);
        if (controller.signal.aborted) return;
        if (error?.code === '42501') {
          setResult({ error: 'Ce journal est réservé aux administrateurs.' });
          return;
        }
        if (error || !Array.isArray(data?.runs) || !Array.isArray(data?.entries)) {
          throw new Error('Journal indisponible');
        }
        const menu = !menuResult.error && Array.isArray(menuResult.data?.teams) ? menuResult.data : null;
        setResult({ data, menu });
      } catch {
        if (!controller.signal.aborted) {
          setResult({ error: 'Le journal d’observation est indisponible.' });
        }
      }
    }

    load();
    return () => controller.abort();
  }, [refresh]);

  function reload(message = null) {
    setNotice(message);
    setResult(null);
    setRefresh(value => value + 1);
  }

  const requestStarter = useCallback(async (params, signal) => {
    const { data } = await supabase.auth.getSession();
    signal?.throwIfAborted();
    const token = data?.session?.access_token;
    if (!token) return { ok: false, error: 'Reconnecte-toi pour confirmer.' };
    const response = await fetch('/api/admin/qb-starter', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
      signal,
    });
    const result = await response.json();
    return { ok: response.ok, status: response.status, code: result.code, error: result.error, data: result };
  }, []);

  const journal = result?.data;
  return (
    <main className={`page ${styles.page}`}>
      <header className="header-card">
        <h1>Observatoire des QB</h1>
        <p>Aide à la décision pour les titulaires et leur disponibilité. Heures de Toronto.</p>
        <div className={styles.actions}>
          <a href="/admin" className="button-secondary">← Admin</a>
          <button type="button" className="button-secondary" disabled={!result} onClick={() => reload()}>Actualiser</button>
        </div>
      </header>
      {!result && <p role="status">Chargement du journal…</p>}
      {notice && <p role="status">{notice}</p>}
      {result?.error && <p role="alert">{result.error}</p>}
      {journal && <>
        <Recommendations journal={journal} menu={result.menu} limited={journal.entries.length >= SIGNAL_LIMIT}
          onRequest={requestStarter} onRefresh={reload} />
        <details className={`card ${styles.technical}`}>
          <summary>Journal technique</summary>
          <h3>Signaux de titulaires</h3>
          {journal.entries.length === 0 && <p>Aucun signal enregistré.</p>}
          {journal.entries.slice(0, JOURNAL_LIMIT).map(entry => (
            <Entry key={entry.entryId ?? `${entry.season}:${entry.week}:${entry.url}`} entry={entry}
              receipt={result.menu?.reviewed?.find(item => item.entryId === entry.entryId && item.runId === entry.runId)} />
          ))}
          <h3>Collectes récentes</h3>
          {journal.runs.length === 0 && <p>Aucune collecte enregistrée.</p>}
          {journal.runs.slice(0, JOURNAL_LIMIT).map(run => <Run key={run.runId} run={run} />)}
        </details>
        <p className={styles.note}>
          Sources : <a href="https://github.com/nflverse#licensing">nflverse</a> (calendrier de{' '}
          <a href="https://github.com/nflverse/nfldata">Lee Sharpe</a>, CC BY 4.0) et{' '}
          <a href="https://docs.sleeper.com/#players">Sleeper</a> (statuts des joueurs).
        </p>
      </>}
    </main>
  );
}
