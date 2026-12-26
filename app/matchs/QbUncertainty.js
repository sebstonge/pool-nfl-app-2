import { useEffect, useState } from 'react';

const empty = Object.freeze({});

// Refresh the small read model even after submission, when the catalogue
// subscription has stopped. No provider request or menu write is involved.
export function useQbUncertainty(client, userId, week, menuOpen, playoffs = false) {
  const [result, setResult] = useState(null);
  useEffect(() => {
    if (!userId || !week) return;
    let cancelled = false;
    let version = 0;
    // Expire each warning locally at that game's kickoff, including offline.
    // This timer never requests data or changes a saved selection.
    let expiry;
    function showUpcoming(data) {
      window.clearTimeout(expiry);
      const now = Date.now();
      const upcoming = {};
      let next = Infinity;
      for (const [slot, { athlete, kickoff }] of Object.entries(data)) {
        if (kickoff > now) {
          upcoming[slot] = athlete;
          next = Math.min(next, kickoff);
        }
      }
      setResult({ userId, week, playoffs, data: upcoming });
      if (Number.isFinite(next)) {
        expiry = window.setTimeout(() => showUpcoming(data), next - now);
      }
    }
    async function refresh() {
      if (document.hidden) return;
      const request = ++version;
      try {
        const { data, error } = playoffs
          ? await client.rpc('read_playoff_qb_uncertainty', { p_round_id: week })
          : await client.rpc('read_regular_qb_uncertainty', {
            p_season: await client.regularSeason(), p_week: week,
          });
        if (!cancelled && request === version && !error && data) {
          showUpcoming(data);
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
      window.clearTimeout(expiry);
      window.clearInterval(timer);
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [client, userId, week, menuOpen, playoffs]);
  return result && result.userId === userId && result.playoffs === playoffs && result.week === week ? result.data : empty;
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
