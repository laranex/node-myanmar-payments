import { type AmountInput } from '../core/amount.js';
import {
  CallbackRequest,
  losslessInput,
  losslessQueryInput,
  PaymentCallback,
  PaymentStatusResult,
} from '../core/callback.js';
import { decodeBase64, hmacSha256Hex, safeEqual } from '../core/crypto.js';
import {
  defaultEnv,
  envOptions,
  HTTP_TIMEOUT_VARIABLE,
  requireSetting,
  resolveTimeout,
  trimUrl,
  type EnvSource,
} from '../core/env.js';
import { ApiError, SignatureVerificationError } from '../core/errors.js';
import {
  httpClientFrom,
  Transport,
  type GatewayOptions,
  type RequestOptions,
} from '../core/http.js';
import {
  isLosslessObject,
  parseJsonObject,
  toPlainObject,
  type LosslessObject,
} from '../core/json.js';
import { FormPayment, type FormField } from '../core/results.js';
import { resolveStatus, type PaymentStatus } from '../core/status.js';
import { toAmount, Validator } from '../core/validate.js';
import { asciiTrimEnd, get, isNested, object, optional, scalarString } from '../core/values.js';

/** The settings of {@link AyaPayConfig}. */
export interface AyaPayConfigOptions {
  /** The public application key, sent with every request. */
  appKey: string;
  /** The secret that signs requests and verifies callbacks. */
  appSecret: string;
  /** The gateway base URL, e.g. `AyaPayConfig.PRODUCTION_URL` or `https://uat-pgw.ayainnovation.com`. */
  baseUrl: string;
  /**
   * Seconds before the default HTTP client gives up on a request, a whole number greater than 0
   * (or its text). Defaults to 30 (`DEFAULT_TIMEOUT_SECONDS`) when unset or blank. A
   * client you pass keeps its own timeout.
   */
  timeoutSeconds?: number | string | null | undefined;
}

/**
 * AYA Payment Gateway (APG) credentials and endpoints. Every setting is required except the HTTP
 * timeout; a missing one throws a `ConfigurationError`. `PRODUCTION_URL` names production's base
 * URL.
 */
export class AyaPayConfig {
  static readonly PRODUCTION_URL = 'https://pgw.ayainnovation.com';

  readonly appKey: string;
  readonly appSecret: string;
  /** Seconds before the default HTTP client gives up on a request. */
  readonly timeoutSeconds: number;
  /** The base URL in use. */
  readonly baseUrl: string;

  constructor(options: AyaPayConfigOptions) {
    this.appKey = requireSetting('aya_pay', 'app_key', options.appKey);
    this.appSecret = requireSetting('aya_pay', 'app_secret', options.appSecret);
    this.baseUrl = trimUrl(requireSetting('aya_pay', 'base_url', options.baseUrl));
    this.timeoutSeconds = resolveTimeout('aya_pay', options.timeoutSeconds);
  }

  /**
   * Reads `AYA_PAY_APP_KEY`, `AYA_PAY_APP_SECRET`, `AYA_PAY_BASE_URL` and
   * `MYANMAR_PAYMENTS_HTTP_TIMEOUT`.
   */
  static fromEnv(env: EnvSource = defaultEnv()): AyaPayConfig {
    return new AyaPayConfig(AyaPayConfig.optionsFromEnv(env) as AyaPayConfigOptions);
  }

  /**
   * The options `fromEnv()` reads, without validating them: each value is trimmed of ASCII
   * whitespace and an unset or blank variable is left out (`undefined`). Merge your own options
   * over them per key; the constructor still validates the result, e.g.
   * `new AyaPayConfig({ ...AyaPayConfig.optionsFromEnv(), ...options } as AyaPayConfigOptions)`.
   */
  static optionsFromEnv(env: EnvSource = defaultEnv()): Partial<AyaPayConfigOptions> {
    return envOptions<AyaPayConfigOptions>(env, {
      appKey: 'AYA_PAY_APP_KEY',
      appSecret: 'AYA_PAY_APP_SECRET',
      baseUrl: 'AYA_PAY_BASE_URL',
      timeoutSeconds: HTTP_TIMEOUT_VARIABLE,
    });
  }
}

/** How the customer pays through the chosen channel. `services()` lists the methods each channel supports. */
export type AyaPayMethod = 'WEB' | 'QR' | 'NOTI';

/** The AYA payment methods. */
export const AyaPayMethod = Object.freeze({
  /** Pay on a hosted web page (cards, web checkout). */
  Web: 'WEB',
  /** Scan a QR with the wallet app. */
  Qr: 'QR',
  /** Approve a push notification in the wallet app. */
  Noti: 'NOTI',
} as const);

const METHODS: readonly string[] = ['WEB', 'QR', 'NOTI'];

/**
 * An AYA Payment Gateway order. AYA only accepts MMK (currency code 104) and documents no decimals,
 * so amounts are whole kyat.
 */
export interface AyaPayPaymentData {
  /** Your unique order id (`merchOrderId`), 6 to 40 characters. */
  orderId: string;
  /** The amount in whole kyat, e.g. `Amount.kyat(1000)` or `1000`. */
  amount: AmountInput;
  /** The channel key from `services()`, e.g. `aya_pay`, `kbz_pay`, `visa`. */
  channel: string;
  /** How the customer pays through that channel. */
  method: AyaPayMethod;
  /** Where AYA sends the customer afterwards. Defaults to the URL registered with AYA. */
  returnUrl?: string | undefined;
  /** Shown to the customer. */
  description?: string | undefined;
  /** Up to five of your own reference values, echoed back in the callback. */
  userRefs?: readonly string[] | undefined;
}

/** A payment channel enabled for your merchant account. */
export class AyaPayService {
  /** The display name, e.g. `AYA Pay`. */
  readonly name: string;
  /** The `channel` value to send when initiating, e.g. `aya_pay` or `visa`. */
  readonly key: string;
  /** The channel's logo. */
  readonly imageUrl: string | undefined;
  /** The methods this channel supports. */
  readonly methods: readonly AyaPayMethod[];
  /** Methods the gateway listed that this package does not know yet. */
  readonly unknownMethods: readonly string[];

  constructor(init: {
    name: string;
    key: string;
    imageUrl?: string | undefined;
    methods: readonly AyaPayMethod[];
    unknownMethods?: readonly string[];
  }) {
    this.name = init.name;
    this.key = init.key;
    this.imageUrl = init.imageUrl;
    this.methods = Object.freeze([...init.methods]);
    this.unknownMethods = Object.freeze([...(init.unknownMethods ?? [])]);
  }

  /** Whether the channel supports `method`. */
  supports(method: AyaPayMethod): boolean {
    return this.methods.includes(method);
  }
}

const CURRENCY_MMK = '104';

const STATUSES: Readonly<Record<string, PaymentStatus>> = {
  '00': 'successful',
  '01': 'pending',
  '02': 'failed',
  '03': 'failed',
  '04': 'expired',
};

/**
 * The documented field order of the decoded callback / enquiry payload. AYA leaves out fields that
 * do not apply (e.g. card fields for wallet payments) and signs only the ones present. The payload
 * spells `currencyCode` as `currenyCode`.
 */
const PAYLOAD_FIELDS = [
  'merchOrderId',
  'tranId',
  'amount',
  'currencyCode',
  'statusCode',
  'paymentCardNumber',
  'paymentMobileNumber',
  'cardTypeName',
  'cardExpiryDate',
  'nameOnCard',
  'approvalCode',
  'tranRef',
  'userRef1',
  'userRef2',
  'userRef3',
  'userRef4',
  'userRef5',
  'description',
  'dateTime',
] as const;

/** AYA's `dateTime` format, e.g. `2026-10-07 10:00:00`. */
const DATE_TIME = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;

/**
 * The fields a verified payload must carry, and the format of each. `tranId` is required only for
 * a successful payment (`statusCode` `00`).
 */
const REQUIRED_FORMATS: readonly (readonly [(typeof PAYLOAD_FIELDS)[number], RegExp])[] = [
  ['merchOrderId', /^[^:]+$/],
  ['amount', /^\d+(\.\d+)?$/],
  ['currencyCode', new RegExp(`^${CURRENCY_MMK}$`)],
  ['statusCode', /^\d{2}$/],
];

const COLON_MESSAGE = (field: string): string => `The ${field} field must not contain ":".`;

/**
 * The AYA Payment Gateway (APG): one hosted checkout for AYA Pay, other wallets and cards, with
 * channel listing, status enquiry and verified callbacks.
 */
export class AyaPay {
  /** The configuration in use. */
  readonly config: AyaPayConfig;
  private readonly transport: Transport;

  constructor(config: AyaPayConfig | AyaPayConfigOptions, options: GatewayOptions = {}) {
    this.config = config instanceof AyaPayConfig ? config : new AyaPayConfig(config);
    this.transport = new Transport(httpClientFrom(options, this.config.timeoutSeconds));
  }

  /** A gateway configured from the `AYA_PAY_*` environment variables. */
  static fromEnv(env: EnvSource = defaultEnv(), options: GatewayOptions = {}): AyaPay {
    return new AyaPay(AyaPayConfig.fromEnv(env), options);
  }

  /** Checks the order against AYA's documented rules; throws an `InvalidPaymentDataError`. */
  static validate(data: AyaPayPaymentData): void {
    const userRefs: unknown = data.userRefs;
    new Validator()
      .required('orderId', data.orderId)
      .length('orderId', data.orderId, 6, 40)
      .amount('amount', data.amount, {
        gateway: 'AYA Payment Gateway',
        maxDecimals: 0,
        undocumentedDecimals: true,
      })
      .required('channel', data.channel)
      .when(
        !METHODS.includes(data.method),
        'method',
        'The method field must be one of WEB, QR or NOTI.',
      )
      .string('returnUrl', data.returnUrl)
      .url('returnUrl', data.returnUrl)
      .when(
        userRefs !== undefined &&
          (!Array.isArray(userRefs) || userRefs.some((ref) => typeof ref !== 'string')),
        'userRefs',
        'The userRefs field must be a list of strings.',
      )
      .when(
        Array.isArray(userRefs) && userRefs.length > 5,
        'userRefs',
        'The userRefs field must not have more than 5 items.',
      )
      .when(hasColon(data.orderId), 'orderId', COLON_MESSAGE('orderId'))
      .string('description', data.description)
      .when(hasColon(data.description), 'description', COLON_MESSAGE('description'))
      .when(
        Array.isArray(userRefs) && userRefs.some((ref) => hasColon(ref)),
        'userRefs',
        COLON_MESSAGE('userRefs'),
      )
      .validate();
  }

  /** Lists the payment channels enabled for your merchant account. */
  async services(options: RequestOptions = {}): Promise<AyaPayService[]> {
    const timestamp = unixTime();
    const body = await this.post(
      'services',
      {
        appKey: this.config.appKey,
        timestamp,
        checkSum: this.checksum([this.config.appKey, this.config.appSecret, String(timestamp)]),
      },
      options.signal,
    );

    const list = Array.isArray(body.data) ? body.data : [];
    const services: AyaPayService[] = [];
    for (const entry of list) {
      if (!isLosslessObject(entry) || get(entry, 'key') === '') {
        continue;
      }
      const methods: AyaPayMethod[] = [];
      const unknownMethods: string[] = [];
      for (const method of Array.isArray(entry.methods) ? entry.methods : []) {
        const name = scalarString(method);
        if (name === undefined) {
          continue;
        }
        if (METHODS.includes(name)) {
          methods.push(name as AyaPayMethod);
        } else {
          unknownMethods.push(name);
        }
      }
      services.push(
        new AyaPayService({
          name: get(entry, 'name') || get(entry, 'key'),
          key: get(entry, 'key'),
          imageUrl: optional(entry, 'image_url'),
          methods,
          unknownMethods,
        }),
      );
    }
    return services;
  }

  /**
   * Signs the order. The customer's browser must POST the returned form to AYA's hosted checkout;
   * `toHtml()` renders a page that does it. Makes no network call.
   */
  initiate(data: AyaPayPaymentData): FormPayment {
    AyaPay.validate(data);

    const refs = [...(data.userRefs ?? []), '', '', '', '', ''].slice(0, 5);
    const fields: FormField[] = [
      { name: 'merchOrderId', value: data.orderId },
      { name: 'amount', value: String(toAmount(data.amount)) },
      { name: 'appKey', value: this.config.appKey },
      { name: 'timestamp', value: String(unixTime()) },
      { name: 'userRef1', value: refs[0] as string },
      { name: 'userRef2', value: refs[1] as string },
      { name: 'userRef3', value: refs[2] as string },
      { name: 'userRef4', value: refs[3] as string },
      { name: 'userRef5', value: refs[4] as string },
      { name: 'description', value: data.description ?? '' },
      { name: 'currencyCode', value: CURRENCY_MMK },
      { name: 'channel', value: data.channel },
      { name: 'method', value: data.method },
      { name: 'overrideFrontendRedirectUrl', value: data.returnUrl ?? '' },
    ];
    fields.push({ name: 'checkSum', value: this.checksum(fields.map((field) => field.value)) });

    return new FormPayment({
      orderId: data.orderId,
      action: `${this.config.baseUrl}/v1/payment/request`,
      fields,
      enctype: 'multipart/form-data',
    });
  }

  /** Asks AYA for the current state of an order (enquiry). */
  async status(orderId: string, options: RequestOptions = {}): Promise<PaymentStatusResult> {
    const timestamp = unixTime();
    const body = await this.post(
      'enquiry',
      {
        merchOrderId: orderId,
        appKey: this.config.appKey,
        timestamp,
        checkSum: this.checksum([orderId, String(timestamp), this.config.appKey]),
      },
      options.signal,
    );

    const payload = this.verifiedPayload(object(body, 'data') ?? {}, 'enquiry response');
    const statusCode = get(payload, 'statusCode');
    return new PaymentStatusResult({
      orderId: get(payload, 'merchOrderId'),
      status: resolveStatus(STATUSES, statusCode),
      gatewayStatus: statusCode,
      gatewayReference: tranId(payload),
      amount: optional(payload, 'amount'),
      raw: toPlainObject(payload),
    });
  }

  /** Verifies AYA's backend callback. */
  handleCallback(request: CallbackRequest): PaymentCallback {
    return toCallback(this.verifiedPayload(losslessInput(request), 'callback'));
  }

  /**
   * Verifies the signed query string AYA adds when it sends the customer back to your return URL.
   * Use it to show the right page; fulfill orders from the backend callback.
   */
  verifyRedirect(request: CallbackRequest): PaymentCallback {
    return toCallback(this.verifiedPayload(losslessQueryInput(request), 'redirect'));
  }

  /**
   * Decodes a `payload` + `checkSum` pair and returns the payload if the checksum matches and the
   * payload is well formed. Undecodable input, a nested value, a `payload` or `checkSum` that is not
   * a string and a wrong checksum fail with "AYA Pay {context} checksum verification failed."; a
   * correctly signed payload with bad values fails with "AYA Pay {context} payload is malformed.".
   */
  private verifiedPayload(input: LosslessObject, context: string): LosslessObject {
    const fail = (reason: string): SignatureVerificationError =>
      new SignatureVerificationError(`AYA Pay ${context} ${reason}`, toPlainObject(input));

    const encoded = input.payload;
    const checkSum = input.checkSum;
    // Base64 never contains spaces: a space is a `+` that an unencoded query string turned into one.
    const json =
      typeof encoded === 'string' && typeof checkSum === 'string'
        ? decodeBase64(encoded.replace(/ /g, '+'))
        : undefined;
    const payload = json === undefined ? undefined : parseJsonObject(json);
    if (payload === undefined) {
      throw fail('checksum verification failed.');
    }

    const values: string[] = [];
    for (const field of PAYLOAD_FIELDS) {
      const key = currencyKey(payload, field);
      if (Object.prototype.hasOwnProperty.call(payload, key)) {
        // A nested value is never signed, so a payload carrying one is rejected.
        if (isNested(payload[key])) {
          throw fail('checksum verification failed.');
        }
        values.push(scalarString(payload[key]) ?? '');
      }
    }

    if (!safeEqual(this.checksum(values), (checkSum as string).toLowerCase())) {
      throw fail('checksum verification failed.');
    }

    if (!wellFormed(payload)) {
      throw fail('payload is malformed.');
    }
    return payload;
  }

  private checksum(parts: readonly string[]): string {
    return hmacSha256Hex(this.config.appSecret, parts.join(':'));
  }

  private async post(
    endpoint: string,
    data: Record<string, unknown>,
    signal: AbortSignal | undefined,
  ): Promise<LosslessObject> {
    const response = await this.transport.postJson(
      `${this.config.baseUrl}/v1/payment/${endpoint}`,
      data,
      {},
      signal,
    );
    const body = response.json();
    const status = get(body, 'status');
    if (!response.successful() || status !== '00') {
      const message = optional(body, 'message');
      throw new ApiError(
        status
          ? asciiTrimEnd(`AYA Pay ${endpoint} failed: [${status}] ${message ?? ''}`)
          : `AYA Pay ${endpoint} failed with HTTP ${response.status}.`,
        {
          gatewayCode: status || undefined,
          gatewayMessage: message,
          httpStatus: response.status,
          raw: toPlainObject(body),
        },
      );
    }
    return body;
  }
}

function toCallback(payload: LosslessObject): PaymentCallback {
  const statusCode = get(payload, 'statusCode');
  return new PaymentCallback({
    orderId: get(payload, 'merchOrderId'),
    status: resolveStatus(STATUSES, statusCode),
    gatewayStatus: statusCode,
    gatewayReference: tranId(payload),
    amount: optional(payload, 'amount'),
    raw: toPlainObject(payload),
  });
}

/**
 * The checksum joins the values with ":", so a value containing ":" could move a signed boundary
 * (e.g. read a failed status out of a genuine payload's time). Only `dateTime`, the last field, may
 * hold one, and only in AYA's own format. The fields a result is read from must be present and
 * strictly formatted. `tranId` is required only for a successful payment (`statusCode` `00`); a
 * failed, rejected or pending payload may leave it out.
 */
function wellFormed(payload: LosslessObject): boolean {
  return (
    (get(payload, 'statusCode') !== '00' || /^[^:]+$/.test(get(payload, 'tranId'))) &&
    PAYLOAD_FIELDS.every((field) => {
      const value = scalarString(payload[currencyKey(payload, field)]) ?? '';
      return field === 'dateTime' ? value === '' || DATE_TIME.test(value) : !value.includes(':');
    }) &&
    REQUIRED_FORMATS.every(([field, format]) => {
      const value = scalarString(payload[currencyKey(payload, field)]);
      return value !== undefined && format.test(value);
    })
  );
}

/** AYA's transaction id, or `undefined` when the payload has none (an empty `tranId` included). */
function tranId(payload: LosslessObject): string | undefined {
  return optional(payload, 'tranId') || undefined;
}

/** The key the payload uses for `field`: AYA spells `currencyCode` as `currenyCode`. */
function currencyKey(payload: LosslessObject, field: string): string {
  return field === 'currencyCode' && 'currenyCode' in payload ? 'currenyCode' : field;
}

function hasColon(value: unknown): boolean {
  return typeof value === 'string' && value.includes(':');
}

function unixTime(): number {
  return Math.floor(Date.now() / 1000);
}
