"use client";

import {useCallback, useEffect, useRef, useState} from "react";
import {readTurnQueue} from "../../../lib/seasons/selectionOrder.mjs";

const name = p => p.real_name || p.display_name || "Joueur";

export default function RegularTurnPass({client, settings}) {
  const {current_season: season, current_week: week} = settings;
  const [queue, setQueue] = useState(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const request = useRef(0);
  const saving = useRef(false);

  const refresh = useCallback(async () => {
    const id = ++request.current;
    try {
      const players = await readTurnQueue(client, week);
      if (request.current === id) setQueue(players);
    } catch {
      if (request.current === id) setQueue(null);
    }
  }, [client, week]);

  useEffect(() => {
    refresh();
    function visibleRefresh() {
      if (!document.hidden && !saving.current) refresh();
    }
    const timer = window.setInterval(visibleRefresh, 30000);
    window.addEventListener("focus", visibleRefresh);
    return () => {
      request.current++;
      window.clearInterval(timer);
      window.removeEventListener("focus", visibleRefresh);
    };
  }, [refresh]);

  const [current, next] = (queue || []).filter(p => !p.turnPassed);
  const passed = (queue || []).filter(p => p.turnPassed);
  async function passTurn() {
    if (saving.current || !current || !next || settings.regular_writes_paused) return;
    if (!window.confirm(`Passer le tour de ${name(current)} pour la semaine ${week} ?\n\n${name(next)} pourra choisir immédiatement. ${name(current)} pourra encore soumettre ses choix avec un QB libre.`)) return;
    saving.current = true;
    request.current++;
    setBusy(true);
    setMessage("");
    try {
      const {error} = await client.rpc("pass_regular_qb_turn", {
        p_season: season, p_week: week, p_user_id: current.id, p_next_user_id: next.id,
      });
      if (error) throw error;
      let notice = "";
      try {
        const {data} = await client.auth.getSession();
        const token = data?.session?.access_token;
        if (!token) throw new Error();
        const response = await fetch("/api/push/next-player", {
          method: "POST", headers: {Authorization: `Bearer ${token}`},
        });
        const result = await response.json();
        if (!response.ok || !result.success) throw new Error();
        if (result.sent === 0) notice = " Aucun appareil n’a reçu la notification.";
      } catch {
        notice = " Envoi de la notification non confirmé.";
      }
      setMessage(`Tour de ${name(current)} passé.${notice}`);
    } catch (error) {
      setMessage(error?.code === "P0001" ? error.message : "Action non confirmée. Vérifie l’ordre actualisé.");
    } finally {
      await refresh();
      setBusy(false);
      saving.current = false;
    }
  }

  return (
    <section className="card" style={{overflowWrap:"anywhere"}}>
      <h2 style={{marginTop:0}}>Ordre de sélection · Semaine {week}</h2>
      {queue === null ? (
        <button className="button-secondary" type="button" onClick={refresh}>Actualiser l’ordre</button>
      ) : current ? (
        <>
          <div style={{display:"flex",gap:16,alignItems:"center",justifyContent:"space-between",flexWrap:"wrap"}}>
            <div>
              <strong style={{color:"#86efac",fontSize:18}}>{name(current)}</strong>
              <div style={{marginTop:6,color:"#cbd5e1"}}>
                {next ? `Ensuite · ${name(next)}` : "Dernier tour de la file"}
              </div>
            </div>
            {next && <button className="button-secondary" type="button"
              style={{width:"auto",minHeight:44,opacity:busy ? 0.65 : 1}}
              disabled={busy || settings.regular_writes_paused} onClick={passTurn}>
              {busy ? "En cours…" : "Passer son tour"}
            </button>}
          </div>
          {next && <p style={{color:"#94a3b8",fontSize:14,lineHeight:1.45,marginBottom:0}}>
            Le joueur pourra toujours soumettre ses choix avec un QB disponible.
          </p>}
        </>
      ) : <p>{passed.length ? "Tous les tours prioritaires sont terminés." : "Tout le monde a choisi son QB."}</p>}
      {passed.length > 0 && <p style={{color:"#fcd34d",marginBottom:0}}>Tours passés en attente · {passed.map(name).join(", ")}</p>}
      <div role="status" style={{color:"#cbd5e1",marginTop:message ? 12 : 0}}>{message}</div>
    </section>
  );
}
