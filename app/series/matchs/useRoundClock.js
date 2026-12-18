import { useEffect, useState } from 'react';
import { supabase } from '../../../lib/supabase';

// The database remains authoritative. A monotonic timer removes a game at
// kickoff between two reads, even if the device's wall clock is inaccurate.
export function useRoundClock(roundId, games, reload) {
  const [clock, setClock] = useState(null);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (!roundId) return;
    let stopped = false, version = 0, timeout;
    async function sync() {
      if (document.hidden) return;
      const request = ++version;
      try {
        const {data, error} = await supabase.rpc('playoff_round_clock', {p_round_id:roundId});
        if (stopped || request !== version) return;
        if (error || !Number.isFinite(data?.now_ms) || !Array.isArray(data.eligible_game_ids)) {
          throw Error('Horloge de ronde indisponible');
        }
        setClock({roundId, ...data, receivedAt:performance.now()});
      } catch {
        if (!stopped && request === version) setClock({roundId, unavailable:true});
      }
    }
    sync();
    timeout = window.setInterval(sync, 60_000);
    document.addEventListener('visibilitychange', sync);
    window.addEventListener('focus', sync);
    return () => {
      stopped = true;
      window.clearInterval(timeout);
      document.removeEventListener('visibilitychange', sync);
      window.removeEventListener('focus', sync);
    };
  }, [roundId, reload, retry]);

  useEffect(() => {
    if (!roundId || clock?.roundId !== roundId || clock.unavailable) return;
    const next = Math.min(...games.filter(g => clock.eligible_game_ids.includes(g.id))
      .map(g => Date.parse(g.game_date)).filter(ms => ms > clock.now_ms));
    if (!Number.isFinite(next)) return;
    const timer = window.setTimeout(() => {
      // Re-render using elapsed time immediately, then refresh the server view.
      setRetry(n => n + 1);
    }, Math.min(2_147_483_647, Math.max(1, next - estimatedServerTime(clock) + 1)));
    return () => window.clearTimeout(timer);
  }, [clock, games, roundId]);

  return {
    clock: roundId && roundId === clock?.roundId ? clock : null,
    refresh: () => setRetry(n => n + 1),
  };
}

export function estimatedServerTime(clock) {
  return clock.now_ms + Math.max(0, performance.now() - clock.receivedAt);
}
