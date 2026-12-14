/**
 * Android-каналы push-уведомлений (M10.1).
 * Канал `orders` совпадает с `defaultChannel` в app.config.ts.
 */
import { Platform } from 'react-native';

import { brandColors } from '@nurtaxi/shared-core/shared/ui';

import { loadExpoNotifications } from './expo-notifications-runtime';

export async function ensurePushChannels(): Promise<void> {
  if (Platform.OS !== 'android') {
    return;
  }

  const Notifications = await loadExpoNotifications();
  if (
    !Notifications?.AndroidImportance ||
    typeof Notifications.setNotificationChannelAsync !== 'function'
  ) {
    return;
  }

  // Уже созданный канал Android не повышает важность. Если `orders` когда-то
  // появился тихим, пуш с этим channelId система просто не показывает.
  // `??` здесь не спасает: чтение `.HIGH` у `undefined` бросает раньше.
  const minimumImportance = Notifications.AndroidImportance.HIGH;
  if (typeof Notifications.getNotificationChannelAsync === 'function') {
    const current = await Notifications.getNotificationChannelAsync('orders');
    if (
      current &&
      current.importance < minimumImportance &&
      typeof Notifications.deleteNotificationChannelAsync === 'function'
    ) {
      await Notifications.deleteNotificationChannelAsync('orders');
    }
  }

  await Notifications.setNotificationChannelAsync('orders', {
    name: 'Заказы',
    importance: Notifications.AndroidImportance.MAX,
    vibrationPattern: [0, 250, 250, 250],
    lightColor: brandColors.primary,
    sound: 'default',
    lockscreenVisibility: Notifications.AndroidNotificationVisibility.PUBLIC,
    enableVibrate: true,
  });

  await Notifications.setNotificationChannelAsync('promo', {
    name: 'Акции и бонусы',
    importance: Notifications.AndroidImportance.DEFAULT,
    lightColor: brandColors.primary,
  });
}
