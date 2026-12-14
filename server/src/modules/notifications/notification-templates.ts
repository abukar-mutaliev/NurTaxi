import type { NotificationSettings } from '../users/entities/user.entity';

export interface NotificationTemplate {
  type: string;
  title: string;
  body: string;
  /** Какие каналы разрешены шаблоном (фильтруются настройками пользователя). */
  channels: Array<'push' | 'sms' | 'in_app'>;
}

const templates: Record<string, NotificationTemplate> = {
  'order.driver_assigned': {
    type: 'order.driver_assigned',
    title: 'Водитель назначен',
    body: 'Водитель принял ваш заказ и едет к вам',
    channels: ['push', 'in_app'],
  },
  'order.status_changed': {
    type: 'order.status_changed',
    title: 'Статус поездки',
    body: 'Статус вашего заказа изменился',
    channels: ['push', 'in_app'],
  },
  'order.cancelled': {
    type: 'order.cancelled',
    title: 'Заказ отменён',
    body: 'Ваш заказ был отменён',
    channels: ['push', 'sms', 'in_app'],
  },
  'payment.completed': {
    type: 'payment.completed',
    title: 'Оплата прошла',
    body: 'Поездка оплачена, чек доступен в приложении',
    channels: ['push', 'in_app'],
  },
  'payment.failed': {
    type: 'payment.failed',
    title: 'Ошибка оплаты',
    body: 'Не удалось списать оплату, мы повторим попытку',
    channels: ['push', 'sms', 'in_app'],
  },
  'document.verified': {
    type: 'document.verified',
    title: 'Документы проверены',
    body: 'Статус верификации документов обновлён',
    channels: ['push', 'in_app'],
  },
  'order.offer': {
    type: 'order.offer',
    title: 'Новый заказ',
    body: 'Рядом с вами новый заказ. Откройте приложение, чтобы принять его',
    channels: ['push'],
  },
  'promo.redeemed': {
    type: 'promo.redeemed',
    title: 'Промокод применён',
    body: 'Бонусный баланс пополнен',
    channels: ['push', 'in_app'],
  },
};

const ORDER_STATUS_LABELS_RU: Record<string, string> = {
  created: 'Заказ создан',
  searching_driver: 'Ищем водителя',
  driver_assigned: 'Водитель назначен',
  driver_en_route: 'Водитель едет к вам',
  driver_arrived: 'Водитель на месте',
  in_progress: 'Вы в поездке',
  completed: 'Поездка завершена',
  closed: 'Поездка закрыта',
  cancelled_by_client: 'Вы отменили заказ',
  cancelled_by_driver: 'Водитель отменил заказ',
  cancelled_system: 'Заказ отменён',
  failed_payment: 'Ошибка оплаты',
};

export function getOrderStatusLabelRu(status: string): string {
  return ORDER_STATUS_LABELS_RU[status] ?? 'Статус поездки обновлён';
}

/**
 * Статусы, для которых уже есть отдельное событие и шаблон.
 * Иначе клиент получает два пуша на один переход.
 */
const STATUSES_WITH_DEDICATED_NOTIFICATION = new Set(['driver_assigned']);

export function shouldNotifyOrderStatusChange(toStatus: string): boolean {
  return !STATUSES_WITH_DEDICATED_NOTIFICATION.has(toStatus);
}

export function getNotificationTemplate(eventType: string): NotificationTemplate | null {
  return templates[eventType] ?? null;
}

/** Канал Android, в который приложение уже создало notification channel. */
export function pushChannelForEvent(eventType: string): 'orders' | 'promo' {
  return eventType.startsWith('promo.') ? 'promo' : 'orders';
}

export function isChannelEnabled(
  settings: NotificationSettings,
  channel: 'push' | 'sms' | 'in_app',
): boolean {
  if (channel === 'in_app') return true;
  if (channel === 'push') return settings.push !== false;
  if (channel === 'sms') return settings.sms !== false;
  return true;
}
