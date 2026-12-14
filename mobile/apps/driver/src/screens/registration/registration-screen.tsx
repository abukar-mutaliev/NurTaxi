/**
 * Анкета водителя → `POST /driver/register` (M7.1).
 *
 * Личные данные + автомобиль. Валидация — готовой схемой `driverRegistrationFormSchema`
 * (18+ лет, формат даты, год авто и т.д.). Регион берётся из `GET /driver/regions`.
 *
 * Ввод адреса подсказывает `GET /geo/search` (сервер учитывает адресацию Северного Кавказа),
 * а марка, модель и цвет — локальный справочник: он не меняется от запроса к запросу,
 * поэтому подсказка появляется мгновенно, без сети.
 *
 * Блок «Разрешение на деятельность такси» показывается и становится обязательным по
 * настройке выбранного региона (`region.driverRequirements`), которая задаётся в
 * админ-панели: новый регион со своими правилами не требует релиза приложения.
 */
import { useMemo, useRef, useState } from 'react';
import {
  Pressable,
  ScrollView,
  View,
  type LayoutChangeEvent,
  type ScrollViewInstance,
} from 'react-native';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { Controller, useForm, useWatch, type FieldPath } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';

import { toAppError, userErrorMessage } from '@nurtaxi/shared-core/shared/api';
import {
  EMPTY_TAXI_PERMIT_FORM,
  driverRegistrationFormSchema,
  formatIsoDateInput,
  formatPlateInput,
  isTaxiPermitFilled,
  toTaxiPermitPayload,
  type DriverRegistrationForm,
} from '@nurtaxi/shared-core/shared/lib';
import { Button, Card, Input, Screen, Text, useTheme } from '@nurtaxi/shared-core/shared/ui';
import { DriverRequirementKey, RequirementMode } from '@nurtaxi/shared-core/shared/model';
import { requirementMode, useRegisterDriverMutation } from '@nurtaxi/shared-core/entities/driver';
import { useGetRegionsQuery } from '@nurtaxi/shared-core/entities/region';
import { selectCurrentUser } from '@nurtaxi/shared-core/entities/session';

import { useAppSelector } from '@/app/store/hooks';
import { AddressSuggestInput } from '@/features/address';
import {
  VEHICLE_COLORS,
  VEHICLE_MAKES,
  filterCatalog,
  modelsForMake,
} from '@/shared/lib/vehicle-catalog';
import { StepHeader } from '@/shared/ui/step-header';
import { SuggestInput, type SuggestOption } from '@/shared/ui/suggest-input';

const REGISTRATION_FIELDS = new Set<FieldPath<DriverRegistrationForm>>([
  'fullName',
  'birthDate',
  'residenceAddress',
  'drivingExperienceYears',
  'regionId',
  'vehicle.make',
  'vehicle.model',
  'vehicle.plateNumber',
  'vehicle.color',
  'vehicle.year',
  'taxiPermit.number',
  'taxiPermit.issuingRegion',
  'taxiPermit.issuedAt',
  'taxiPermit.expiresAt',
]);

function isRegistrationField(path: string): path is FieldPath<DriverRegistrationForm> {
  return REGISTRATION_FIELDS.has(path as FieldPath<DriverRegistrationForm>);
}

const CURRENT_YEAR = new Date().getFullYear();

/** Совпадает с `maxHeight` списка подсказок в `SuggestInput`. */
const SUGGEST_LIST_MAX_HEIGHT = 232;

/** Строки справочника → опции для SuggestInput. */
const toOptions = (values: string[], prefix: string): SuggestOption[] =>
  values.map((value) => ({ id: `${prefix}:${value}`, title: value }));

export function RegistrationScreen() {
  const theme = useTheme();
  const router = useRouter();

  // Из профиля на карточку «Разрешение такси» приходим с `section=permit` — тогда после
  // вёрстки прокручиваем форму сразу к блоку разрешения, а не оставляем вверху (на авто).
  const { section } = useLocalSearchParams<{ section?: string }>();
  const scrollRef = useRef<ScrollViewInstance>(null);
  const permitOffsetRef = useRef(0);
  const didScrollToPermitRef = useRef(false);

  const scrollToPermitIfRequested = () => {
    if (section !== 'permit' || didScrollToPermitRef.current) {
      return;
    }
    didScrollToPermitRef.current = true;
    scrollRef.current?.scrollTo({ y: Math.max(permitOffsetRef.current - 16, 0), animated: true });
  };

  const { data: regions = [], isLoading: regionsLoading } = useGetRegionsQuery();
  const [registerDriver, { isLoading: submitting }] = useRegisterDriverMutation();
  const [apiError, setApiError] = useState<string | null>(null);

  // Имя уже введено на экране согласия (M1.7) — не спрашиваем его второй раз.
  const currentUser = useAppSelector(selectCurrentUser);

  const {
    control,
    handleSubmit,
    setValue,
    setError,
    formState: { errors, isValid },
  } = useForm<z.input<typeof driverRegistrationFormSchema>, unknown, DriverRegistrationForm>({
    resolver: zodResolver(driverRegistrationFormSchema),
    mode: 'onChange',
    defaultValues: {
      fullName: currentUser?.name ?? '',
      birthDate: '',
      residenceAddress: '',
      drivingExperienceYears: 0,
      regionId: '',
      vehicle: { make: '', model: '', plateNumber: '', color: '', year: CURRENT_YEAR },
      taxiPermit: EMPTY_TAXI_PERMIT_FORM,
    },
  });

  const selectedRegionId = useWatch({ control, name: 'regionId' });
  const makeValue = useWatch({ control, name: 'vehicle.make' });
  const modelValue = useWatch({ control, name: 'vehicle.model' });
  const colorValue = useWatch({ control, name: 'vehicle.color' });
  const permitValue = useWatch({ control, name: 'taxiPermit' });

  /**
   * Разрешение на деятельность такси включается для каждого региона отдельно
   * (`region.driverRequirements`), поэтому блок и его обязательность приходят с сервера:
   * новый регион настраивается в админ-панели и не требует обновления приложения.
   */
  const selectedRegion = regions.find((region) => region.id === selectedRegionId);
  const permitMode = requirementMode(
    selectedRegion?.driverRequirements,
    DriverRequirementKey.TaxiPermit,
  );
  const permitRequired = permitMode === RequirementMode.Required;
  const permitMissing = permitRequired && !isTaxiPermitFilled(permitValue);

  // --- Подсказки по автомобилю (локальный справочник) ---
  const makeOptions = useMemo(
    () => toOptions(filterCatalog(VEHICLE_MAKES, makeValue ?? ''), 'make'),
    [makeValue],
  );
  const modelOptions = useMemo(
    () => toOptions(filterCatalog(modelsForMake(makeValue ?? ''), modelValue ?? ''), 'model'),
    [makeValue, modelValue],
  );
  const colorOptions = useMemo(
    () => toOptions(filterCatalog(VEHICLE_COLORS, colorValue ?? ''), 'color'),
    [colorValue],
  );

  // Разрешение бывает выдано в другом субъекте, поэтому список регионов — подсказка, не выбор.
  const issuingRegionOptions = useMemo(
    () =>
      toOptions(
        filterCatalog(
          regions.map((region) => region.name),
          permitValue?.issuingRegion ?? '',
        ),
        'permit-region',
      ),
    [regions, permitValue?.issuingRegion],
  );

  const onSubmit = async (form: DriverRegistrationForm) => {
    setApiError(null);
    try {
      await registerDriver({
        ...form,
        taxiPermit: toTaxiPermitPayload(form.taxiPermit),
      }).unwrap();
      router.push('/(verification)/documents');
    } catch (cause) {
      const appError = toAppError(cause as never);
      let mapped = false;
      if (appError.fields) {
        for (const [path, message] of Object.entries(appError.fields)) {
          if (isRegistrationField(path)) {
            setError(path, { message, type: 'server' });
            mapped = true;
          }
        }
      }
      if (!mapped) {
        setApiError(userErrorMessage(appError));
      }
    }
  };

  return (
    <Screen
      footer={
        <Button
          disabled={!isValid || permitMissing || submitting}
          loading={submitting}
          onPress={() => {
            void handleSubmit(onSubmit)();
          }}
          title="Далее — документы"
        />
      }
    >
      <ScrollView
        ref={scrollRef}
        // Запас снизу: у последних полей выпадающий список подсказок раскрывается вниз,
        // и без него он упирается в край формы.
        contentContainerStyle={{ gap: theme.spacing.md, paddingBottom: SUGGEST_LIST_MAX_HEIGHT }}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
      >
        <StepHeader
          caption="Личные данные и автомобиль"
          step={1}
          title="Анкета водителя"
          totalSteps={2}
        />

        {/* --- Личные данные --- */}
        <Controller
          control={control}
          name="fullName"
          render={({ field }) => (
            <Input
              autoCapitalize="words"
              error={errors.fullName?.message}
              label="ФИО"
              onChangeText={field.onChange}
              placeholder="Иванова Мария Петровна"
              value={field.value}
            />
          )}
        />

        <View style={{ flexDirection: 'row', gap: theme.spacing.sm }}>
          <View style={{ flex: 1.2 }}>
            <Controller
              control={control}
              name="birthDate"
              render={({ field }) => (
                <Input
                  error={errors.birthDate?.message}
                  // Тире ставит маска, поэтому клавиатура нужна только цифровая.
                  keyboardType="number-pad"
                  label="Дата рождения"
                  maxLength={10}
                  onChangeText={(value) => field.onChange(formatIsoDateInput(value))}
                  placeholder="1990-05-15"
                  value={field.value}
                />
              )}
            />
          </View>
          <View style={{ flex: 1 }}>
            <Controller
              control={control}
              name="drivingExperienceYears"
              render={({ field }) => (
                <Input
                  error={errors.drivingExperienceYears?.message}
                  keyboardType="number-pad"
                  label="Стаж, лет"
                  onChangeText={(v) => field.onChange(v)}
                  placeholder="5"
                  value={String(field.value ?? '')}
                />
              )}
            />
          </View>
        </View>

        <Controller
          control={control}
          name="residenceAddress"
          render={({ field }) => (
            <AddressSuggestInput
              error={errors.residenceAddress?.message}
              label="Адрес проживания"
              onChangeText={(value) =>
                setValue('residenceAddress', value, { shouldValidate: true })
              }
              placeholder="г. Назрань, ул. Московская, 1"
              regionId={selectedRegionId}
              value={field.value}
            />
          )}
        />

        {/* --- Регион (простой выбор карточками; в MVP активен один) --- */}
        <View style={{ gap: theme.spacing.xs }}>
          <Text tone="muted" variant="label">
            Регион работы
          </Text>
          {regionsLoading ? (
            <Text tone="muted">Загрузка регионов…</Text>
          ) : (
            <View style={{ gap: theme.spacing.xs }}>
              {regions.map((region) => {
                const active = region.id === selectedRegionId;
                return (
                  <Pressable
                    key={region.id}
                    onPress={() => {
                      setValue('regionId', region.id, { shouldValidate: true });
                      // Чаще всего разрешение выдано там же, где водитель работает.
                      if (!permitValue?.issuingRegion) {
                        setValue('taxiPermit.issuingRegion', region.name, {
                          shouldValidate: true,
                        });
                      }
                    }}
                  >
                    <Card tone={active ? 'muted' : 'surface'}>
                      <Text tone={active ? 'primary' : 'default'} variant="bodyStrong">
                        {active ? '\u2713 ' : ''}
                        {region.name}
                      </Text>
                    </Card>
                  </Pressable>
                );
              })}
            </View>
          )}
          {errors.regionId ? (
            <Text tone="danger" variant="caption">
              {errors.regionId.message}
            </Text>
          ) : null}
        </View>

        {/* --- Автомобиль --- */}
        <Text style={{ paddingTop: theme.spacing.sm }} variant="title">
          Автомобиль
        </Text>

        <View style={{ flexDirection: 'row', gap: theme.spacing.sm }}>
          <View style={{ flex: 1 }}>
            <Controller
              control={control}
              name="vehicle.make"
              render={({ field }) => (
                <SuggestInput
                  autoCapitalize="words"
                  error={errors.vehicle?.make?.message}
                  label="Марка"
                  onChangeText={(value) => {
                    field.onChange(value);
                    // Модель привязана к марке — при смене марки старая модель уже не подходит.
                    if (modelValue) {
                      setValue('vehicle.model', '', { shouldValidate: true });
                    }
                  }}
                  onSelect={(option) => {
                    setValue('vehicle.make', option.title, { shouldValidate: true });
                    setValue('vehicle.model', '', { shouldValidate: true });
                  }}
                  options={makeOptions}
                  placeholder="Hyundai"
                  value={field.value}
                />
              )}
            />
          </View>
          <View style={{ flex: 1 }}>
            <Controller
              control={control}
              name="vehicle.model"
              render={({ field }) => (
                <SuggestInput
                  autoCapitalize="words"
                  error={errors.vehicle?.model?.message}
                  label="Модель"
                  onChangeText={field.onChange}
                  onSelect={(option) =>
                    setValue('vehicle.model', option.title, { shouldValidate: true })
                  }
                  options={modelOptions}
                  placeholder="Solaris"
                  value={field.value}
                />
              )}
            />
          </View>
        </View>

        <View style={{ flexDirection: 'row', gap: theme.spacing.sm }}>
          <View style={{ flex: 1.4 }}>
            <Controller
              control={control}
              name="vehicle.plateNumber"
              render={({ field }) => (
                <Input
                  autoCapitalize="characters"
                  autoCorrect={false}
                  error={errors.vehicle?.plateNumber?.message}
                  label="Госномер"
                  // «А123ВС 06» — 9 символов вместе с пробелом перед кодом региона.
                  maxLength={10}
                  onChangeText={(value) => field.onChange(formatPlateInput(value))}
                  placeholder="А123ВС 06"
                  value={field.value}
                />
              )}
            />
          </View>
          <View style={{ flex: 1 }}>
            <Controller
              control={control}
              name="vehicle.year"
              render={({ field }) => (
                <Input
                  error={errors.vehicle?.year?.message}
                  keyboardType="number-pad"
                  label="Год"
                  onChangeText={(v) => field.onChange(v)}
                  placeholder={String(CURRENT_YEAR)}
                  value={String(field.value ?? '')}
                />
              )}
            />
          </View>
        </View>

        <Controller
          control={control}
          name="vehicle.color"
          render={({ field }) => (
            <SuggestInput
              error={errors.vehicle?.color?.message}
              label="Цвет"
              onChangeText={field.onChange}
              onSelect={(option) =>
                setValue('vehicle.color', option.title, { shouldValidate: true })
              }
              options={colorOptions}
              placeholder="белый"
              value={field.value}
            />
          )}
        />

        {/* --- Разрешение на деятельность такси (показывается по настройке региона) --- */}
        {permitMode === RequirementMode.Hidden ? null : (
          <View
            onLayout={(event: LayoutChangeEvent) => {
              permitOffsetRef.current = event.nativeEvent.layout.y;
              scrollToPermitIfRequested();
            }}
            style={{ gap: theme.spacing.md }}
          >
            <View style={{ gap: theme.spacing.xs, paddingTop: theme.spacing.sm }}>
              <Text variant="title">Разрешение на деятельность такси</Text>
              <Text tone={permitMissing ? 'danger' : 'muted'} variant="caption">
                {permitRequired
                  ? 'В выбранном регионе разрешение обязательно'
                  : 'Необязательно в выбранном регионе — можно заполнить позже'}
              </Text>
            </View>

            <Controller
              control={control}
              name="taxiPermit.number"
              render={({ field }) => (
                <Input
                  autoCapitalize="characters"
                  autoCorrect={false}
                  error={errors.taxiPermit?.number?.message}
                  label="Номер разрешения"
                  onChangeText={field.onChange}
                  placeholder="АА-06-001234"
                  value={field.value}
                />
              )}
            />

            <Controller
              control={control}
              name="taxiPermit.issuingRegion"
              render={({ field }) => (
                <SuggestInput
                  autoCapitalize="words"
                  error={errors.taxiPermit?.issuingRegion?.message}
                  label="Регион выдачи"
                  onChangeText={field.onChange}
                  onSelect={(option) =>
                    setValue('taxiPermit.issuingRegion', option.title, { shouldValidate: true })
                  }
                  options={issuingRegionOptions}
                  placeholder="Республика Ингушетия"
                  value={field.value}
                />
              )}
            />

            <View style={{ flexDirection: 'row', gap: theme.spacing.sm }}>
              <View style={{ flex: 1 }}>
                <Controller
                  control={control}
                  name="taxiPermit.issuedAt"
                  render={({ field }) => (
                    <Input
                      error={errors.taxiPermit?.issuedAt?.message}
                      keyboardType="number-pad"
                      label="Дата выдачи"
                      maxLength={10}
                      onChangeText={(value) => field.onChange(formatIsoDateInput(value))}
                      placeholder="2024-03-01"
                      value={field.value}
                    />
                  )}
                />
              </View>
              <View style={{ flex: 1 }}>
                <Controller
                  control={control}
                  name="taxiPermit.expiresAt"
                  render={({ field }) => (
                    <Input
                      error={errors.taxiPermit?.expiresAt?.message}
                      hint="Пусто — бессрочное"
                      keyboardType="number-pad"
                      label="Срок действия"
                      maxLength={10}
                      onChangeText={(value) => field.onChange(formatIsoDateInput(value))}
                      placeholder="2029-03-01"
                      value={field.value}
                    />
                  )}
                />
              </View>
            </View>

            <Text tone="muted" variant="caption">
              Скан разрешения загрузите на следующем шаге вместе с остальными документами.
            </Text>
          </View>
        )}

        {apiError ? (
          <Card tone="danger">
            <Text tone="danger" variant="caption">
              {apiError}
            </Text>
          </Card>
        ) : null}
      </ScrollView>
    </Screen>
  );
}
