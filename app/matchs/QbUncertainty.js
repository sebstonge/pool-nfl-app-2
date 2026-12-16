import { useEffect, useState } from 'react';

const empty = Object.freeze({});

// Refresh the small read model even after submission, when the catalogue
// subscription has stopped. No provider request or menu write is involved.
export function useQbUncertainty(client, userId, week, menuOpen) {
  const [result, setResult] = useState(null);
  useEffect(() => {
    if (!userId || !week) return;
    let cancelled = false;
    let version = 0;
    async function refresh() {
      if (document.hidden) return;
      const request = ++version;
      try {
        const { data, error } = await client.rpc('read_regular_qb_uncertainty', {
          p_season: await client.regularSeason(), p_week: week,
        });
        if (!cancelled && request === version && !error && data) {
          setResult({ userId, week, data });
        }
      } catch {
        // An unavailable badge must not block a selection or imply a resolution.
      }
    }
    refresh();
    const timer = window.setInterval(refresh, 60_000);
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [client, userId, week, menuOpen]);
  return result && result.userId === userId && result.week === week ? result.data : empty;
}

// The slot UUID survives a replacement. Its athlete ID must match too.
export function isUncertain(qb, uncertainty = empty, selected = qb) {
  const athlete = uncertainty[selected?.id];
  return Boolean(athlete && athlete === String(selected?.espn_athlete_id) &&
    athlete === String(qb?.espn_athlete_id));
}

export function QbName({ qb, uncertainty, selected = qb }) {
  if (!isUncertain(qb, uncertainty, selected)) return qb?.name ?? null;

  return (
    <span style={{ whiteSpace: 'normal', overflowWrap: 'anywhere' }}>
      {qb.name}{'\u00a0'}
      <span role="img" aria-label="Titularisation incertaine" title="Titularisation incertaine"
        style={{ color: '#fb923c', fontWeight: 900, whiteSpace: 'nowrap', fontSize: 'clamp(13px, 0.94em, 16px)' }}>
        (Q)
      </span>
    </span>
  );
}

// The live/official passer can replace the selected name on both pages.
// Keep the warning on the selection, never on the passer who replaced it.
export function SubmittedQbName({ qb, selected, uncertainty }) {
  if (!selected || !isUncertain(selected, uncertainty)) return qb?.name || 'QB';
  if (isUncertain(qb, uncertainty, selected)) {
    return <QbName qb={qb} selected={selected} uncertainty={uncertainty} />;
  }
  return (
    <>
      {qb?.name || 'QB'}
      <span style={{ display: 'block', color: '#94a3b8', fontSize: 'clamp(11px, 0.8em, 14px)', marginTop: 4 }}>
        Choix · <QbName qb={selected} uncertainty={uncertainty} />
      </span>
    </>
  );
}
