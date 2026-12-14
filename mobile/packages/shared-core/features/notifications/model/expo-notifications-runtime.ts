/**
 * Безопасная загрузка `expo-notifications`.
 *
 * С SDK 53 Android Expo Go бросает при импорте пакета: remote push из Go убрали.
 * `Constants.appOwnership` в SDK 58 больше не равен `'expo'`, поэтому проверка
 * через него пропускала импорт. Пакет сразу тянет `expo-application`, и если
 * нативного `ExpoApplication` в сборке нет, Metro отдаёт пустой модуль:
 * `AndroidImportance` и методы слушателей оказываются `undefined`, а каждый
 * повторный вызов снова пишет ошибку в LogBox.
 */
import { isRunningInExpoGo } from 'expo';
import { requireOptionalNativeModule } from 'expo-modules-core';
import { Platform } from 'react-native';

export function isExpoGo(): boolean {
  return isRunningInExpoGo();
}

function hasNativeApplicationModule(): boolean {
  return requireOptionalNativeModule('ExpoApplication') != null;
}

export function canImportExpoNotifications(): boolean {
  if (Platform.OS === 'web') {
    return false;
  }
  if (Platform.OS === 'android' && isExpoGo()) {
    return false;
  }
  // В Jest нативного модуля нет, а `expo-notifications` подменён моком.
  if (process.env.NODE_ENV === 'test') {
    return true;
  }
  return hasNativeApplicationModule();
}

type ExpoNotifications = typeof import('expo-notifications');

function isUsableNotificationsModule(value: unknown): value is ExpoNotifications {
  if (value == null || typeof value !== 'object') {
    return false;
  }
  const mod = value as Partial<ExpoNotifications>;
  return typeof mod.setNotificationHandler === 'function' && mod.AndroidImportance != null;
}

let loadPromise: Promise<ExpoNotifications | null> | null = null;

export async function loadExpoNotifications(): Promise<ExpoNotifications | null> {
  if (!canImportExpoNotifications()) {
    return null;
  }

  loadPromise ??= (async () => {
    try {
      const mod = await import('expo-notifications');
      if (!isUsableNotificationsModule(mod)) {
        console.warn('[push] expo-notifications loaded without native ExpoApplication');
        return null;
      }
      return mod;
    } catch (error) {
      console.warn('[push] expo-notifications unavailable', error);
      return null;
    }
  })();

  return loadPromise;
}
