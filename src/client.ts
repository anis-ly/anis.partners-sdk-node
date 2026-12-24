import type { ClientOptions } from './client-options.js';
import { validateClientOptions } from './client-options.js';
import { canonicalUuid } from './internal/uuid.js';
import { safeLog } from './internal/safe-telemetry.js';
import type { RequestSigner } from './signing/p256-signer.js';
import type { KeyDocumentCache, SigningKeyLogger } from './verification/http-signing-key-source.js';
import { HttpSigningKeySource } from './verification/http-signing-key-source.js';
import type { PartnerLogger } from './observability/logger.js';
import { PartnerTransport } from './operations/partner-transport.js';
import {
  AccessOperations,
  CatalogueOperations,
  DiagnosticsOperations,
  MeterChargeOperations,
  DirectRechargeProductOperations,
  DirectRechargeOperations,
  OperatorExchangeOperations,
  WebhookEndpointOperations,
  WebhookEventOperations,
  OrderOperations,
  OwnedCardOperations,
  ProfileOperations,
  WalletOperations,
} from './operations/operations.js';

/** Dependencies used to create a client that signs every request and verifies every signed answer. */
export interface AnisPartnersClientCreateOptions {
  /** Validated authority and request settings. */
  options: ClientOptions;
  /** Partner key custody; signatures must be 64-byte P-256 P1363. */
  signer: RequestSigner;
  /** Injectable fetch for proxies and in-memory API doubles. */
  fetch?: typeof globalThis.fetch | undefined;
  /** Shared key-document cache for short-lived/serverless hosts. */
  keyCache?: KeyDocumentCache | undefined;
  /** Optional structured partner log sink. */
  logger?: Partial<PartnerLogger> | undefined;
}

/**
 * Node client whose requests are all signed, and whose answers on the routes Anis signs are verified in full before
 * parsing.
 *
 * @remarks Orders, card reveals, enrollment and the signature self-test are signed; profile, wallet, catalogue and
 * owned-card reads are information reads that Anis answers unsigned, so they are parsed as received over HTTPS.
 */
export class AnisPartnersClient {
  /** Suspends application access and revokes its keys. */
  readonly access: AccessOperations;
  /** Reads identity and live scopes. */
  readonly profile: ProfileOperations;
  /** Lists wallets available to this application. */
  readonly wallets: WalletOperations;
  /** Reads wallet-priced catalogue entries. */
  readonly catalogue: CatalogueOperations;
  /** Creates and resumes caller-keyed orders. */
  readonly orders: OrderOperations;
  /** Reads owned cards and reveals credentials. */
  readonly ownedCards: OwnedCardOperations;
  /** Runs the side-effect-free signature check. */
  readonly diagnostics: DiagnosticsOperations;

  /** Reads packages and manages caller-keyed meter charges. */
  readonly meterCharges: MeterChargeOperations;
  /** Reads direct recharge products, locations and quotes. */
  readonly directRechargeProducts: DirectRechargeProductOperations;
  /** Creates, recovers and corrects direct recharges. */
  readonly directRecharges: DirectRechargeOperations;
  /** For a company that operates a transfer for Anis: its exchanges and refund requests. */
  readonly operatorExchanges: OperatorExchangeOperations;
  /** Manages the application's webhook endpoint. */
  readonly webhookEndpoint: WebhookEndpointOperations;
  /** Reads delivery state and requests explicit redelivery. */
  readonly webhookEvents: WebhookEventOperations;

  private constructor(transport: PartnerTransport) {
    this.access = new AccessOperations(transport);
    this.profile = new ProfileOperations(transport);
    this.wallets = new WalletOperations(transport);
    this.catalogue = new CatalogueOperations(transport);
    this.orders = new OrderOperations(transport);
    this.meterCharges = new MeterChargeOperations(transport);
    this.directRechargeProducts = new DirectRechargeProductOperations(transport);
    this.directRecharges = new DirectRechargeOperations(transport);
    this.operatorExchanges = new OperatorExchangeOperations(transport);
    this.webhookEndpoint = new WebhookEndpointOperations(transport);
    this.webhookEvents = new WebhookEventOperations(transport);
    this.ownedCards = new OwnedCardOperations(transport);
    this.diagnostics = new DiagnosticsOperations(transport);
  }

  /** Builds the grouped API client and its unsigned public key-document source. */
  static create(input: AnisPartnersClientCreateOptions): AnisPartnersClient {
    const options = validateClientOptions(input.options);
    const signer: unknown = (input as { signer?: unknown }).signer;
    if (typeof signer !== 'object' || signer === null || !('sign' in signer) || typeof signer.sign !== 'function')
      throw new TypeError('A request signer with a sign method is required.');
    if (!('keyId' in signer) || typeof signer.keyId !== 'string')
      throw new TypeError('The request signer needs a key id.');
    canonicalUuid(signer.keyId, 'signer.keyId');
    const fetcher = input.fetch ?? globalThis.fetch;
    const logger = input.logger;
    const keyLogger: SigningKeyLogger | undefined =
      logger === undefined
        ? undefined
        : {
            debug(message, fields) {
              safeLog(logger, 'debug', message, fields);
            },
            info(message, fields) {
              safeLog(logger, 'info', message, { ...fields, eventId: 1005 });
            },
            warn(message, fields) {
              safeLog(logger, 'warn', message, fields);
            },
          };
    const keySource = new HttpSigningKeySource({
      authority: options.authority,
      cacheSeconds: options.signingKeyCacheSeconds,
      fetch: fetcher,
      ...(input.keyCache === undefined ? {} : { documentCache: input.keyCache }),
      ...(keyLogger === undefined ? {} : { logger: keyLogger }),
    });
    const transport = new PartnerTransport({
      ...options,
      signer: input.signer,
      fetcher,
      keySource,
      ...(logger === undefined ? {} : { logger }),
    });
    return new AnisPartnersClient(transport);
  }
}
