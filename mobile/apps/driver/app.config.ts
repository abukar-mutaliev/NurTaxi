/**
 * Конфигурация приложения водителя (M0.6, M0.10, M0.11).
 *
 * Отличия от клиента: фоновое отслеживание геопозиции для матчинга (`M8.2`), звук и
 * вибрация на входящие заказы (`M8.3`), отдельные bundle identifier и scheme.
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import type { ConfigContext, ExpoConfig } from 'expo/config';

/**
 * Цвета палитры «Слива и пудра» (packages/shared-core/shared/ui/theme/brand.ts). Конфиг Expo
 * не транспилирует импорты TS-модулей, поэтому значения повторены здесь.
 */
const brandPalette = {
  primary: '#6B3A5B',
  background: '#FBF6F4',
} as const;

type Environment = 'development' | 'staging' | 'production';

const environment = (process.env.EXPO_PUBLIC_ENV as Environment) ?? 'development';

const VARIANTS: Record<
  Environment,
  { name: string; identifier: string; scheme: string; defaultApiUrl: string }
> = {
  development: {
    name: 'Nur Taxi Водитель Dev',
    identifier: 'ru.nurtaxi.driver.dev',
    scheme: 'nurtaxi-driver-dev',
    // 10.0.2.2 — адрес хоста внутри эмулятора Android; для устройства укажите IP компьютера.
    defaultApiUrl: 'http://10.0.2.2:3000/api/v1',
  },
  staging: {
    name: 'Nur Taxi Водитель Staging',
    identifier: 'ru.nurtaxi.driver.staging',
    scheme: 'nurtaxi-driver-staging',
    defaultApiUrl: 'https://taxi.rulplus.ru/api/v1',
  },
  production: {
    name: 'Nur Taxi Водитель',
    identifier: 'ru.nurtaxi.driver',
    scheme: 'nurtaxi-driver',
    defaultApiUrl: 'https://taxi.rulplus.ru/api/v1',
  },
};

const variant = VARIANTS[environment];
const yandexMapKitApiKey = process.env.EXPO_PUBLIC_YANDEX_MAPKIT_API_KEY;

/** Копия mobilesdk_app_id на другой package name не регистрирует приложение в FCM. */
function warnIfFirebaseAppIdIsShared(googleServicesFile: string, packageName: string): void {
  const filePath = resolve(googleServicesFile);
  if (!existsSync(filePath)) {
    console.warn(`[push] Нет ${googleServicesFile} — FCM для ${packageName} не заработает`);
    return;
  }

  try {
    const json = JSON.parse(readFileSync(filePath, 'utf8')) as {
      client?: {
        client_info?: {
          mobilesdk_app_id?: string;
          android_client_info?: { package_name?: string };
        };
      }[];
    };
    const clients = json.client ?? [];
    const match = clients.find(
      (client) => client.client_info?.android_client_info?.package_name === packageName,
    );
    const appId = match?.client_info?.mobilesdk_app_id;
    if (!appId) {
      console.warn(
        `[push] В google-services.json нет приложения ${packageName}. Добавьте его в Firebase.`,
      );
      return;
    }
    const owners = clients
      .map((client) =>
        client.client_info?.mobilesdk_app_id === appId
          ? client.client_info.android_client_info?.package_name
          : undefined,
      )
      .filter((name): name is string => Boolean(name));
    if (owners.length > 1) {
      console.warn(
        `[push] Firebase app id пакета ${packageName} общий с ${owners.join(', ')}. Это не отдельное приложение, Android-токен на этой сборке не выдаётся. Добавьте ${packageName} в Firebase и скачайте google-services.json заново.`,
      );
    }
  } catch (error) {
    console.warn('[push] Не удалось прочитать google-services.json', error);
  }
}

export default ({ config }: ConfigContext): ExpoConfig => {
  warnIfFirebaseAppIdIsShared(
    process.env.GOOGLE_SERVICES_JSON ?? './google-services.json',
    variant.identifier,
  );

  return {
    ...config,
    name: variant.name,
    slug: 'nurtaxi-driver',
    version: '0.1.0',
    orientation: 'portrait',
    icon: './assets/images/icon.png',
    scheme: variant.scheme,
    userInterfaceStyle: 'automatic',
    ios: {
      bundleIdentifier: variant.identifier,
      supportsTablet: false,
      infoPlist: {
        // Dev API и MinIO по HTTP — разрешаем незащищённый трафик к локальной сети.
        ...(environment === 'development'
          ? { NSAppTransportSecurity: { NSAllowsArbitraryLoads: true } }
          : {}),
        NSLocationWhenInUseUsageDescription:
          'Nur Taxi показывает вашу позицию на карте и строит маршрут к клиенту.',
        NSLocationAlwaysAndWhenInUseUsageDescription:
          'Пока вы на линии, приложение передаёт позицию, чтобы вы получали заказы рядом с вами.',
        NSCameraUsageDescription: 'Нужна для съёмки документов и фото автомобиля.',
        NSPhotoLibraryUsageDescription: 'Нужна для загрузки документов из галереи.',
        UIBackgroundModes: ['location', 'fetch', 'remote-notification'],
        ITSAppUsesNonExemptEncryption: false,
        LSApplicationQueriesSchemes: ['yandexnavi', 'yandexmaps'],
      },
    },

    android: {
      package: variant.identifier,
      googleServicesFile: process.env.GOOGLE_SERVICES_JSON ?? './google-services.json',
      adaptiveIcon: {
        backgroundColor: brandPalette.primary,
        foregroundImage: './assets/images/android-icon-foreground.png',
        backgroundImage: './assets/images/android-icon-background.png',
        monochromeImage: './assets/images/android-icon-monochrome.png',
      },
      permissions: [
        'ACCESS_COARSE_LOCATION',
        'ACCESS_FINE_LOCATION',
        'ACCESS_BACKGROUND_LOCATION',
        'FOREGROUND_SERVICE',
        'FOREGROUND_SERVICE_LOCATION',
        'CAMERA',
        'POST_NOTIFICATIONS',
        'VIBRATE',
        'WAKE_LOCK',
      ],
    },

    web: {
      output: 'static',
      favicon: './assets/images/favicon.png',
    },

    plugins: [
      // Маршруты живут в `app/`, а `src/` целиком отдан слоям FSD.
      ['expo-router', { root: './app' }],
      [
        'expo-splash-screen',
        {
          // Знак молочным на сливе — водительское приложение отличается от клиентского с первого взгляда.
          backgroundColor: brandPalette.primary,
          image: './assets/images/splash-icon.png',
          imageWidth: 96,
        },
      ],
      'expo-secure-store',
      'expo-localization',
      'expo-font',
      'expo-status-bar',
      'expo-web-browser',
      [
        'expo-location',
        {
          locationWhenInUsePermission:
            'Nur Taxi показывает вашу позицию на карте и строит маршрут к клиенту.',
          locationAlwaysAndWhenInUsePermission:
            'Пока вы на линии, приложение передаёт позицию, чтобы вы получали заказы рядом с вами.',
          isAndroidBackgroundLocationEnabled: true,
          isAndroidForegroundServiceEnabled: true,
        },
      ],
      [
        'expo-image-picker',
        {
          photosPermission: 'Nur Taxi использует галерею для загрузки документов.',
          cameraPermission: 'Nur Taxi использует камеру для съёмки документов и автомобиля.',
        },
      ],
      'expo-image',
      [
        'expo-notifications',
        {
          color: brandPalette.primary,
          defaultChannel: 'orders',
        },
      ],
      [
        'expo-build-properties',
        {
          android: {
            compileSdkVersion: 37,
            targetSdkVersion: 36,
            minSdkVersion: 26,
            // Dev API / MinIO на http://192.168.x.x — без этого Android (EAS build)
            // блокирует PUT файла: «CLEARTEXT communication not permitted».
            usesCleartextTraffic: environment === 'development',
            manifestQueries: {
              package: ['ru.yandex.yandexnavi', 'ru.yandex.yandexmaps'],
              intent: [
                {
                  action: 'android.intent.action.VIEW',
                  data: { scheme: 'yandexnavi' },
                },
                {
                  action: 'android.intent.action.VIEW',
                  data: { scheme: 'yandexmaps' },
                },
              ],
            },
          },
          ios: { deploymentTarget: '16.4' },
        },
      ],
      [
        'expo-yandex-mapkit',
        {
          apiKey: yandexMapKitApiKey,
          locale: 'ru_RU',
          // `full` вместо `lite`: подсказки адресов, геокодинг и построение маршрута
          // живут только в полной сборке MapKit. На `lite` нативные модули есть, но
          // их методы отклоняются с «requires the full flavor».
          flavor: 'full',
        },
      ],
    ],

    experiments: {
      typedRoutes: true,
      reactCompiler: true,
    },

    extra: {
      environment,
      apiUrl: process.env.EXPO_PUBLIC_API_URL ?? variant.defaultApiUrl,
      wsUrl: process.env.EXPO_PUBLIC_WS_URL,
      requestTimeoutMs: Number(process.env.EXPO_PUBLIC_REQUEST_TIMEOUT_MS ?? 15000),
      debugNetwork: process.env.EXPO_PUBLIC_DEBUG_NETWORK === 'true',
      yandexMapKitApiKeyConfigured: Boolean(yandexMapKitApiKey),
      accountRole: 'driver',
      eas: {
        projectId: process.env.EAS_PROJECT_ID ?? 'cec4ade8-f19d-4bf6-ac74-611942753ffd',
      },
    },

    owner: process.env.EAS_OWNER ?? 'abuingush',
    updates: {
      url: process.env.EAS_UPDATE_URL ?? 'https://u.expo.dev/cec4ade8-f19d-4bf6-ac74-611942753ffd',
    },
    runtimeVersion: { policy: 'appVersion' },
  };
};
