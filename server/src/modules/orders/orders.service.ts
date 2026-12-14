import {
  ConflictException,
  ForbiddenException,
  Injectable,
  Inject,
  Logger,
  NotFoundException,
  Optional,
  forwardRef,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import {
  ACTIVE_ORDER_STATUSES,
  DRIVER_ACTIVE_ORDER_STATUSES,
  OrderStatus,
} from '../../common/enums/order-status.enum';
import { Role } from '../../common/enums/role.enum';
import { EventBusService } from '../../messaging/event-bus.service';
import { DriversService } from '../drivers/drivers.service';
import { GeoService } from '../geo/geo.service';
import { isPlaceholderAddress } from '../geo/address/is-placeholder-address';
import { MAP_PROVIDER, type MapProvider } from '../geo/map/map-provider.interface';
import { RegionsService } from '../regions/regions.service';
import { TariffsService } from '../tariffs/tariffs.service';
import { PricingService } from '../tariffs/pricing.service';
import type { CancellationPolicy } from '../tariffs/entities/tariff.entity';
import { Order } from './entities/order.entity';
import { OrderRoute } from './entities/order-route.entity';
import { OrderStatusLog } from './entities/order-status-log.entity';
import { OrderTransitionService } from './order-transition.service';
import { appendOrderStatusLog } from './append-order-status-log';
import {
  MatchingService,
  type MatchOffer,
  type RankedCandidate,
} from './matching/matching.service';
import { RealtimeBroadcastService } from '../realtime/realtime-broadcast.service';
import { PaymentsService } from '../payments/payments.service';
import { FamilyService } from '../users/family.service';
import { ReviewsService } from '../reviews/reviews.service';
import { Receipt } from '../payments/entities/receipt.entity';
import { AssignmentSnapshotService } from '../carriers/assignment-snapshot.service';
import { OfferJournalService } from './offer-journal.service';
import { TripTrackService } from './trip-track.service';
import { moneyAmount, quoteWaiting } from './waiting';
import { OfferOutcome } from '../../common/enums/compliance.enum';
import { UsersService } from '../users/users.service';
import { NotificationsService } from '../notifications/notifications.service';
import type { CreateOrderDto, OrderEstimateDto } from './dto/orders.dto';
import type { OrderEstimateResponse } from './dto/orders.presenter';
import {
  RouteResponse,
  PriceBreakdownResponse,
  TariffSummaryResponse,
  OrderResponse,
} from './dto/orders.presenter';

const DEFAULT_PICKUP_ETA_S = 420;
/** Дольше обычных 5 минут: экран заказа не перезапрашивает фото, пока едет поездка. */
const DRIVER_PHOTO_TTL_SEC = 3 * 60 * 60;

const DRIVER_ACTION_TARGET: Record<'en_route' | 'arrived' | 'start' | 'complete', OrderStatus> = {
  en_route: OrderStatus.DriverEnRoute,
  arrived: OrderStatus.DriverArrived,
  start: OrderStatus.InProgress,
  complete: OrderStatus.Completed,
};

const DRIVER_ACTION_REQUIRED: Record<'en_route' | 'arrived' | 'start' | 'complete', OrderStatus> = {
  en_route: OrderStatus.DriverAssigned,
  arrived: OrderStatus.DriverEnRoute,
  start: OrderStatus.DriverArrived,
  complete: OrderStatus.InProgress,
};

/** Остановки заказа как промежуточные точки маршрута. */
function toWaypoints(stops: OrderEstimateDto['stops']): Array<{ lat: number; lng: number }> {
  return (stops ?? []).map((stop) => ({ lat: stop.lat, lng: stop.lng }));
}

@Injectable()
export class OrdersService {
  constructor(
    @InjectRepository(Order)
    private readonly orders: Repository<Order>,
    @InjectRepository(OrderRoute)
    private readonly routes: Repository<OrderRoute>,
    @InjectRepository(OrderStatusLog)
    private readonly logs: Repository<OrderStatusLog>,
    private readonly regionsService: RegionsService,
    private readonly tariffsService: TariffsService,
    private readonly pricingService: PricingService,
    @Inject(MAP_PROVIDER) private readonly mapProvider: MapProvider,
    private readonly geoService: GeoService,
    private readonly transitions: OrderTransitionService,
    private readonly matching: MatchingService,
    private readonly driversService: DriversService,
    private readonly eventBus: EventBusService,
    @Inject(forwardRef(() => PaymentsService))
    private readonly paymentsService: PaymentsService,
    private readonly familyService: FamilyService,
    private readonly reviewsService: ReviewsService,
    @InjectRepository(Receipt)
    private readonly receipts: Repository<Receipt>,
    @Optional() private readonly realtime?: RealtimeBroadcastService,
    @Optional() private readonly snapshots?: AssignmentSnapshotService,
    @Optional() private readonly offerJournal?: OfferJournalService,
    @Optional() private readonly usersService?: UsersService,
    @Optional() private readonly tripTrack?: TripTrackService,
    @Optional() private readonly notifications?: NotificationsService,
  ) {}

  private readonly logger = new Logger(OrdersService.name);
  private readonly orderMatchLocks = new Set<string>();
  private rematchRunning = false;
  private rematchQueued = false;
  /** Водители, которым после подбора нужно ещё раз отдать уже созданное предложение. */
  private readonly rematchNotifyDrivers = new Set<string>();
  private rematchWaiters: Array<() => void> = [];

  async recordTrackPoint(
    orderId: string,
    lat: number,
    lng: number,
    accuracyM?: number,
  ): Promise<void> {
    await this.tripTrack?.recordIfDue(orderId, lat, lng, accuracyM);
  }

  async estimate(dto: OrderEstimateDto): Promise<OrderEstimateResponse> {
    const region = await this.regionsService.getRegionOrThrow(dto.regionId);
    const tariff = await this.tariffsService.getEffectiveTariff(dto.regionId, dto.tariffId);

    const route = await this.mapProvider.route({
      origin: { lat: dto.pickup.lat, lng: dto.pickup.lng },
      destination: { lat: dto.dropoff.lat, lng: dto.dropoff.lng },
      waypoints: toWaypoints(dto.stops),
    });

    const price = this.pricingService.calculate(tariff, region, {
      distanceM: route.distanceM,
      durationS: route.durationS,
    });

    return {
      route: RouteResponse.from(route),
      price: PriceBreakdownResponse.from(price),
      tariff: TariffSummaryResponse.from(tariff),
      pickupEtaS: DEFAULT_PICKUP_ETA_S,
    };
  }

  /** Создание заказа (Req §8.10, §8.11). */
  async create(clientId: string, dto: CreateOrderDto): Promise<Order> {
    if (dto.familyMemberId) {
      await this.familyService.assertCanOrderForMember(clientId, dto.familyMemberId);
    } else {
      await this.assertClientHasNoActiveOrder(clientId);
    }

    const region = await this.regionsService.getRegionOrThrow(dto.regionId);
    const tariff = await this.tariffsService.getEffectiveTariff(dto.regionId, dto.tariffId);

    // Цена — за весь путь через остановки, как в `estimate`, иначе заказ вышел бы дешевле оценки.
    const mapRoute = await this.mapProvider.route({
      origin: { lat: dto.pickup.lat, lng: dto.pickup.lng },
      destination: { lat: dto.dropoff.lat, lng: dto.dropoff.lng },
      waypoints: toWaypoints(dto.stops),
    });

    const price = this.pricingService.calculate(tariff, region, {
      distanceM: mapRoute.distanceM,
      durationS: mapRoute.durationS,
    });

    const [{ next }] = (await this.orders.query(
      `SELECT nextval('order_public_number_seq') AS next`,
    )) as Array<{ next: string }>;

    const [pickupAddress, dropoffAddress, stops] = await Promise.all([
      this.geoService.resolveStoredAddress(dto.pickup),
      this.geoService.resolveStoredAddress(dto.dropoff),
      Promise.all(
        (dto.stops ?? []).map(async (stop) => ({
          lat: stop.lat,
          lng: stop.lng,
          address: await this.geoService.resolveStoredAddress(stop),
        })),
      ),
    ]);

    if (pickupAddress !== (dto.pickup.address ?? '').trim()) {
      this.logger.log(
        `Pickup address resolved: "${dto.pickup.address ?? ''}" -> "${pickupAddress}"`,
      );
    }

    const order = this.orders.create({
      clientId,
      regionId: dto.regionId,
      tariffId: tariff.id,
      pickupLat: dto.pickup.lat,
      pickupLng: dto.pickup.lng,
      pickupAddress,
      dropoffLat: dto.dropoff.lat,
      dropoffLng: dto.dropoff.lng,
      dropoffAddress,
      stops,
      status: OrderStatus.Created,
      priceEstimated: String(price.estimated),
      paymentMethod: dto.paymentMethod,
      comment: dto.comment?.trim() || null,
      childSeat: dto.childSeat ?? false,
      passengerName: dto.passengerName?.trim() || null,
      passengerPhone: dto.passengerPhone ?? null,
      familyMemberId: dto.familyMemberId ?? null,
      publicNumber: `NT-${String(next).padStart(8, '0')}`,
    });

    const saved = await this.orders.save(order);

    const route = this.routes.create({
      orderId: saved.id,
      polyline: mapRoute.polyline,
      distanceM: mapRoute.distanceM,
      durationS: mapRoute.durationS,
    });
    await this.routes.save(route);

    await appendOrderStatusLog(this.logs, {
      orderId: saved.id,
      fromStatus: null,
      toStatus: OrderStatus.Created,
      actorId: clientId,
    });

    this.eventBus.publish('order.created', { orderId: saved.id, clientId });

    await this.transitions.transition({
      orderId: saved.id,
      toStatus: OrderStatus.SearchingDriver,
      actorId: clientId,
    });

    await this.startMatching(saved.id);
    return this.loadFullOrder(saved.id);
  }

  /**
   * Повторный подбор по заказам в `searching_driver`.
   *
   * Первый проход в `create` видит только тех, кто уже на линии. Если в этот момент
   * никого нет, заказ раньше отменялся сразу — вышедший следом водитель его уже не
   * получал, и у клиента поиск висел. Теперь предложение уходит, как только рядом
   * появляется свободный водитель, либо заказ закрывается по таймауту поиска.
   *
   * `preferredDriverId` — водитель, который только что нажал «Выйти на линию».
   * Ему предложение доставляется ещё раз: событие `order.offer` могло уйти до того,
   * как приложение начало его слушать.
   */
  async rematchSearchingOrders(preferredDriverId?: string): Promise<void> {
    if (preferredDriverId) {
      this.rematchNotifyDrivers.add(preferredDriverId);
    }

    if (this.rematchRunning) {
      this.rematchQueued = true;
      // Выход на линию не должен отвечать, пока идущий подбор не дойдёт до этого водителя.
      return this.waitForRematch();
    }

    this.rematchRunning = true;
    try {
      for (;;) {
        this.rematchQueued = false;
        await this.runRematch();
        const notify = [...this.rematchNotifyDrivers];
        this.rematchNotifyDrivers.clear();
        for (const driverId of notify) {
          await this.deliverPendingOffer(driverId);
        }
        // Пока доставляли предложения, мог прийти новый выход на линию — без `rematchQueued`.
        if (!this.rematchQueued && this.rematchNotifyDrivers.size === 0) {
          break;
        }
      }
    } finally {
      this.rematchRunning = false;
      try {
        /**
         * Между последней проверкой очереди и сбросом флага кто-то мог поставить задачу и
         * начать ждать. Раньше мы будили ожидающих сразу, а их водитель так и оставался в
         * `rematchNotifyDrivers` — предложение не уходило, пока не сработает следующий тик.
         */
        if (this.rematchQueued || this.rematchNotifyDrivers.size > 0) {
          await this.rematchSearchingOrders();
        }
      } finally {
        // Ждущих будим даже если повторный проход упал — иначе «Выйти на линию» зависнет.
        this.resolveRematchWaiters();
      }
    }
  }

  private waitForRematch(): Promise<void> {
    return new Promise((resolve) => {
      this.rematchWaiters.push(resolve);
    });
  }

  private resolveRematchWaiters(): void {
    const waiters = this.rematchWaiters.splice(0);
    for (const resolve of waiters) {
      resolve();
    }
  }

  private async runRematch(): Promise<void> {
    const waiting = await this.orders.find({
      where: { status: OrderStatus.SearchingDriver },
      order: { createdAt: 'ASC' },
      take: 50,
    });

    for (const order of waiting) {
      try {
        await this.matchSearchingOrder(order);
      } catch (error) {
        this.logger.warn(
          `Не удалось продолжить поиск водителя для заказа ${order.id}: ` +
            `${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  private async startMatching(orderId: string): Promise<void> {
    const order = await this.getOrderOrThrow(orderId);
    await this.matchSearchingOrder(order);
  }

  private async matchSearchingOrder(order: Order): Promise<void> {
    if (order.status !== OrderStatus.SearchingDriver) {
      return;
    }
    if (this.orderMatchLocks.has(order.id)) {
      return;
    }

    this.orderMatchLocks.add(order.id);
    try {
      if (await this.matching.isSearchExpired(order.id)) {
        await this.cancelUnmatchedOrder(order.id);
        return;
      }

      const onlineIds = new Set(await this.driversService.getOnlineDriverIds(order.regionId));
      const current = await this.matching.getOffer(order.id);
      // Предложение держим, только пока адресат на линии. У вышедшего заказ иначе
      // висит до TTL и не достаётся водителю, который только что вышел.
      if (
        current &&
        this.matching.canAcceptOffer(current, current.driverId) &&
        onlineIds.has(current.driverId)
      ) {
        return;
      }

      if (current) {
        await this.offerJournal?.resolvePending(order.id, current.driverId, OfferOutcome.Timeout);
        await this.matching.clearOffer(order.id);
      } else {
        await this.offerJournal?.expireStalePending(order.id);
      }

      await this.offerToBestDriver(order, onlineIds);
    } finally {
      this.orderMatchLocks.delete(order.id);
    }
  }

  private async offerToBestDriver(order: Order, onlineIds: Set<string>): Promise<void> {
    await this.excludeSamePersonDriver(order, onlineIds);

    const candidates = await this.matching.findCandidates(
      order.regionId,
      order.pickupLat,
      order.pickupLng,
      onlineIds,
    );
    if (candidates.length === 0) {
      return;
    }

    const alreadyOffered =
      (await this.offerJournal?.driverIdsOffered(order.id)) ?? new Set<string>();
    const notYetOffered = candidates.filter((candidate) => !alreadyOffered.has(candidate.driverId));
    const pool = notYetOffered.length > 0 ? notYetOffered : candidates;

    const free: RankedCandidate[] = [];
    for (const candidate of pool) {
      const existing = await this.matching.getOfferForDriver(candidate.driverId);
      if (existing && existing.orderId !== order.id) {
        continue;
      }
      free.push(candidate);
    }
    if (free.length === 0) {
      return;
    }

    const offer = await this.matching.createOffer(order.id, free);
    this.eventBus.publish('order.searching_driver', {
      orderId: order.id,
      offeredDriverId: offer?.driverId,
      candidatesCount: free.length,
    });

    if (offer) {
      await this.sendOfferToDriver(order, offer);
    }
  }

  /** Не предлагать заказ водителю с тем же телефоном, даже если это другой пользователь. */
  private async excludeSamePersonDriver(order: Order, onlineIds: Set<string>): Promise<void> {
    const selfDriver = await this.driversService.findProfileByUserId(order.clientId);
    if (selfDriver) {
      onlineIds.delete(selfDriver.id);
    }

    const client = await this.usersService?.findById(order.clientId);
    if (!client) return;

    const driverAccount = await this.usersService?.findByPhone(client.phone, Role.Driver);
    if (!driverAccount || driverAccount.id === client.id) return;

    const sibling = await this.driversService.findProfileByUserId(driverAccount.id);
    if (sibling) {
      onlineIds.delete(sibling.id);
    }
  }

  private async isSamePerson(clientId: string, driverUserId: string): Promise<boolean> {
    if (clientId === driverUserId) return true;

    const client = await this.usersService?.findById(clientId);
    const driver = await this.usersService?.findById(driverUserId);
    return Boolean(client && driver && client.phone === driver.phone);
  }

  private async cancelUnmatchedOrder(orderId: string): Promise<void> {
    const current = await this.matching.getOffer(orderId);
    if (current) {
      await this.offerJournal?.resolvePending(orderId, current.driverId, OfferOutcome.Timeout);
    } else {
      await this.offerJournal?.expireStalePending(orderId);
    }
    await this.matching.clearOffer(orderId);
    await this.matching.clearSearchDeadline(orderId);

    const fresh = await this.orders.findOne({ where: { id: orderId } });
    if (!fresh || fresh.status !== OrderStatus.SearchingDriver) {
      return;
    }

    await this.transitions.transition({
      orderId,
      toStatus: OrderStatus.CancelledSystem,
      reason: 'NO_DRIVERS_FOUND',
    });
  }

  /**
   * Доставка предложения водителю по WebSocket (`order.offer`, Des §10).
   *
   * Без этого подбор оставался «немым»: кандидат вычислялся и клался в Redis, но
   * приложение водителя о заказе не узнавало и принять его было неоткуда.
   * Сбой рассылки не отменяет заказ — предложение всё равно живёт в Redis (TTL 30 c).
   */
  /**
   * Карточка предложения для водителя. Одна на два канала — событие `order.offer` и
   * запрос `GET /driver/orders/offer`, — чтобы приложение получало одно и то же
   * независимо от того, поймало оно событие или спросило само.
   */
  private async buildOfferPayload(
    order: Order,
    offer: MatchOffer,
  ): Promise<Record<string, unknown>> {
    const route = await this.routes.findOne({ where: { orderId: order.id } });

    return {
      orderId: order.id,
      expiresAt: offer.expiresAt,
      pickup: {
        lat: order.pickupLat,
        lng: order.pickupLng,
        address: order.pickupAddress,
      },
      dropoff: {
        lat: order.dropoffLat,
        lng: order.dropoffLng,
        address: order.dropoffAddress,
      },
      // Остановки водитель видит до принятия: от них зависит, согласится ли он на поездку.
      stops: order.stops ?? [],
      price: Number(order.priceEstimated),
      paymentMethod: order.paymentMethod,
      comment: order.comment ?? null,
      childSeat: order.childSeat ?? false,
      passengerName: order.passengerName ?? null,
      passengerPhone: order.passengerPhone ?? null,
      distanceM: route?.distanceM ?? null,
      durationS: route?.durationS ?? null,
    };
  }

  /** Повторная доставка предложения водителю, который только что вышел на линию. */
  private async deliverPendingOffer(driverId: string): Promise<void> {
    try {
      const offer = await this.matching.getOfferForDriver(driverId);
      if (!offer || !this.matching.canAcceptOffer(offer, driverId)) {
        return;
      }

      const order = await this.orders.findOne({ where: { id: offer.orderId } });
      if (!order || order.status !== OrderStatus.SearchingDriver) {
        return;
      }

      await this.sendOfferToDriver(order, offer);
    } catch (error) {
      this.logger.warn(
        `Не удалось повторно отправить предложение водителю ${driverId}: ` +
          `${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private async sendOfferToDriver(order: Order, offer: MatchOffer): Promise<void> {
    let driverUserId: string;
    try {
      const driver = await this.driversService.getProfileByDriverId(offer.driverId);
      driverUserId = driver.userId;
    } catch (error) {
      this.logger.warn(
        `Не удалось отправить предложение заказа ${order.id} водителю ${offer.driverId}: ` +
          `${error instanceof Error ? error.message : String(error)}`,
      );
      return;
    }

    if (this.realtime) {
      try {
        await this.realtime.publishOrderOffer(
          driverUserId,
          await this.buildOfferPayload(order, offer),
        );
      } catch (error) {
        this.logger.warn(
          `Не удалось отправить предложение заказа ${order.id} водителю ${offer.driverId}: ` +
            `${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    // Свёрнутый Android рвёт сокет за секунды. Пуш будит водителя; адрес в него не кладём.
    // Короткий ttl здесь нельзя: пока телефон спит, FCM выбрасывает такое сообщение,
    // и водитель не видит «Новый заказ», хотя клиенту пуши без ttl доходят.
    void this.notifications
      ?.notifyUser({
        userId: driverUserId,
        eventType: 'order.offer',
        tag: 'order-offer',
      })
      .catch((error: unknown) => {
        this.logger.warn(
          `Не удалось отправить push о заказе ${order.id} водителю ${offer.driverId}: ` +
            `${error instanceof Error ? error.message : String(error)}`,
        );
      });
  }

  /**
   * Предложение, ожидающее ответа водителя (`§15.3`).
   *
   * Событие `order.offer` уходит один раз и живёт только в моменте: свёрнутое приложение
   * на Android теряет сокет за считаные секунды, и заказ пропадает молча. Поэтому
   * вернувшись на передний план, приложение спрашивает сервер само.
   */
  async getPendingOfferForDriver(driverUserId: string): Promise<Record<string, unknown> | null> {
    const driver = await this.driversService.getProfileByUserId(driverUserId);
    const offer = await this.matching.getOfferForDriver(driver.id);

    if (!offer || !this.matching.canAcceptOffer(offer, driver.id)) {
      return null;
    }

    const order = await this.orders.findOne({ where: { id: offer.orderId } });
    // Заказ мог быть отменён клиентом, пока водителя не было: предлагать его нельзя.
    if (!order || order.status !== OrderStatus.SearchingDriver) {
      return null;
    }

    return this.buildOfferPayload(order, offer);
  }

  async acceptOrder(driverUserId: string, orderId: string): Promise<Order> {
    const driver = await this.driversService.getProfileByUserId(driverUserId);
    const order = await this.getOrderOrThrow(orderId);

    if (order.status !== OrderStatus.SearchingDriver) {
      throw new ConflictException({
        code: 'ORDER_NOT_AVAILABLE',
        message: 'Заказ недоступен для принятия',
      });
    }

    if (await this.isSamePerson(order.clientId, driverUserId)) {
      throw new ForbiddenException({
        code: 'FORBIDDEN',
        message: 'Нельзя принять свой заказ',
      });
    }

    if (await this.driversService.hasActiveTrip(driverUserId)) {
      throw new ConflictException({
        code: 'DRIVER_BUSY',
        message: 'У вас уже есть активная поездка',
      });
    }

    const offer = await this.matching.getOffer(orderId);
    if (offer && !this.matching.canAcceptOffer(offer, driver.id)) {
      throw new ForbiddenException({
        code: 'NOT_YOUR_TURN',
        message: 'Этот заказ предложен другому водителю',
      });
    }

    await this.matching.clearOffer(orderId);
    await this.offerJournal?.resolvePending(orderId, driver.id, OfferOutcome.Accepted, true);
    await this.offerJournal?.supersedePending(orderId, driver.id);

    const client = await this.usersService?.findById(order.clientId);
    const snapshot = this.snapshots
      ? await this.snapshots.capture(driver, client?.phone ?? null)
      : null;

    const updated = await this.transitions.transition({
      orderId,
      toStatus: OrderStatus.DriverAssigned,
      actorId: driverUserId,
      mutate: (o) => {
        o.driverId = driver.id;
        if (snapshot) {
          o.assignmentSnapshot = snapshot;
          const vehicle =
            typeof snapshot.vehicle === 'object' && snapshot.vehicle ? snapshot.vehicle : null;
          const carrier =
            typeof snapshot.carrier === 'object' && snapshot.carrier ? snapshot.carrier : null;
          const permit =
            typeof snapshot.permit === 'object' && snapshot.permit ? snapshot.permit : null;
          o.vehicleId = vehicle?.id ?? null;
          o.carrierId = carrier?.id ?? null;
          o.permitId = permit?.id ?? null;
        }
      },
    });

    await this.driversService.markBusy(driverUserId);
    return this.loadFullOrder(updated.id);
  }

  async advanceDriverStatus(
    driverUserId: string,
    orderId: string,
    action: 'en_route' | 'arrived' | 'start' | 'complete',
  ): Promise<Order> {
    const driver = await this.driversService.getProfileByUserId(driverUserId);
    const order = await this.getOrderOrThrow(orderId);

    if (order.driverId !== driver.id) {
      throw new ForbiddenException({ code: 'FORBIDDEN', message: 'Это не ваш заказ' });
    }

    const required = DRIVER_ACTION_REQUIRED[action];
    if (order.status !== required) {
      throw new ConflictException({
        code: 'INVALID_ORDER_STATE',
        message: `Действие "${action}" недоступно в статусе ${order.status}`,
      });
    }

    const toStatus = DRIVER_ACTION_TARGET[action];
    const updated = await this.transitions.transition({
      orderId,
      toStatus,
      actorId: driverUserId,
      mutate: (o) => {
        if (action === 'arrived') {
          o.driverArrivedAt = new Date();
        }
        if (action === 'start') {
          const now = new Date();
          o.tripStartedAt = now;
          const waiting = o.driverArrivedAt ? quoteWaiting(o.driverArrivedAt, now).amount : 0;
          o.waitingFee = moneyAmount(waiting);
        }
        if (action === 'complete') o.tripEndedAt = new Date();
      },
    });

    if (toStatus === OrderStatus.Completed) {
      const waiting = Number(updated.waitingFee ?? 0);
      updated.priceFinal = moneyAmount(Number(updated.priceEstimated) + waiting);
      await this.orders.save(updated);
      try {
        return await this.paymentsService.settleCompletedOrder(updated.id, driverUserId);
      } finally {
        // Поездка окончена, чем бы ни кончился расчёт. Раньше водителя освобождало только
        // закрытие заказа: при сбое оплаты картой он оставался «занят» — без новых заказов
        // и без права уйти с линии, — пока платёж не проходил повторно.
        await this.releaseDriver(driver.id);
      }
    }

    return this.loadFullOrder(updated.id);
  }

  async closeOrder(orderId: string, actorId?: string): Promise<Order> {
    const order = await this.getOrderOrThrow(orderId);
    if (order.status !== OrderStatus.Completed && order.status !== OrderStatus.FailedPayment) {
      throw new ConflictException({
        code: 'INVALID_ORDER_STATE',
        message: 'Закрытие доступно только после завершения поездки',
      });
    }

    const updated = await this.transitions.transition({
      orderId,
      toStatus: OrderStatus.Closed,
      actorId,
    });

    if (updated.driverId) {
      await this.releaseDriver(updated.driverId);
      await this.driversService.incrementTripsCount(updated.driverId);
    }

    return this.loadFullOrder(updated.id);
  }

  async cancelByClient(clientId: string, orderId: string, reason?: string): Promise<Order> {
    const order = await this.getOrderOrThrow(orderId);
    if (order.clientId !== clientId) {
      throw new ForbiddenException({ code: 'FORBIDDEN', message: 'Это не ваш заказ' });
    }

    const cancellable: OrderStatus[] = [
      OrderStatus.Created,
      OrderStatus.SearchingDriver,
      OrderStatus.DriverAssigned,
      OrderStatus.DriverEnRoute,
      OrderStatus.DriverArrived,
    ];

    if (!cancellable.includes(order.status)) {
      throw new ConflictException({
        code: 'CANCEL_NOT_ALLOWED',
        message: 'Отмена недоступна в текущем статусе',
      });
    }

    const tariff = await this.tariffsService.getEffectiveTariff(order.regionId, order.tariffId);
    const fee = this.calcCancellationFee(order.status, tariff.cancellationPolicy);

    await this.matching.clearOffer(orderId);

    const updated = await this.transitions.transition({
      orderId,
      toStatus: OrderStatus.CancelledByClient,
      actorId: clientId,
      reason,
      mutate: (o) => {
        o.cancellationFee = fee > 0 ? String(fee) : null;
      },
    });

    if (order.driverId) {
      const driver = await this.driversService.getProfileByDriverId(order.driverId);
      await this.driversService.markOnlineAfterTrip(driver.userId);
    }

    return this.loadFullOrder(updated.id);
  }

  async cancelByDriver(driverUserId: string, orderId: string, reason?: string): Promise<Order> {
    const driver = await this.driversService.getProfileByUserId(driverUserId);
    const order = await this.getOrderOrThrow(orderId);

    if (order.driverId !== driver.id) {
      throw new ForbiddenException({ code: 'FORBIDDEN', message: 'Это не ваш заказ' });
    }

    const cancellable: OrderStatus[] = [
      OrderStatus.DriverAssigned,
      OrderStatus.DriverEnRoute,
      OrderStatus.DriverArrived,
    ];

    if (!cancellable.includes(order.status)) {
      throw new ConflictException({
        code: 'CANCEL_NOT_ALLOWED',
        message: 'Отмена недоступна в текущем статусе',
      });
    }

    const updated = await this.transitions.transition({
      orderId,
      toStatus: OrderStatus.CancelledByDriver,
      actorId: driverUserId,
      reason,
    });

    await this.driversService.markOnlineAfterTrip(driverUserId);
    return this.loadFullOrder(updated.id);
  }

  async getOrderForUser(
    userId: string,
    orderId: string,
    role: 'client' | 'driver',
  ): Promise<Order> {
    const order = await this.loadFullOrder(orderId);

    // Водитель может ехать пассажиром: JWT-роль `driver` не закрывает свой заказ.
    if (order.clientId === userId) {
      return order;
    }

    if (role === 'client') {
      throw new ForbiddenException({ code: 'FORBIDDEN', message: 'Нет доступа к заказу' });
    }

    if (role === 'driver') {
      const driver = await this.driversService.getProfileByUserId(userId);
      if (order.driverId !== driver.id && order.status === OrderStatus.SearchingDriver) {
        // водитель может видеть заказ при поиске — если есть offer
        const offer = await this.matching.getOffer(orderId);
        if (!offer || offer.driverId !== driver.id) {
          throw new ForbiddenException({ code: 'FORBIDDEN', message: 'Нет доступа к заказу' });
        }
      } else if (order.driverId !== driver.id) {
        throw new ForbiddenException({ code: 'FORBIDDEN', message: 'Нет доступа к заказу' });
      }
    }

    return order;
  }

  /** Точка назначенного водителя из Redis. Без неё клиент не может посчитать подачу. */
  async getAssignedDriverPoint(order: Order): Promise<{ lat: number; lng: number } | null> {
    if (!order.driverId) {
      return null;
    }

    return this.driversService.getCachedLocation(order.regionId, order.driverId);
  }

  async getClientHistory(clientId: string, limit = 20) {
    const orders = await this.orders.find({
      where: { clientId },
      relations: ['route', 'tariff', 'driver', 'driver.vehicles', 'driver.user'],
      order: { createdAt: 'DESC' },
      take: limit,
    });

    const repaired = await Promise.all(orders.map((order) => this.repairOrderAddresses(order)));

    return Promise.all(
      repaired.map(async (order) => {
        const [receipt, reviews] = await Promise.all([
          this.receipts.findOne({ where: { orderId: order.id } }),
          this.reviewsService.listForOrder(order.id),
        ]);
        return { order, receipt, reviews };
      }),
    );
  }

  /**
   * История поездок водителя (Req §8.13) — зеркало `getClientHistory` для роли Driver.
   * На вход приходит `users.id`, поэтому сначала находим профиль водителя.
   */
  async getDriverHistory(userId: string, limit = 20) {
    const driver = await this.driversService.getProfileByUserId(userId);

    const orders = await this.orders.find({
      where: { driverId: driver.id },
      relations: ['route', 'tariff', 'client'],
      order: { createdAt: 'DESC' },
      take: limit,
    });

    const repaired = await Promise.all(orders.map((order) => this.repairOrderAddresses(order)));

    return Promise.all(
      repaired.map(async (order) => {
        const [receipt, reviews] = await Promise.all([
          this.receipts.findOne({ where: { orderId: order.id } }),
          this.reviewsService.listForOrder(order.id),
        ]);
        return { order, receipt, reviews };
      }),
    );
  }

  async getStatusLogs(orderId: string): Promise<OrderStatusLog[]> {
    return this.logs.find({ where: { orderId }, order: { createdAt: 'ASC' } });
  }

  private calcCancellationFee(status: OrderStatus, policy: CancellationPolicy): number {
    if (
      status === OrderStatus.Created ||
      status === OrderStatus.SearchingDriver ||
      (status === OrderStatus.DriverAssigned && policy.freeCancelBeforeAssigned !== false)
    ) {
      return 0;
    }
    if (status === OrderStatus.DriverAssigned || status === OrderStatus.DriverEnRoute) {
      return policy.feeAfterAssigned ?? 0;
    }
    if (status === OrderStatus.DriverArrived) {
      return policy.feeAfterArrived ?? policy.feeAfterAssigned ?? 0;
    }
    return 0;
  }

  private async assertClientHasNoActiveOrder(clientId: string): Promise<void> {
    const active = await this.orders.findOne({
      where: { clientId, status: In(ACTIVE_ORDER_STATUSES) },
    });
    if (active) {
      throw new ConflictException({
        code: 'ACTIVE_ORDER_EXISTS',
        message: 'У вас уже есть активный заказ',
        details: { orderId: active.id },
      });
    }
  }

  async getOrderOrThrow(orderId: string): Promise<Order> {
    const order = await this.orders.findOne({ where: { id: orderId } });
    if (!order) {
      throw new NotFoundException({ code: 'ORDER_NOT_FOUND', message: 'Заказ не найден' });
    }
    return order;
  }

  /**
   * Заказ, который водитель выполняет сейчас, — его клиенту и уходит геопозиция (Des §6.2).
   *
   * Вызывается на каждую точку, поэтому без связей и только с нужными полями. Сортировка —
   * на случай, если за водителем по ошибке числятся два заказа: точка должна уйти
   * клиенту более нового.
   */
  async getActiveOrderForDriver(driverId: string): Promise<Pick<Order, 'id' | 'clientId'> | null> {
    return this.orders.findOne({
      where: { driverId, status: In(DRIVER_ACTIVE_ORDER_STATUSES) },
      select: ['id', 'clientId'],
      order: { createdAt: 'DESC' },
    });
  }

  /**
   * Чья машина и в каком регионе — для снимка позиции при подписке на заказ.
   *
   * Только пока водитель выполняет этот заказ. Подписаться можно и на завершённый, но
   * неоплаченный заказ: без проверки статуса клиент видел бы, где водитель сейчас, уже
   * после поездки.
   */
  async getActiveOrderLocationContext(
    orderId: string,
  ): Promise<{ id: string; regionId: string; driverId: string | null } | null> {
    const order = await this.orders.findOne({
      where: { id: orderId, status: In(DRIVER_ACTIVE_ORDER_STATUSES) },
      select: ['id', 'regionId', 'driverId'],
    });
    return order ?? null;
  }

  /**
   * Возвращает водителя на линию, если за ним не осталось выполняемых заказов.
   *
   * Проверка нужна закрытию, которое приходит после повтора оплаты: к этому времени
   * водитель может везти следующего клиента, и снимать с него «занят» нельзя.
   */
  private async releaseDriver(driverId: string): Promise<void> {
    const current = await this.getActiveOrderForDriver(driverId);
    if (current) {
      return;
    }
    const driver = await this.driversService.getProfileByDriverId(driverId);
    await this.driversService.markOnlineAfterTrip(driver.userId);
  }

  /**
   * Старые заказы могли сохраниться с подписью «Моё местоположение».
   * При чтении подменяем улицей по координатам и пишем в БД.
   */
  async repairOrderAddresses(order: Order): Promise<Order> {
    const pickupNeedsRepair = isPlaceholderAddress(order.pickupAddress);
    const dropoffNeedsRepair = isPlaceholderAddress(order.dropoffAddress);
    if (!pickupNeedsRepair && !dropoffNeedsRepair) {
      return order;
    }

    const [pickupAddress, dropoffAddress] = await Promise.all([
      pickupNeedsRepair
        ? this.geoService.resolveStoredAddress({
            lat: order.pickupLat,
            lng: order.pickupLng,
            address: order.pickupAddress,
          })
        : order.pickupAddress,
      dropoffNeedsRepair
        ? this.geoService.resolveStoredAddress({
            lat: order.dropoffLat,
            lng: order.dropoffLng,
            address: order.dropoffAddress,
          })
        : order.dropoffAddress,
    ]);

    if (pickupAddress === order.pickupAddress && dropoffAddress === order.dropoffAddress) {
      return order;
    }

    order.pickupAddress = pickupAddress;
    order.dropoffAddress = dropoffAddress;
    await this.orders.update(order.id, { pickupAddress, dropoffAddress });
    this.logger.log(`Repaired placeholder addresses for order ${order.id}`);
    return order;
  }

  private async loadFullOrder(orderId: string): Promise<Order> {
    const order = await this.orders.findOneOrFail({
      where: { id: orderId },
      // `client` — ради телефона заказчика в карточке заказа у водителя (`clientPhone`).
      relations: [
        'route',
        'tariff',
        'region',
        'client',
        'driver',
        'driver.vehicles',
        'driver.user',
      ],
    });
    return this.repairOrderAddresses(order);
  }

  /** Карточка заказа с подписанной ссылкой на фото водителя. */
  async presentOrder(
    order: Order,
    driverPoint?: { lat: number; lng: number } | null,
  ): Promise<OrderResponse> {
    return OrderResponse.from(order, driverPoint, await this.resolveDriverPhotoUrl(order));
  }

  /**
   * Клиенту отдаём presigned URL, не storage key.
   * Скрытое в настройках фото не подписываем.
   */
  async resolveDriverPhotoUrl(order: Order): Promise<string | null> {
    const user = order.driver?.user;
    if (user?.privacySettings?.showProfilePhoto === false) {
      return null;
    }

    if (user?.photoUrl) {
      if (!this.usersService || user.photoUrl.startsWith('http')) {
        return user.photoUrl.startsWith('http') ? user.photoUrl : null;
      }
      const resolved = await this.usersService.withResolvedPhotoUrl(user, DRIVER_PHOTO_TTL_SEC);
      if (resolved.photoUrl) {
        return resolved.photoUrl;
      }
    }

    if (!order.driver) {
      return null;
    }

    return this.driversService.getApprovedSelfieUrl(order.driver.id, DRIVER_PHOTO_TTL_SEC);
  }
}
