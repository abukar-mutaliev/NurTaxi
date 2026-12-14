/**
 * Системное уведомление о новом заказе.
 *
 * Пуш с сервера водитель часто не видит: свёрнутое приложение на Android теряет сокет,
 * а FCM с коротким сроком жизни сообщение выбрасывает. Предложение при этом уже есть
 * у приложения — по сокету, по опросу или из фоновой геозадачи. Отсюда и показываем
 * «Новый заказ» сами, тем же текстом, что серверный шаблон, без адреса и телефона.
 */
import { AppState } from 'react-native';

import { driverApi } from '@nurtaxi/shared-core/entities/driver';
import { ensurePushChannels } from '@nurtaxi/shared-core/features/notifications/model/push-channels';
import { loadExpoNotifications } from '@nurtaxi/shared-core/features/notifications/model/expo-notifications-runtime';

import { store } from '@/app/store/store';

export const INCOMING_ORDER_NOTIFICATION_ID = 'order-offer';

const POLL_GAP_MS = 8_000;

let presentedKey: string | null = null;
let lastPollAt = 0;

function offerKey(orderId: string, expiresAt: string): string {
  return `${orderId}:${expiresAt}`;
}

export async function presentIncomingOrderNotification(
  orderId: string,
  expiresAt: string,
): Promise<void> {
  const key = offerKey(orderId, expiresAt);
  if (presentedKey === key) {
    return;
  }

  const Notifications = await loadExpoNotifications();
  if (!Notifications || typeof Notifications.scheduleNotificationAsync !== 'function') {
    return;
  }

  await ensurePushChannels();

  try {
    const presented = await Notifications.getPresentedNotificationsAsync();
    const alreadyVisible = presented.some((item) => isIncomingOrderNotification(item));
    if (alreadyVisible) {
      presentedKey = key;
      return;
    }
  } catch {
    // Список показанных недоступен — всё равно пробуем показать своё.
  }

  await Notifications.scheduleNotificationAsync({
    identifier: INCOMING_ORDER_NOTIFICATION_ID,
    content: {
      title: 'Новый заказ',
      body: 'Рядом с вами новый заказ. Откройте приложение, чтобы принять его',
      sound: 'default',
      data: { eventId: 'order.offer' },
      priority: Notifications.AndroidNotificationPriority.MAX,
    },
    trigger: { channelId: 'orders' },
  });
  presentedKey = key;
}

function isIncomingOrderNotification(item: {
  request: { identifier: string; content: { data?: unknown } };
}): boolean {
  if (item.request.identifier === INCOMING_ORDER_NOTIFICATION_ID) {
    return true;
  }
  const data = item.request.content.data;
  if (data == null || typeof data !== 'object' || !('eventId' in data)) {
    return false;
  }
  return data.eventId === 'order.offer';
}

export async function dismissIncomingOrderNotification(): Promise<void> {
  if (!presentedKey) {
    return;
  }
  presentedKey = null;

  const Notifications = await loadExpoNotifications();
  if (!Notifications) {
    return;
  }

  await Promise.all([
    Notifications.dismissNotificationAsync(INCOMING_ORDER_NOTIFICATION_ID).catch(() => undefined),
    Notifications.cancelScheduledNotificationAsync(INCOMING_ORDER_NOTIFICATION_ID).catch(
      () => undefined,
    ),
  ]);
}

/**
 * Пока приложение свёрнуто, React-опрос заказа стоит, а фоновая геозадача ещё жива.
 * Она и спрашивает сервер, есть ли предложение.
 */
export async function pollBackgroundOrderNotification(): Promise<void> {
  if (AppState.currentState === 'active') {
    return;
  }

  const now = Date.now();
  if (now - lastPollAt < POLL_GAP_MS) {
    return;
  }
  lastPollAt = now;

  try {
    const pending = await store
      .dispatch(
        driverApi.endpoints.getPendingOffer.initiate(undefined, {
          forceRefetch: true,
          subscribe: false,
        }),
      )
      .unwrap();

    if (pending?.orderId && pending.expiresAt) {
      await presentIncomingOrderNotification(pending.orderId, pending.expiresAt);
      return;
    }

    if (presentedKey) {
      await dismissIncomingOrderNotification();
    }
  } catch {
    // Связь в фоне рвётся регулярно. Следующая точка геолокации повторит запрос.
  }
}
