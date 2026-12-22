"use client";

import { useEffect, useState } from "react";
import { supabase } from "../../../lib/supabase";
import { loadLifecycle } from "../../../lib/lifecycle/context.mjs";
import { regularClient } from "../../../lib/seasons/regularClient.mjs";
import BottomNav from "../BottomNav";

// Settings and games require a session on this origin, including Vercel previews.
// Never substitute week 1 while the session or the active week is unavailable.
export default function RegularWeekAccess({ title, screen: Screen }) {
  const [userId, setUserId] = useState(undefined);
  const [access, setAccess] = useState(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const { data: { subscription } } = supabase.auth.onAuthStateChange((_, session) => {
      setUserId(session?.user?.id ?? null);
    });
    return () => subscription.unsubscribe();
  }, []);

  useEffect(() => {
    let cancelled = false;
    setAccess(null);
    if (!userId) return;
    loadLifecycle(supabase).then(settings => {
      if (cancelled) return;
      if (settings.phase !== "regular" || settings.current_week > 18) {
        setAccess({ userId, failed: true });
        return;
      }
      const client = regularClient(supabase, { season: settings.current_season });
      setAccess({ userId, settings, client });
    }, () => {
      if (!cancelled) setAccess({ userId, failed: true });
    });
    return () => { cancelled = true; };
  }, [userId, attempt]);

  if (userId && access?.userId === userId && access.client) {
    return <Screen key={userId} user={{ id: userId }} settings={access.settings} supabase={access.client} />;
  }

  return (
    <main className="page" style={{ paddingTop: 112 }}>
      <section className="header-card"><h1>{title}</h1></section>
      <section className="card" role="status">
        {userId === null ? (
          <>
            <p>Connecte-toi au pool pour consulter les semaines et les choix.</p>
            <a className="button" style={{ display: "inline-block" }} href="/">Se connecter</a>
          </>
        ) : access?.failed ? (
          <>
            <p>Impossible de charger la semaine active.</p>
            <button type="button" className="button-secondary" onClick={() => setAttempt(n => n + 1)}>Réessayer</button>
          </>
        ) : "Chargement de la semaine active…"}
      </section>
      <BottomNav />
    </main>
  );
}
