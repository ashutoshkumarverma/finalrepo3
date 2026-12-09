import type { AppDatabase } from '../db/database.ts';
import type { AppConfig } from '../config/env.ts';
import { generatePublicId, isValidImei } from '../utils/crypto.ts';
import { ApiError } from '../utils/http.ts';
import { AuditService } from './audit.service.ts';
import { SettingsService } from './settings.service.ts';
import { StorageService } from './storage.service.ts';
import { GeminiImeiOcrExtractor, type IImeiOcrExtractor } from './ocr.service.ts';

export const IMEI_FORMAT_DISCLAIMER =
  'Format and Luhn checksum validation confirms syntax only — it does NOT certify that the device is genuine, clean on stolen/blacklist registries, or legally owned.';

export const EXPECTED_PRICE_DISCLAIMER =
  'Seller expected selling price is indicative only and is NOT the final confirmed purchase price. Final pricing is determined after physical inspection and verification.';

export const PHASE5_PHOTO_CATEGORIES = [
  'FRONT',
  'BACK',
  'LEFT_SIDE',
  'RIGHT_SIDE',
  'SCREEN_CONDITION',
  'IMEI',
  'IMEI_STICKER',
  'BOX_LABEL',
  'BOX',
  'BILL',
  'OTHER_DEFECTS',
  'DEFECT',
  'OTHER',
] as const;

export type DeviceImageCategory = (typeof PHASE5_PHOTO_CATEGORIES)[number];

export interface ComponentChecksInput {
  frontCamera?: boolean;
  rearCamera?: boolean;
  speaker?: boolean;
  microphone?: boolean;
  chargingPort?: boolean;
  network?: boolean;
  wifi?: boolean;
  bluetooth?: boolean;
  buttons?: boolean;
  fingerprint?: boolean;
  faceId?: boolean | null;
}

export interface RegisterDeviceInput {
  brandPublicId: string;
  modelPublicId: string;
  variantPublicId: string;
  imei1: string;
  imei2?: string;
  serialNumber?: string;
  networkCompatibility?: string;
  purchaseDate?: string;
  originalPurchasePricePaise?: number;
  originalInvoiceFileId?: string;
  expectedPricePaise?: number;
  ocrExtractedImei1?: string;
  ocrExtractedImei2?: string;
  ocrConfirmedBySeller?: boolean;
  submissionSource?: 'SINGLE_SUBMISSION' | 'MULTI_DEVICE' | 'BULK_UPLOAD';
  declaredConditionGrade: 'A_MINT' | 'B_GOOD' | 'C_FAIR' | 'D_DAMAGED';
  ownershipDeclaration: boolean;
  boxAvailable?: boolean;
  billAvailable?: boolean;
  chargerAvailable?: boolean;
  condition: {
    screenCondition?: 'FLAWLESS' | 'MINOR_SCRATCHES' | 'CRACKED' | 'DEAD_DISPLAY';
    bodyCondition?: 'FLAWLESS' | 'MINOR_DENTS' | 'HEAVY_WEAR' | 'BENT_BROKEN';
    displayCondition?: 'ORIGINAL' | 'REPLACED' | 'SCRATCHED' | 'BROKEN' | 'NOT_WORKING';
    touchCondition?: 'WORKING' | 'PARTIALLY_WORKING' | 'NOT_WORKING';
    batteryCondition?: 'GOOD' | 'AVERAGE' | 'POOR';
    batteryHealthPct?: number;
    bodyGrade?: 'EXCELLENT' | 'GOOD' | 'AVERAGE' | 'DAMAGED';
    backGlassCondition?: 'EXCELLENT' | 'GOOD' | 'SCRATCHED' | 'CRACKED' | 'NOT_APPLICABLE';
    componentChecks?: ComponentChecksInput;
    waterDamage?: boolean;
    repairHistory?: string;
    additionalRemarks?: string;
    powerOn: boolean;
    icloudFrpClear: boolean;
    functionalIssues?: string[];
  };
}

function mapDisplayToLegacyScreen(
  displayCondition?: string,
  screenCondition?: 'FLAWLESS' | 'MINOR_SCRATCHES' | 'CRACKED' | 'DEAD_DISPLAY'
): 'FLAWLESS' | 'MINOR_SCRATCHES' | 'CRACKED' | 'DEAD_DISPLAY' {
  if (screenCondition) return screenCondition;
  switch (displayCondition) {
    case 'ORIGINAL':
      return 'FLAWLESS';
    case 'SCRATCHED':
    case 'REPLACED':
      return 'MINOR_SCRATCHES';
    case 'BROKEN':
      return 'CRACKED';
    case 'NOT_WORKING':
      return 'DEAD_DISPLAY';
    default:
      return 'FLAWLESS';
  }
}

function mapBodyGradeToLegacyBody(
  bodyGrade?: string,
  bodyCondition?: 'FLAWLESS' | 'MINOR_DENTS' | 'HEAVY_WEAR' | 'BENT_BROKEN'
): 'FLAWLESS' | 'MINOR_DENTS' | 'HEAVY_WEAR' | 'BENT_BROKEN' {
  if (bodyCondition) return bodyCondition;
  switch (bodyGrade) {
    case 'EXCELLENT':
      return 'FLAWLESS';
    case 'GOOD':
      return 'MINOR_DENTS';
    case 'AVERAGE':
      return 'HEAVY_WEAR';
    case 'DAMAGED':
      return 'BENT_BROKEN';
    default:
      return 'FLAWLESS';
  }
}

function deriveLegacyFunctionalIssues(cond: RegisterDeviceInput['condition']): string[] {
  const issues = new Set<string>(cond.functionalIssues || []);
  const c = cond.componentChecks;
  if (c) {
    if (c.frontCamera === false || c.rearCamera === false) issues.add('CAMERA');
    if (c.network === false || c.wifi === false || c.bluetooth === false) issues.add('NETWORK');
    if (c.speaker === false || c.microphone === false) issues.add('SPEAKER');
    if (c.fingerprint === false || c.faceId === false) issues.add('BIOMETRIC');
    if (c.chargingPort === false) issues.add('CHARGING_PORT');
    if (c.buttons === false) issues.add('BUTTONS');
  }
  if (cond.waterDamage) issues.add('WATER_DAMAGE');
  if (cond.touchCondition && cond.touchCondition !== 'WORKING') issues.add('TOUCH_ISSUE');
  return Array.from(issues);
}

const CATEGORY_LABELS: Record<string, string> = {
  FRONT: 'Front',
  BACK: 'Back',
  LEFT_SIDE: 'Left side',
  RIGHT_SIDE: 'Right side',
  SCREEN_CONDITION: 'Screen condition',
  IMEI: 'IMEI',
  IMEI_STICKER: 'IMEI sticker',
  BOX_LABEL: 'Box label',
  BOX: 'Box',
  BILL: 'Invoice / Bill',
  OTHER_DEFECTS: 'Other defects',
  DEFECT: 'Defect close-up',
  OTHER: 'Other',
};

export function normalizePhotoCategoryForRequirement(imageType: string): string {
  if (imageType === 'IMEI_STICKER') return 'IMEI';
  if (imageType === 'BOX') return 'BOX_LABEL';
  if (imageType === 'DEFECT') return 'OTHER_DEFECTS';
  return imageType;
}

export class DeviceService {
  private readonly db: AppDatabase;
  private readonly config: AppConfig;
  private readonly audit: AuditService;
  private readonly settings: SettingsService;
  private readonly storage: StorageService;
  private readonly ocrExtractor: IImeiOcrExtractor;

  constructor(db: AppDatabase, config: AppConfig, ocrExtractor?: IImeiOcrExtractor) {
    this.db = db;
    this.config = config;
    this.audit = new AuditService(db);
    this.settings = new SettingsService(db);
    this.storage = new StorageService(db, config);
    this.ocrExtractor = ocrExtractor ?? new GeminiImeiOcrExtractor();
  }

  listBrands(q?: string) {
    const clean = q?.trim();
    if (clean) {
      const like = `%${clean}%`;
      return this.db
        .prepare(
          `SELECT public_id AS publicId, name, slug, sort_order AS sortOrder
           FROM brands
           WHERE is_active = 1 AND (name LIKE ? OR slug LIKE ?)
           ORDER BY sort_order ASC, name ASC`
        )
        .all(like, like);
    }
    return this.db
      .prepare('SELECT public_id AS publicId, name, slug, sort_order AS sortOrder FROM brands WHERE is_active = 1 ORDER BY sort_order ASC, name ASC')
      .all();
  }

  listModelsByBrand(brandPublicId: string, q?: string) {
    const clean = q?.trim();
    if (clean) {
      const like = `%${clean}%`;
      return this.db
        .prepare(`
          SELECT dm.public_id AS publicId, dm.model_name AS modelName, dm.model_code AS modelCode,
                 dm.release_year AS releaseYear, dm.is_5g AS is5g
          FROM device_models dm
          JOIN brands b ON b.id = dm.brand_id
          WHERE b.public_id = ? AND dm.is_active = 1
            AND (dm.model_name LIKE ? OR COALESCE(dm.model_code, '') LIKE ?)
          ORDER BY dm.release_year DESC, dm.model_name ASC
        `)
        .all(brandPublicId, like, like);
    }
    return this.db
      .prepare(`
        SELECT dm.public_id AS publicId, dm.model_name AS modelName, dm.model_code AS modelCode,
               dm.release_year AS releaseYear, dm.is_5g AS is5g
        FROM device_models dm
        JOIN brands b ON b.id = dm.brand_id
        WHERE b.public_id = ? AND dm.is_active = 1
        ORDER BY dm.release_year DESC, dm.model_name ASC
      `)
      .all(brandPublicId);
  }

  listVariantsByModel(modelPublicId: string, q?: string) {
    const clean = q?.trim();
    if (clean) {
      const like = `%${clean}%`;
      return this.db
        .prepare(`
          SELECT dv.public_id AS publicId, dv.ram_gb AS ramGb, dv.storage_gb AS storageGb,
                 dv.color, dv.base_procurement_price_paise AS baseProcurementPricePaise
          FROM device_variants dv
          JOIN device_models dm ON dm.id = dv.model_id
          WHERE dm.public_id = ? AND dv.is_active = 1
            AND (CAST(dv.ram_gb AS TEXT) LIKE ? OR CAST(dv.storage_gb AS TEXT) LIKE ? OR COALESCE(dv.color, '') LIKE ?)
          ORDER BY dv.storage_gb ASC
        `)
        .all(modelPublicId, like, like, like);
    }
    return this.db
      .prepare(`
        SELECT dv.public_id AS publicId, dv.ram_gb AS ramGb, dv.storage_gb AS storageGb,
               dv.color, dv.base_procurement_price_paise AS baseProcurementPricePaise
        FROM device_variants dv
        JOIN device_models dm ON dm.id = dv.model_id
        WHERE dm.public_id = ? AND dv.is_active = 1
        ORDER BY dv.storage_gb ASC
      `)
      .all(modelPublicId);
  }

  searchCatalog(query: string) {
    const clean = query.trim();
    if (!clean) {
      return [];
    }
    const like = `%${clean}%`;
    return this.db
      .prepare(`
        SELECT b.public_id AS brandPublicId, b.name AS brandName,
               dm.public_id AS modelPublicId, dm.model_name AS modelName,
               dm.model_code AS modelCode, dm.release_year AS releaseYear, dm.is_5g AS is5g,
               dv.public_id AS variantPublicId, dv.ram_gb AS ramGb, dv.storage_gb AS storageGb,
               dv.color, dv.base_procurement_price_paise AS baseProcurementPricePaise
        FROM device_variants dv
        JOIN device_models dm ON dm.id = dv.model_id
        JOIN brands b ON b.id = dm.brand_id
        WHERE b.is_active = 1 AND dm.is_active = 1 AND dv.is_active = 1
          AND (
            b.name LIKE ? OR dm.model_name LIKE ? OR COALESCE(dm.model_code, '') LIKE ?
            OR (b.name || ' ' || dm.model_name) LIKE ? OR COALESCE(dv.color, '') LIKE ?
          )
        ORDER BY b.sort_order ASC, dm.release_year DESC, dm.model_name ASC, dv.storage_gb ASC
        LIMIT 40
      `)
      .all(like, like, like, like, like);
  }

  getPhotoRequirements() {
    const requiredCategories = this.settings.getJson<string[]>('devices.required_photo_categories', [
      'FRONT',
      'BACK',
      'LEFT_SIDE',
      'RIGHT_SIDE',
      'SCREEN_CONDITION',
      'IMEI',
    ]);
    const optionalCategories = this.settings.getJson<string[]>('devices.optional_photo_categories', [
      'BOX_LABEL',
      'OTHER_DEFECTS',
    ]);
    const enforceOnSubmit = this.settings.getBoolean('devices.enforce_required_photos_on_submit', false);

    return {
      enforceOnSubmit,
      requiredCategories: requiredCategories.map((code) => ({
        code,
        label: CATEGORY_LABELS[code] || code,
        required: true,
      })),
      optionalCategories: optionalCategories.map((code) => ({
        code,
        label: CATEGORY_LABELS[code] || code,
        required: false,
      })),
      allCategories: [
        ...requiredCategories.map((code) => ({ code, label: CATEGORY_LABELS[code] || code, required: true })),
        ...optionalCategories.map((code) => ({ code, label: CATEGORY_LABELS[code] || code, required: false })),
      ],
    };
  }

  isOcrConfigured(): boolean {
    return this.ocrExtractor.isConfigured();
  }

  async extractImeiWithOcr(userId: number, sellerId: number, buffer: Buffer, mimeType: string) {
    const result = await this.ocrExtractor.extractFromImage({ buffer, mimeType });
    this.audit.record({
      actorUserId: userId,
      actorType: 'SELLER',
      action: 'DEVICE_IMEI_OCR_ASSISTED',
      entityType: 'seller_profiles',
      entityId: String(sellerId),
      after: {
        provider: result.provider,
        confidence: result.confidence,
        imei1Found: Boolean(result.imei1),
        imei2Found: Boolean(result.imei2),
      },
    });
    return result;
  }

  checkImeiAvailability(imei1: string, imei2?: string) {
    const clean1 = imei1.trim();
    const clean2 = imei2?.trim() || undefined;
    const imei1FormatValid = isValidImei(clean1);
    const imei2FormatValid = clean2 ? isValidImei(clean2) : null;
    const slotsIdentical = Boolean(clean2 && clean1 === clean2);

    const dup = this.db
      .prepare(`
        SELECT di.imei_1 AS imei1, di.imei_2 AS imei2, d.public_id AS devicePublicId
        FROM device_imeis di
        JOIN devices d ON d.id = di.device_id
        WHERE di.is_active_lock = 1 AND d.deleted_at IS NULL
          AND (di.imei_1 = ? OR di.imei_2 = ? OR (? IS NOT NULL AND (di.imei_1 = ? OR di.imei_2 = ?)))
        LIMIT 1
      `)
      .get(clean1, clean1, clean2 ?? null, clean2 ?? null, clean2 ?? null) as
      | { imei1: string; imei2: string | null; devicePublicId: string }
      | undefined;

    return {
      imei1: clean1,
      imei2: clean2 ?? null,
      imei1FormatValid,
      imei2FormatValid,
      slotsIdentical,
      duplicateDetected: Boolean(dup),
      availableForSubmission: imei1FormatValid && (imei2FormatValid !== false) && !slotsIdentical && !dup,
      disclaimer: IMEI_FORMAT_DISCLAIMER,
    };
  }

  private recordDuplicateImeiAlert(params: {
    imeiNumber: string;
    sellerId: number;
    userId: number;
    existingDeviceId: number;
    source: 'SINGLE_SUBMISSION' | 'MULTI_DEVICE' | 'BULK_UPLOAD';
  }) {
    const alertPublicId = generatePublicId('dpa');
    this.db
      .prepare(`
        INSERT INTO duplicate_imei_alerts (
          public_id, imei_number, attempted_seller_id, attempted_user_id, existing_device_id, source, status
        ) VALUES (?, ?, ?, ?, ?, ?, 'OPEN')
      `)
      .run(
        alertPublicId,
        params.imeiNumber,
        params.sellerId,
        params.userId,
        params.existingDeviceId,
        params.source
      );

    // Notify admins of duplicate IMEI alert
    const admins = this.db
      .prepare("SELECT u.id FROM admin_users au JOIN users u ON u.id = au.user_id WHERE au.is_active = 1 AND u.account_status = 'ACTIVE'")
      .all() as Array<{ id: number }>;
    for (const adm of admins) {
      this.db
        .prepare(`
          INSERT INTO notifications (public_id, user_id, channel, category, title, body, reference_type, reference_id)
          VALUES (?, ?, 'IN_APP', 'SECURITY_ALERT', ?, ?, 'duplicate_imei_alerts', ?)
        `)
        .run(
          generatePublicId('ntf'),
          adm.id,
          'Duplicate IMEI Attempt Detected',
          `IMEI ending in ${params.imeiNumber.slice(-4)} was submitted again via ${params.source.replaceAll('_', ' ')}.`,
          alertPublicId
        );
    }
    return alertPublicId;
  }

  registerDevice(userId: number, sellerId: number, input: RegisterDeviceInput) {
    if (!input.ownershipDeclaration) {
      throw new ApiError(400, 'OWNERSHIP_DECLARATION_REQUIRED', 'Seller must declare lawful ownership of the device');
    }

    const imei1 = input.imei1.trim();
    const imei2 = input.imei2?.trim() || undefined;

    if (!isValidImei(imei1)) {
      throw new ApiError(400, 'INVALID_IMEI_1', 'IMEI 1 must be a valid 15-digit Luhn-verified IMEI');
    }
    if (imei2) {
      if (!isValidImei(imei2)) {
        throw new ApiError(400, 'INVALID_IMEI_2', 'IMEI 2 must be a valid 15-digit Luhn-verified IMEI');
      }
      if (imei1 === imei2) {
        throw new ApiError(400, 'DUPLICATE_IMEI_SLOTS', 'IMEI 1 and IMEI 2 cannot be identical');
      }
    }

    if ((input.ocrExtractedImei1 || input.ocrExtractedImei2) && input.ocrConfirmedBySeller !== true) {
      throw new ApiError(
        400,
        'OCR_CONFIRMATION_REQUIRED',
        'OCR-extracted IMEI digits must be explicitly confirmed by the seller before device submission'
      );
    }

    const brand = this.db.prepare('SELECT id FROM brands WHERE public_id = ? AND is_active = 1').get(input.brandPublicId) as
      | { id: number }
      | undefined;
    if (!brand) {
      throw new ApiError(404, 'BRAND_NOT_FOUND', 'Device brand not found');
    }

    const model = this.db
      .prepare('SELECT id FROM device_models WHERE public_id = ? AND brand_id = ? AND is_active = 1')
      .get(input.modelPublicId, brand.id) as { id: number } | undefined;
    if (!model) {
      throw new ApiError(404, 'MODEL_NOT_FOUND', 'Device model not found for the selected brand');
    }

    const variant = this.db
      .prepare('SELECT id, base_procurement_price_paise FROM device_variants WHERE public_id = ? AND model_id = ? AND is_active = 1')
      .get(input.variantPublicId, model.id) as { id: number; base_procurement_price_paise: number } | undefined;
    if (!variant) {
      throw new ApiError(404, 'VARIANT_NOT_FOUND', 'Device variant not found for the selected model');
    }

    let invoiceFileId: number | null = null;
    if (input.originalInvoiceFileId) {
      const invFile = this.db
        .prepare('SELECT id, owner_user_id FROM stored_files WHERE public_id = ? AND deleted_at IS NULL')
        .get(input.originalInvoiceFileId) as { id: number; owner_user_id: number } | undefined;
      if (!invFile || invFile.owner_user_id !== userId) {
        throw new ApiError(404, 'INVOICE_FILE_NOT_FOUND', 'Uploaded invoice file not found for seller');
      }
      invoiceFileId = invFile.id;
    }

    // Check active duplicate IMEI across imei_1 or imei_2
    const dupImei = this.db
      .prepare(`
        SELECT di.id, d.id AS deviceId, d.public_id AS devicePublicId, di.imei_1 AS existingImei1, di.imei_2 AS existingImei2
        FROM device_imeis di
        JOIN devices d ON d.id = di.device_id
        WHERE di.is_active_lock = 1 AND d.deleted_at IS NULL
          AND (di.imei_1 = ? OR di.imei_2 = ? OR (? IS NOT NULL AND (di.imei_1 = ? OR di.imei_2 = ?)))
      `)
      .get(imei1, imei1, imei2 ?? null, imei2 ?? null, imei2 ?? null) as
      | { id: number; deviceId: number; devicePublicId: string; existingImei1: string; existingImei2: string | null }
      | undefined;

    if (dupImei) {
      const matchedImei =
        dupImei.existingImei1 === imei1 || dupImei.existingImei2 === imei1 ? imei1 : imei2 || imei1;
      const alertPublicId = this.recordDuplicateImeiAlert({
        imeiNumber: matchedImei,
        sellerId,
        userId,
        existingDeviceId: dupImei.deviceId,
        source: input.submissionSource || 'SINGLE_SUBMISSION',
      });
      throw new ApiError(409, 'DUPLICATE_IMEI', 'A device with this IMEI is already registered in active procurement', {
        alertPublicId,
      });
    }

    const legacyScreen = mapDisplayToLegacyScreen(input.condition.displayCondition, input.condition.screenCondition);
    const legacyBody = mapBodyGradeToLegacyBody(input.condition.bodyGrade, input.condition.bodyCondition);
    const legacyIssues = deriveLegacyFunctionalIssues(input.condition);

    const devicePublicId = generatePublicId('dev');
    const imeiPublicId = generatePublicId('imi');
    const condPublicId = generatePublicId('cnd');

    this.db.transaction(() => {
      const devRes = this.db
        .prepare(`
          INSERT INTO devices (
            public_id, seller_id, brand_id, model_id, variant_id,
            serial_number, network_compatibility, purchase_date,
            original_purchase_price_paise, original_invoice_file_id, expected_price_paise,
            ocr_extracted_imei1, ocr_extracted_imei2, ocr_confirmed_by_seller,
            declared_condition_grade, ownership_declaration,
            box_available, bill_available, charger_available,
            status, review_status, created_by, updated_by
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, 'DRAFT', 'PENDING_REVIEW', ?, ?)
        `)
        .run(
          devicePublicId,
          sellerId,
          brand.id,
          model.id,
          variant.id,
          input.serialNumber?.trim() || null,
          input.networkCompatibility?.trim() || '5G',
          input.purchaseDate?.trim() || null,
          input.originalPurchasePricePaise ?? null,
          invoiceFileId,
          input.expectedPricePaise ?? null,
          input.ocrExtractedImei1?.trim() || null,
          input.ocrExtractedImei2?.trim() || null,
          input.ocrConfirmedBySeller ? 1 : 0,
          input.declaredConditionGrade,
          input.boxAvailable ? 1 : 0,
          input.billAvailable ? 1 : 0,
          input.chargerAvailable ? 1 : 0,
          userId,
          userId
        );

      const deviceId = Number(devRes.lastInsertRowid);

      this.db
        .prepare(`
          INSERT INTO device_imeis (
            public_id, device_id, imei_1, imei_2, imei_slot_count, is_active_lock, created_by, updated_by
          ) VALUES (?, ?, ?, ?, ?, 1, ?, ?)
        `)
        .run(imeiPublicId, deviceId, imei1, imei2 ?? null, imei2 ? 2 : 1, userId, userId);

      this.db
        .prepare(`
          INSERT INTO device_conditions (
            public_id, device_id, screen_condition, body_condition, battery_health_pct,
            power_on, icloud_frp_clear, functional_issues_json,
            display_condition, touch_condition, battery_condition, body_grade,
            back_glass_condition, component_checks_json, water_damage, repair_history,
            additional_remarks, declared_by
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          condPublicId,
          deviceId,
          legacyScreen,
          legacyBody,
          input.condition.batteryHealthPct ?? null,
          input.condition.powerOn ? 1 : 0,
          input.condition.icloudFrpClear ? 1 : 0,
          JSON.stringify(legacyIssues),
          input.condition.displayCondition ?? null,
          input.condition.touchCondition ?? null,
          input.condition.batteryCondition ?? null,
          input.condition.bodyGrade ?? null,
          input.condition.backGlassCondition ?? null,
          JSON.stringify(input.condition.componentChecks || {}),
          input.condition.waterDamage ? 1 : 0,
          input.condition.repairHistory?.trim() || null,
          input.condition.additionalRemarks?.trim() || null,
          userId
        );

      // Log initial format/Luhn verification record (strictly syntax only — never 'CLEAN')
      this.db
        .prepare(`
          INSERT INTO device_verification_records (
            public_id, device_id, imei_number, imei_slot, verification_source,
            check_type, verification_reference, result_status, raw_summary_json,
            notes, verified_at, created_by
          ) VALUES (?, ?, ?, 1, 'INTERNAL_LUHN_VALIDATOR', 'FORMAT_LUHN', ?, 'CONFIRMED', ?, ?, datetime('now'), ?)
        `)
        .run(
          generatePublicId('imv'),
          deviceId,
          imei1,
          `LUHN-${devicePublicId}`,
          JSON.stringify({ luhnValid: true, imei2Present: Boolean(imei2) }),
          IMEI_FORMAT_DISCLAIMER,
          userId
        );

      if (input.ocrExtractedImei1 || input.ocrExtractedImei2) {
        this.db
          .prepare(`
            INSERT INTO device_verification_records (
              public_id, device_id, imei_number, imei_slot, verification_source,
              check_type, verification_reference, result_status, raw_summary_json,
              notes, verified_at, created_by
            ) VALUES (?, ?, ?, 1, 'GEMINI_OCR_SELLER_CONFIRMED', 'OCR_EXTRACTION', ?, 'CONFIRMED', ?, ?, datetime('now'), ?)
          `)
          .run(
            generatePublicId('imv'),
            deviceId,
            imei1,
            `OCR-${devicePublicId}`,
            JSON.stringify({
              ocrExtractedImei1: input.ocrExtractedImei1 || null,
              ocrExtractedImei2: input.ocrExtractedImei2 || null,
              sellerConfirmed: true,
              matchesEnteredImei1: input.ocrExtractedImei1 === imei1,
            }),
            'OCR output confirmed by seller; pending admin visual comparison and independent verification.',
            userId
          );
      }

      this.audit.record({
        actorUserId: userId,
        actorType: 'SELLER',
        action: 'DEVICE_REGISTERED',
        entityType: 'devices',
        entityId: devicePublicId,
        after: {
          imei1Suffix: imei1.slice(-4),
          grade: input.declaredConditionGrade,
          expectedPricePaise: input.expectedPricePaise ?? null,
        },
      });
    })();

    return {
      publicId: devicePublicId,
      imei1,
      imei2: imei2 ?? null,
      serialNumber: input.serialNumber?.trim() || null,
      networkCompatibility: input.networkCompatibility?.trim() || '5G',
      purchaseDate: input.purchaseDate?.trim() || null,
      declaredConditionGrade: input.declaredConditionGrade,
      estimatedBasePricePaise: variant.base_procurement_price_paise,
      expectedPricePaise: input.expectedPricePaise ?? null,
      status: 'DRAFT',
      reviewStatus: 'PENDING_REVIEW',
      imeiDisclaimer: IMEI_FORMAT_DISCLAIMER,
      priceDisclaimer: EXPECTED_PRICE_DISCLAIMER,
    };
  }

  getSellerDeviceDetail(sellerId: number, devicePublicId: string) {
    const dev = this.db
      .prepare(`
        SELECT d.id, d.public_id AS publicId, d.seller_id AS sellerId,
               b.public_id AS brandPublicId, b.name AS brandName,
               dm.public_id AS modelPublicId, dm.model_name AS modelName, dm.model_code AS modelCode,
               dv.public_id AS variantPublicId, dv.ram_gb AS ramGb, dv.storage_gb AS storageGb, dv.color,
               dv.base_procurement_price_paise AS baseProcurementPricePaise,
               di.imei_1 AS imei1, di.imei_2 AS imei2, di.is_active_lock AS isActiveLock,
               d.serial_number AS serialNumber, d.network_compatibility AS networkCompatibility,
               d.purchase_date AS purchaseDate, d.original_purchase_price_paise AS originalPurchasePricePaise,
               inv.public_id AS originalInvoiceFileId, inv.original_filename AS originalInvoiceFilename,
               d.expected_price_paise AS expectedPricePaise,
               d.ocr_extracted_imei1 AS ocrExtractedImei1, d.ocr_extracted_imei2 AS ocrExtractedImei2,
               d.ocr_confirmed_by_seller AS ocrConfirmedBySeller,
               d.declared_condition_grade AS declaredConditionGrade,
               d.box_available AS boxAvailable, d.bill_available AS billAvailable, d.charger_available AS chargerAvailable,
               d.status, d.review_status AS reviewStatus, d.review_remarks AS reviewRemarks,
               d.is_suspicious AS isSuspicious, d.suspicious_reason AS suspiciousReason,
               d.created_at AS createdAt, d.updated_at AS updatedAt
        FROM devices d
        JOIN brands b ON b.id = d.brand_id
        JOIN device_models dm ON dm.id = d.model_id
        JOIN device_variants dv ON dv.id = d.variant_id
        JOIN device_imeis di ON di.device_id = d.id
        LEFT JOIN stored_files inv ON inv.id = d.original_invoice_file_id
        WHERE d.public_id = ? AND d.seller_id = ? AND d.deleted_at IS NULL
      `)
      .get(devicePublicId, sellerId) as Record<string, unknown> | undefined;

    if (!dev) {
      throw new ApiError(404, 'DEVICE_NOT_FOUND', 'Device not found for this seller');
    }

    const deviceId = Number(dev.id);
    const condition = this.db
      .prepare(`
        SELECT screen_condition AS screenCondition, body_condition AS bodyCondition,
               battery_health_pct AS batteryHealthPct, power_on AS powerOn,
               icloud_frp_clear AS icloudFrpClear, functional_issues_json AS functionalIssuesJson,
               display_condition AS displayCondition, touch_condition AS touchCondition,
               battery_condition AS batteryCondition, body_grade AS bodyGrade,
               back_glass_condition AS backGlassCondition, component_checks_json AS componentChecksJson,
               water_damage AS waterDamage, repair_history AS repairHistory,
               additional_remarks AS additionalRemarks
        FROM device_conditions
        WHERE device_id = ?
      `)
      .get(deviceId) as Record<string, unknown> | undefined;

    const images = this.db
      .prepare(`
        SELECT dimg.public_id AS publicId, dimg.image_type AS imageType,
               dimg.ocr_extracted_text AS ocrExtractedText, dimg.notes,
               dimg.created_at AS createdAt,
               sf.public_id AS filePublicId, sf.original_filename AS originalFilename,
               sf.detected_mime_type AS mimeType
        FROM device_images dimg
        JOIN stored_files sf ON sf.id = dimg.storage_file_id
        WHERE dimg.device_id = ? AND dimg.deleted_at IS NULL
        ORDER BY dimg.id ASC
      `)
      .all(deviceId) as Array<Record<string, unknown>>;

    const verifications = this.db
      .prepare(`
        SELECT public_id AS publicId, imei_number AS imeiNumber, imei_slot AS imeiSlot,
               verification_source AS verificationSource, check_type AS checkType,
               verification_reference AS verificationReference, result_status AS resultStatus,
               notes, verified_at AS verifiedAt, created_at AS createdAt
        FROM device_verification_records
        WHERE device_id = ?
        ORDER BY id DESC
      `)
      .all(deviceId);

    const { id: _id, sellerId: _sid, ...publicDevice } = dev;
    return {
      ...publicDevice,
      boxAvailable: dev.boxAvailable === 1,
      billAvailable: dev.billAvailable === 1,
      chargerAvailable: dev.chargerAvailable === 1,
      ocrConfirmedBySeller: dev.ocrConfirmedBySeller === 1,
      isSuspicious: dev.isSuspicious === 1,
      isActiveLock: dev.isActiveLock === 1,
      originalInvoiceSignedUrl: dev.originalInvoiceFileId
        ? this.storage.createSignedDownloadUrl(String(dev.originalInvoiceFileId), 600).url
        : null,
      condition: condition
        ? {
            ...condition,
            powerOn: condition.powerOn === 1,
            icloudFrpClear: condition.icloudFrpClear === 1,
            waterDamage: condition.waterDamage === 1,
            functionalIssues: JSON.parse(String(condition.functionalIssuesJson || '[]')),
            componentChecks: JSON.parse(String(condition.componentChecksJson || '{}')),
          }
        : null,
      images: images.map((img) => ({
        ...img,
        signedUrl: this.storage.createSignedDownloadUrl(String(img.filePublicId), 600).url,
      })),
      verifications,
      imeiDisclaimer: IMEI_FORMAT_DISCLAIMER,
      priceDisclaimer: EXPECTED_PRICE_DISCLAIMER,
    };
  }

  updateDevice(
    userId: number,
    sellerId: number,
    devicePublicId: string,
    input: {
      serialNumber?: string;
      networkCompatibility?: string;
      purchaseDate?: string;
      originalPurchasePricePaise?: number;
      originalInvoiceFileId?: string;
      expectedPricePaise?: number;
      boxAvailable?: boolean;
      billAvailable?: boolean;
      chargerAvailable?: boolean;
      declaredConditionGrade?: 'A_MINT' | 'B_GOOD' | 'C_FAIR' | 'D_DAMAGED';
      condition?: RegisterDeviceInput['condition'];
    }
  ) {
    const dev = this.db
      .prepare('SELECT id, seller_id, status, review_status FROM devices WHERE public_id = ? AND deleted_at IS NULL')
      .get(devicePublicId) as
      | { id: number; seller_id: number; status: string; review_status: string }
      | undefined;

    if (!dev || dev.seller_id !== sellerId) {
      throw new ApiError(404, 'DEVICE_NOT_FOUND', 'Device not found for this seller');
    }

    if (dev.status !== 'DRAFT' && dev.review_status !== 'ADDITIONAL_INFO_REQUESTED') {
      throw new ApiError(
        409,
        'DEVICE_NOT_EDITABLE',
        'Device details can only be updated while DRAFT or when admin requested additional information'
      );
    }

    let invoiceFileId: number | undefined = undefined;
    if (input.originalInvoiceFileId) {
      const invFile = this.db
        .prepare('SELECT id, owner_user_id FROM stored_files WHERE public_id = ? AND deleted_at IS NULL')
        .get(input.originalInvoiceFileId) as { id: number; owner_user_id: number } | undefined;
      if (!invFile || invFile.owner_user_id !== userId) {
        throw new ApiError(404, 'INVOICE_FILE_NOT_FOUND', 'Uploaded invoice file not found');
      }
      invoiceFileId = invFile.id;
    }

    this.db.transaction(() => {
      const wasAdditionalInfo = dev.review_status === 'ADDITIONAL_INFO_REQUESTED';

      this.db
        .prepare(`
          UPDATE devices
          SET serial_number = COALESCE(?, serial_number),
              network_compatibility = COALESCE(?, network_compatibility),
              purchase_date = COALESCE(?, purchase_date),
              original_purchase_price_paise = COALESCE(?, original_purchase_price_paise),
              original_invoice_file_id = COALESCE(?, original_invoice_file_id),
              expected_price_paise = COALESCE(?, expected_price_paise),
              box_available = COALESCE(?, box_available),
              bill_available = COALESCE(?, bill_available),
              charger_available = COALESCE(?, charger_available),
              declared_condition_grade = COALESCE(?, declared_condition_grade),
              review_status = CASE WHEN ? = 1 THEN 'PENDING_REVIEW' ELSE review_status END,
              updated_by = ?,
              updated_at = datetime('now')
          WHERE id = ?
        `)
        .run(
          input.serialNumber?.trim() ?? null,
          input.networkCompatibility?.trim() ?? null,
          input.purchaseDate?.trim() ?? null,
          input.originalPurchasePricePaise ?? null,
          invoiceFileId ?? null,
          input.expectedPricePaise ?? null,
          input.boxAvailable === undefined ? null : input.boxAvailable ? 1 : 0,
          input.billAvailable === undefined ? null : input.billAvailable ? 1 : 0,
          input.chargerAvailable === undefined ? null : input.chargerAvailable ? 1 : 0,
          input.declaredConditionGrade ?? null,
          wasAdditionalInfo ? 1 : 0,
          userId,
          dev.id
        );

      if (input.condition) {
        const legacyScreen = mapDisplayToLegacyScreen(input.condition.displayCondition, input.condition.screenCondition);
        const legacyBody = mapBodyGradeToLegacyBody(input.condition.bodyGrade, input.condition.bodyCondition);
        const legacyIssues = deriveLegacyFunctionalIssues(input.condition);

        this.db
          .prepare(`
            UPDATE device_conditions
            SET screen_condition = ?,
                body_condition = ?,
                battery_health_pct = COALESCE(?, battery_health_pct),
                power_on = ?,
                icloud_frp_clear = ?,
                functional_issues_json = ?,
                display_condition = COALESCE(?, display_condition),
                touch_condition = COALESCE(?, touch_condition),
                battery_condition = COALESCE(?, battery_condition),
                body_grade = COALESCE(?, body_grade),
                back_glass_condition = COALESCE(?, back_glass_condition),
                component_checks_json = COALESCE(?, component_checks_json),
                water_damage = COALESCE(?, water_damage),
                repair_history = COALESCE(?, repair_history),
                additional_remarks = COALESCE(?, additional_remarks),
                updated_at = datetime('now')
            WHERE device_id = ?
          `)
          .run(
            legacyScreen,
            legacyBody,
            input.condition.batteryHealthPct ?? null,
            input.condition.powerOn ? 1 : 0,
            input.condition.icloudFrpClear ? 1 : 0,
            JSON.stringify(legacyIssues),
            input.condition.displayCondition ?? null,
            input.condition.touchCondition ?? null,
            input.condition.batteryCondition ?? null,
            input.condition.bodyGrade ?? null,
            input.condition.backGlassCondition ?? null,
            input.condition.componentChecks ? JSON.stringify(input.condition.componentChecks) : null,
            input.condition.waterDamage === undefined ? null : input.condition.waterDamage ? 1 : 0,
            input.condition.repairHistory?.trim() ?? null,
            input.condition.additionalRemarks?.trim() ?? null,
            dev.id
          );
      }

      if (wasAdditionalInfo) {
        const admins = this.db
          .prepare("SELECT u.id FROM admin_users au JOIN users u ON u.id = au.user_id WHERE au.is_active = 1 AND u.account_status = 'ACTIVE'")
          .all() as Array<{ id: number }>;
        for (const adm of admins) {
          this.db
            .prepare(`
              INSERT INTO notifications (public_id, user_id, channel, category, title, body, reference_type, reference_id)
              VALUES (?, ?, 'IN_APP', 'DEVICE_REVIEW', ?, ?, 'devices', ?)
            `)
            .run(
              generatePublicId('ntf'),
              adm.id,
              'Seller Updated Device Information',
              `Seller provided additional details for device ${devicePublicId}. Ready for re-review.`,
              devicePublicId
            );
        }
      }

      this.audit.record({
        actorUserId: userId,
        actorType: 'SELLER',
        action: 'DEVICE_UPDATED',
        entityType: 'devices',
        entityId: devicePublicId,
        after: { resubmittedAfterInfoRequest: wasAdditionalInfo },
      });
    })();

    return this.getSellerDeviceDetail(sellerId, devicePublicId);
  }

  attachDeviceImage(
    userId: number,
    sellerId: number,
    devicePublicId: string,
    imageType: DeviceImageCategory,
    filePublicId: string,
    options?: { notes?: string; ocrExtractedText?: string }
  ) {
    const device = this.db
      .prepare('SELECT id, seller_id, status, review_status FROM devices WHERE public_id = ? AND deleted_at IS NULL')
      .get(devicePublicId) as { id: number; seller_id: number; status: string; review_status: string } | undefined;

    if (!device || device.seller_id !== sellerId) {
      throw new ApiError(404, 'DEVICE_NOT_FOUND', 'Device not found for this seller');
    }

    const file = this.db
      .prepare('SELECT id, owner_user_id FROM stored_files WHERE public_id = ? AND deleted_at IS NULL')
      .get(filePublicId) as { id: number; owner_user_id: number } | undefined;

    if (!file || file.owner_user_id !== userId) {
      throw new ApiError(404, 'FILE_NOT_FOUND', 'Uploaded file not found');
    }

    const imagePublicId = generatePublicId('img');
    this.db.transaction(() => {
      this.db
        .prepare(`
          INSERT INTO device_images (public_id, device_id, image_type, storage_file_id, ocr_extracted_text, notes, uploaded_by)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          imagePublicId,
          device.id,
          imageType,
          file.id,
          options?.ocrExtractedText ?? null,
          options?.notes ?? null,
          userId
        );

      if (device.review_status === 'ADDITIONAL_INFO_REQUESTED') {
        this.db
          .prepare("UPDATE devices SET review_status = 'PENDING_REVIEW', updated_by = ?, updated_at = datetime('now') WHERE id = ?")
          .run(userId, device.id);
      }
    })();

    return {
      publicId: imagePublicId,
      devicePublicId,
      imageType,
      filePublicId,
      signedUrl: this.storage.createSignedDownloadUrl(filePublicId, 600).url,
    };
  }

  removeDeviceImage(userId: number, sellerId: number, devicePublicId: string, imagePublicId: string) {
    const row = this.db
      .prepare(`
        SELECT dimg.id, d.status, d.review_status
        FROM device_images dimg
        JOIN devices d ON d.id = dimg.device_id
        WHERE dimg.public_id = ? AND d.public_id = ? AND d.seller_id = ? AND dimg.deleted_at IS NULL AND d.deleted_at IS NULL
      `)
      .get(imagePublicId, devicePublicId, sellerId) as
      | { id: number; status: string; review_status: string }
      | undefined;

    if (!row) {
      throw new ApiError(404, 'DEVICE_IMAGE_NOT_FOUND', 'Device image not found for seller');
    }
    if (row.status !== 'DRAFT' && row.review_status !== 'ADDITIONAL_INFO_REQUESTED') {
      throw new ApiError(409, 'IMAGE_LOCKED', 'Cannot remove photographs once device submission is under review');
    }

    this.db.prepare("UPDATE device_images SET deleted_at = datetime('now') WHERE id = ?").run(row.id);
    this.audit.record({
      actorUserId: userId,
      actorType: 'SELLER',
      action: 'DEVICE_IMAGE_REMOVED',
      entityType: 'device_images',
      entityId: imagePublicId,
    });
    return { removed: true, imagePublicId };
  }

  async verifyImeiExternal(
    adminUserId: number,
    devicePublicId: string,
    checkType: 'BLACKLIST' | 'STOLEN' | 'WARRANTY' | 'CARRIER_LOCK'
  ) {
    const device = this.db
      .prepare(`
        SELECT d.id, di.imei_1
        FROM devices d
        JOIN device_imeis di ON di.device_id = d.id
        WHERE d.public_id = ? AND d.deleted_at IS NULL
      `)
      .get(devicePublicId) as { id: number; imei_1: string } | undefined;

    if (!device) {
      throw new ApiError(404, 'DEVICE_NOT_FOUND', 'Device not found');
    }

    if (!this.config.imeiCheckApiUrl || !this.config.imeiCheckApiKey) {
      throw new ApiError(
        503,
        'IMEI_GATEWAY_NOT_CONFIGURED',
        'External IMEI verification gateway (IMEI_CHECK_API_URL, IMEI_CHECK_API_KEY) is not configured.'
      );
    }

    let response: globalThis.Response;
    try {
      response = await fetch(this.config.imeiCheckApiUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.config.imeiCheckApiKey}`,
        },
        body: JSON.stringify({ imei: device.imei_1, checkType }),
      });
    } catch (err) {
      throw new ApiError(
        502,
        'IMEI_GATEWAY_ERROR',
        `External IMEI verification gateway unreachable: ${err instanceof Error ? err.message : 'network error'}`
      );
    }

    if (!response.ok) {
      throw new ApiError(502, 'IMEI_GATEWAY_ERROR', 'External IMEI check gateway failed');
    }

    const payload = (await response.json()) as {
      reference?: string;
      status?: 'CLEAN' | 'FLAGGED' | 'UNAVAILABLE';
    };
    const recPublicId = generatePublicId('imv');
    const resultStatus = payload.status || 'PENDING';

    this.db
      .prepare(`
        INSERT INTO device_verification_records (
          public_id, device_id, imei_number, imei_slot, verification_source, check_type,
          verification_reference, result_status, raw_summary_json, verified_at, created_by
        ) VALUES (?, ?, ?, 1, 'EXTERNAL_IMEI_API', ?, ?, ?, ?, datetime('now'), ?)
      `)
      .run(
        recPublicId,
        device.id,
        device.imei_1,
        checkType,
        payload.reference || recPublicId,
        resultStatus,
        JSON.stringify(payload),
        adminUserId
      );

    return { publicId: recPublicId, imei: device.imei_1, checkType, resultStatus };
  }

  listSellerDevices(sellerId: number, pagination: { limit: number; offset: number }) {
    const countRow = this.db
      .prepare('SELECT COUNT(*) as cnt FROM devices WHERE seller_id = ? AND deleted_at IS NULL')
      .get(sellerId) as { cnt: number };

    const items = this.db
      .prepare(`
        SELECT d.public_id AS publicId, b.name AS brandName, dm.model_name AS modelName,
               dv.ram_gb AS ramGb, dv.storage_gb AS storageGb, dv.color,
               di.imei_1 AS imei1, di.imei_2 AS imei2,
               d.serial_number AS serialNumber, d.network_compatibility AS networkCompatibility,
               d.expected_price_paise AS expectedPricePaise,
               d.declared_condition_grade AS declaredConditionGrade,
               d.status, d.review_status AS reviewStatus, d.review_remarks AS reviewRemarks,
               d.is_suspicious AS isSuspicious, d.created_at AS createdAt
        FROM devices d
        JOIN brands b ON b.id = d.brand_id
        JOIN device_models dm ON dm.id = d.model_id
        JOIN device_variants dv ON dv.id = d.variant_id
        JOIN device_imeis di ON di.device_id = d.id
        WHERE d.seller_id = ? AND d.deleted_at IS NULL
        ORDER BY d.id DESC
        LIMIT ? OFFSET ?
      `)
      .all(sellerId, pagination.limit, pagination.offset);

    return { items, total: countRow.cnt };
  }
}
