import { observeDelivery } from './notifications/deliveryLog.mjs';
import { loadLifecycle, regularIsOpen } from './lifecycle/context.mjs';
import webpush from "web-push";
import { createClient } from "@supabase/supabase-js";

/*
 * =========================================================
 * VARIABLES D'ENVIRONNEMENT
 * =========================================================
 */

const supabaseUrl =
  process.env.NEXT_PUBLIC_SUPABASE_URL;

const serviceRoleKey =
  process.env.SUPABASE_SERVICE_ROLE_KEY;

const vapidPublicKey =
  process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY;

const vapidPrivateKey =
  process.env.VAPID_PRIVATE_KEY;

const vapidSubject =
  process.env.VAPID_SUBJECT;

/*
 * =========================================================
 * CLIENT SUPABASE ADMIN
 * =========================================================
 */

const supabaseAdmin =
  createClient(
    supabaseUrl,
    serviceRoleKey,
    {
      auth: {
        persistSession: false,
      },
    }
  );

/*
 * =========================================================
 * CONFIGURATION WEB PUSH
 * =========================================================
 */

webpush.setVapidDetails(
  vapidSubject,
  vapidPublicKey,
  vapidPrivateKey
);

/*
 * =========================================================
 * ENVOYER UNE NOTIFICATION À UN ABONNEMENT
 * =========================================================
 */

async function sendToSubscription(
  item,
  payload
) {
  try {
    await webpush.sendNotification(
      item.subscription,
      JSON.stringify(
        payload
      ),
      ...(payload.tag ? [{urgency:'high',TTL:43200}] : [])
    );

    return {
      id:
        item.id,

      success:
        true,
    };
  } catch (error) {
    console.error(
      "Erreur push :",
      error
    );

    /*
     * =========================================================
     * SUPPRIMER LES ABONNEMENTS EXPIRÉS
     * =========================================================
     */

    if (
      error?.statusCode ===
        404 ||
      error?.statusCode ===
        410
    ) {
      await supabaseAdmin
        .from(
          "push_subscriptions"
        )
        .delete()
        .eq(
          "id",
          item.id
        );
    }

    return {
      id:
        item.id,

      success:
        false,

      statusCode:
        error?.statusCode ||
        null,
    };
  }
}

/*
 * =========================================================
 * ENVOYER À UN UTILISATEUR
 * =========================================================
 */

async function deliverToUser({
  userId,
  title,
  body,
  url = "/",
  lifecycleScope = null,
  season = null,
  notificationLog,
  onAttempt = async () => {},
}) {
  const {
    data:
      subscriptions,
    error,
  } =
    await supabaseAdmin
      .from(
        "push_subscriptions"
      )
      .select(
        "id, subscription"
      )
      .eq(
        "user_id",
        userId
      );

  if (error) {
    throw error;
  }

  if (
    !subscriptions ||
    subscriptions.length ===
      0
  ) {
    return {
      success:
        true,

      sent:
        0,

      total:
        0,

      results:
        [],
    };
  }

  const resultNotice = ['qb_final','rankings_updated','playoff_qb_final','playoff_ranking'].includes(notificationLog?.type);
  const payload = {
    ...(resultNotice && notificationLog.eventKey ? {tag:notificationLog.eventKey.split('-user-')[0]} : {}),
    title:
      title ||
      "Pool NFL 🏈",

    body:
      body ||
      "Nouvelle notification",

    url,
  };

  const results = [];

  for (
    const item of
    subscriptions
  ) {
    if (lifecycleScope === 'playoffs') {
      const context=await loadLifecycle(supabaseAdmin);
      if(context.phase!=='playoffs'||context.regular_writes_paused||season!==context.current_season)break;
    }
    if (lifecycleScope === 'regular') {
      const context=await loadLifecycle(supabaseAdmin);
      if(!regularIsOpen(context)||season!==context.current_season)break;
      const {data:member,error:memberError}=await supabaseAdmin.from('season_participants').select('user_id').eq('season',season).eq('user_id',userId).eq('confirmed',true).maybeSingle();
      if(memberError||!member)break;
    }
    await onAttempt();
    const result =
      await sendToSubscription(
        item,
        payload
      );

    results.push(
      result
    );
  }

  return {
    success:
      true,

    sent:
      results.filter(
        (result) =>
          result.success
      ).length,

    total:
      results.length,

    results,
  };
}

/*
 * =========================================================
 * ENVOYER À TOUS LES UTILISATEURS ABONNÉS
 * =========================================================
 */

export async function sendPushToAll({
  title,
  body,
  url = "/",
}) {
  const {
    data:
      subscriptions,
    error,
  } =
    await supabaseAdmin
      .from(
        "push_subscriptions"
      )
      .select(
        "id, subscription"
      );

  if (error) {
    throw error;
  }

  if (
    !subscriptions ||
    subscriptions.length ===
      0
  ) {
    return {
      success:
        true,

      sent:
        0,

      total:
        0,

      results:
        [],
    };
  }

  const payload = {
    title:
      title ||
      "Pool NFL 🏈",

    body:
      body ||
      "Nouvelle notification",

    url,
  };

  const results = [];

  for (
    const item of
    subscriptions
  ) {
    const result =
      await sendToSubscription(
        item,
        payload
      );

    results.push(
      result
    );
  }

  return {
    success:
      true,

    sent:
      results.filter(
        (result) =>
          result.success
      ).length,

    total:
      results.length,

    results,
  };
}

// Recheck immediately before transport; account/security pushes remain separate.
export function sendRegularPushToUser(options) {
  return sendPushToUser({...options, lifecycleScope: 'regular'});
}

export function sendPushToUser(options) {
  return observeDelivery(supabaseAdmin, options, onAttempt => deliverToUser({...options, onAttempt}));
}
