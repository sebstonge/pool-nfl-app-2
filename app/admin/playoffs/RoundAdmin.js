'use client';

import SubmissionCard from './SubmissionCard';
import FullUpdateStatus from '../components/FullUpdateStatus';
import SeasonLifecycle from '../components/SeasonLifecycle';
import { useEffect, useRef, useState } from 'react';
import { supabase } from '../../../lib/supabase';
import {
  ROUNDS,
  roundSummary,
} from '../../../lib/playoffs/rounds.mjs';
import styles from './playoffs.module.css';

export async function requestRound(body) {
  const { data, error } =
    await supabase.auth.getSession();

  if (error || !data.session) {
    throw new Error(
      'Connecte-toi avec un compte administrateur.'
    );
  }

  const response = await fetch(
    '/api/admin/playoff-rounds',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization:
          `Bearer ${data.session.access_token}`,
      },
      body: JSON.stringify(body),
    }
  );

  const result = await response.json();

  if (!response.ok) {
    throw new Error(
      result.error ||
        'Opération refusée.'
    );
  }

  return result;
}

function RoundConfirmation({
  name,
  busy,
  onCancel,
  onConfirm,
}) {
  const dialog = useRef(null);

  useEffect(() => {
    const trigger =
      document.activeElement;

    dialog.current.showModal();

    return () => {
      if (trigger?.isConnected) {
        trigger.focus();
      }
    };
  }, []);

  return (
    <dialog
      ref={dialog}
      className={styles.dialog}
      aria-labelledby="round-confirm-title"
      onCancel={(e) => {
        e.preventDefault();

        if (!busy) {
          onCancel();
        }
      }}
    >
      <h2 id="round-confirm-title">
        Passer à la ronde suivante
      </h2>

      <p>
        {name} sera ouverte seulement si ses affrontements et horaires officiels ESPN sont disponibles.
        La ronde actuelle sera finalisée définitivement dans la même opération.
        Vérifie les dernières corrections ESPN avant de confirmer.
      </p>

      <div className={styles.actions}>
        <button
          className="button-secondary"
          disabled={busy}
          onClick={onCancel}
        >
          Annuler
        </button>

        <button
          className="button"
          disabled={busy}
          onClick={onConfirm}
        >
          {busy
            ? 'Vérification ESPN…'
            : 'Confirmer'}
        </button>
      </div>
    </dialog>
  );
}

export default function RoundAdmin({
  activeMode=false,
  season,
  request = requestRound,
}) {
  const [data, setData] =
    useState(null);

  const [error, setError] =
    useState('');

  const [message, setMessage] =
    useState('');

  const [busy, setBusy] =
    useState(false);

  const [pending, setPending] =
    useState(null);

  const [updateState, setUpdateState] = useState(null);
  const [stale, setStale] = useState(false);

  const inFlight = useRef(false);

  useEffect(() => {
    let active = true;

    request({
      action: 'read',
      season,
    })
      .then((result) => {
        if (active) {
          setData(result.data);
        }
      })
      .catch((e) => {
        if (active) {
          setError(e.message);
        }
      });

    return () => {
      active = false;
    };
  }, [request, season]);

  // Refresh only the existing Admin read. Never start an ESPN update from a timer.
  useEffect(() => {
    if (!activeMode || busy || pending || !(data?.submissions?.remaining || data?.submissionsUnavailable)) return;
    let cancelled = false, loading = false, timer;
    async function refresh() {
      if (cancelled || loading || inFlight.current || document.hidden) return;
      loading = true;
      clearTimeout(timer);
      try {
        const result = await request({action:'read', season});
        if (!cancelled && !inFlight.current) {
          if (roundSummary(result.data).current.id !== roundSummary(data).current.id) {
            setUpdateState(null);
            setMessage('');
          }
          setData(result.data);
          setStale(false);
        }
      } catch {
        if (!cancelled) {
          setStale(true);
          timer = setTimeout(refresh, 60000);
        }
      } finally { loading = false; }
    }
    const untilKickoff = data.submissions?.nextKickoffInMs;
    timer = setTimeout(refresh, untilKickoff == null ? 60000 : Math.min(60000, Math.max(1000, untilKickoff + 100)));
    document.addEventListener('visibilitychange', refresh);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [activeMode, busy, data, pending, request, season]);

  let view;
  let invalid = '';

  try {
    if (data) {
      view = roundSummary(data);
    }
  } catch (e) {
    invalid = e.message;
  }

  async function run(
    action,
    roundKey
  ) {
    if (!activeMode || inFlight.current) {
      return;
    }

    inFlight.current = true;

    setBusy(true);
    setError('');
    setMessage('');
    const roundName = view.definition.name;
    setUpdateState(action === 'update' ? {status:'running', roundName} : null);

    try {
      const result =
        await request({
          action,
          season,
          roundKey,
          confirmed: action === 'advance',
        });

      setData(result.data);
      setStale(false);
      if (action === 'update') {
        setUpdateState({
          status: result.warnings?.length ? 'partial' : 'success',
          roundName, completed: result.completed, warnings: result.warnings,
        });
      } else {
        setMessage(result.message || 'Ronde mise à jour.');
      }
    } catch (e) {
      if (action === 'update') {
        setUpdateState({status:'error', roundName, error:{message:e.message}});
      } else {
        setError(`${e.message} Les données affichées sont conservées. Recharge la page avant de réessayer.`);
      }
    } finally {
      inFlight.current = false;
      setBusy(false);
      setPending(null);
    }
  }

  const index = view
    ? ROUNDS.findIndex(
        (round) =>
          round.key ===
          view.current.round_key
      )
    : -1;

  const active =
    view &&
    ['open', 'locked', 'scored'].includes(
      view.current.status
    );

  return (
    <section
      className={styles.roundAdmin}
      aria-label="Gestion des rondes"
    >
      {error && (
        <p
          role="alert"
          className={styles.error}
        >
          {error}
        </p>
      )}

      {invalid && (
        <p
          role="alert"
          className={styles.error}
        >
          {invalid}
        </p>
      )}

      {message && (
        <p
          role="status"
          className={styles.success}
        >
          {message}
        </p>
      )}

      {updateState && <FullUpdateStatus state={updateState} />}

      {!data && !error && (
        <p>
          Chargement de la ronde…
        </p>
      )}

      {view && (
        <>
          <div
            className={
              active
                ? styles.operations
                : undefined
            }
          >
            {active && (
              <details open={view.current.status !== 'scored' || !!view.current.publication_pending} className={styles.operationCard}>
              <summary>Mise à jour des résultats</summary>
              <section
                className={`card ${styles.operationCard}`}
                aria-labelledby="round-update-title"
              >
                <h2 id="round-update-title">
                  🔄 Mise à jour complète
                </h2>

                <p>
                  Met à jour les résultats, QB Ratings et classements de la ronde.
                </p>

                <p
                  className={
                    styles.mutedText
                  }
                >
                  Scores ESPN · QB Ratings · Scoring · Classements. Vérifie les résultats avant de finaliser la ronde.
                </p>

                <div
                  className={
                    styles.operationAction
                  }
                >
                  <button
                    className={view.current.status === 'scored' ? 'button-secondary' : 'button'}
                    disabled={
                      !activeMode || busy ||
                      !view.canUpdate
                    }
                    onClick={() =>
                      run(
                        'update',
                        view.current
                          .round_key
                      )
                    }
                  >
                    {busy && !pending
                      ? 'En cours…'
                      : 'Mise à jour complète'}
                  </button>
                </div>
              </section>
              </details>
            )}

            <section
              className={`card ${styles.operationCard}`}
              aria-labelledby="round-title"
            >
              <div
                className={
                  styles.roundTitleRow
                }
              >
                <div>
                  <p
                    className={
                      styles.eyebrow
                    }
                  >
                    Ronde active
                  </p>

                  <h2 id="round-title">
                    🏆{' '}
                    {
                      view.definition
                        .name
                    }
                  </h2>
                </div>

                <span
                  className={`${styles.badge} ${styles.draft}`}
                >
                  {{draft:'Brouillon', open:'Ouverte', locked:'En cours', scored:'Calculée', finalized:'Finalisée'}[view.current.status]}
                </span>
              </div>

              <dl
                className={
                  styles.roundMeta
                }
              >
                <div>
                  <dt>
                    Matchs officiels
                  </dt>

                  <dd>
                    {
                      view.officialCount
                    }{' '}
                    /{' '}
                    {
                      view.definition
                        .count
                    }
                  </dd>
                </div>

                <div>
                  <dt>FINAL</dt>

                  <dd>
                    {view.finalCount} /{' '}
                    {
                      view.definition
                        .count
                    }
                  </dd>
                </div>

                <div>
                  <dt>Soumissions</dt>
                  <dd>{data.submissions ? `${data.submissions.completed} / ${data.submissions.total}` : '—'}</dd>
                </div>

                <div>
                  <dt>
                    Gel Admin QB
                  </dt>

                  <dd>
                    {view.firstKickoff
                      ? new Date(
                          view.firstKickoff
                        ).toLocaleString(
                          'fr-CA',
                          {
                            timeZone: 'America/Toronto',
                            dateStyle:
                              'medium',
                            timeStyle:
                              'short',
                          }
                        )
                      : 'À déterminer'}
                  </dd>
                </div>
              </dl>

              {view.current.publication_pending && (
                <p role="alert" className={styles.roundBlocked}>La dernière publication est conservée. Relance la mise à jour avant de finaliser.</p>
              )}
              {view.blocked && (
                <p
                  className={
                    styles.roundBlocked
                  }
                >
                  {view.blocked}
                </p>
              )}

              {!activeMode && <p className={styles.helperText}>Aperçu seulement — actions désactivées.</p>}
              {!activeMode && view.current.status === 'draft' && index === 0 && <button className="button" disabled>Ouvrir le Wild Card</button>}
              {!activeMode && index === 3 && ['scored','finalized'].includes(view.current.status) && <button className="button" disabled>METTRE FIN AUX SÉRIES</button>}

              {active &&
                index < 3 &&
                !view.canAdvance && !view.current.publication_pending && (
                  <p
                    className={
                      styles.helperText
                    }
                  >
                    La ronde doit être calculée avant de poursuivre.
                  </p>
                )}

              {view.current.status === 'scored' &&
                index < 3 && (
                  <div
                    className={
                      styles.operationAction
                    }
                  >
                    <button
                      className="button"
                      disabled={
                        !activeMode || busy ||
                        !view.canAdvance
                      }
                      onClick={() =>
                        setPending({
                          action:
                            'advance',
                          roundKey:
                            view.current
                              .round_key,
                          name:
                            ROUNDS[
                              index + 1
                            ].name,
                        })
                      }
                    >
                      Finaliser {view.definition.name} et ouvrir {ROUNDS[index + 1].name}
                    </button>
                  </div>
                )}

              {activeMode && !busy && !view.current.publication_pending && index === 3 && ['scored','finalized'].includes(view.current.status) && <SeasonLifecycle finish/>}

              {index === 3 && (
                <p>
                  Le Super Bowl est la
                  dernière ronde.
                </p>
              )}

              {view.current.status ===
                'draft' &&
                view.current.round_key !== 'wild_card' && (
                  <p>
                    Cette ronde doit être
                    ouverte par le passage
                    depuis la ronde
                    précédente. Aucune
                    initialisation séparée
                    n’est disponible.
                  </p>
                )}
            </section>
          </div>

          {activeMode && (stale || data.submissionsUnavailable) && (
            <p className={styles.error} role="alert">Suivi des choix indisponible. Nouvelle tentative automatique.</p>
          )}
          {activeMode && data.submissions && !stale && <SubmissionCard summary={data.submissions} roundName={view.definition.name}/>}

          {view.games.length > 0 && (
            <section
              className={`card ${styles.gamesCard}`}
            >
              <div
                className={
                  styles.gamesHeader
                }
              >
                <h3>
                  Matchs de la ronde
                </h3>

                <span>
                  {view.games.length}{' '}
                  match
                  {view.games.length >
                  1
                    ? 's'
                    : ''}
                </span>
              </div>

              <ul
                className={
                  styles.roundGames
                }
              >
                {view.games.map(
                  (game) => (
                    <li
                      key={game.id}
                    >
                      <span>
                        {
                          game.away_team
                        }{' '}
                        @{' '}
                        {
                          game.home_team
                        }
                      </span>

                      <strong>
                        {game.external_game_id?.startsWith(
                          'TEST-'
                        )
                          ? 'TEST'
                          : {
                              pre:
                                'À venir',
                              in:
                                'LIVE',
                              post:
                                'FINAL',
                            }[
                              game
                                .game_status
                            ] ||
                            'Non vérifié'}
                      </strong>

                      {game.game_status !==
                        'pre' &&
                        game.home_score !=
                          null &&
                        game.away_score !=
                          null && (
                          <span>
                            {
                              game.away_score
                            }{' '}
                            –{' '}
                            {
                              game.home_score
                            }
                          </span>
                        )}
                    </li>
                  )
                )}
              </ul>
            </section>
          )}
        </>
      )}

      {pending && (
        <RoundConfirmation
          {...pending}
          busy={busy}
          onCancel={() =>
            setPending(null)
          }
          onConfirm={() =>
            run(
              pending.action,
              pending.roundKey
            )
          }
        />
      )}
    </section>
  );
}
