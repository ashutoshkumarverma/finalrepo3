import type { AppDatabase } from '../db/database.ts';
import type { AppConfig } from '../config/env.ts';
import { decryptSensitiveText, generateImmutableRef, generatePublicId, isValidImei } from '../utils/crypto.ts';
import { ApiError } from '../utils/http.ts';
import { AuditService } from './audit.service.ts';
import { StorageService } from './storage.service.ts';
import { SettingsService } from './settings.service.ts';
import { computeKycProgressTracker } from './kyc-tracker.ts';
import { EXPECTED_PRICE_DISCLAIMER, IMEI_FORMAT_DISCLAIMER } from './device.service.ts';

export class AdminOpsService {
  private readonly db: AppDatabase;
  private readonly config: AppConfig;
  private readonly audit: AuditService;
  private readonly storage: StorageService;
  private readonly settings: SettingsService;

  constructor(db: AppDatabase, config: AppConfig) {
    this.db = db;
    this.config = config;
    this.audit = new AuditService(db);
    this.storage = new StorageService(db, config);
    this.settings = new SettingsService(db);
  }

  getDashboardAnalytics(filters: {
    dateFrom?: string;
    dateTo?: string;
    state?: string;
    city?: string;
    sellerCategory?: string;
    orderStatus?: string;
  }) {
    const sellerConds = ['sp.deleted_at IS NULL'];
    const sellerParams: unknown[] = [];
    if (filters.sellerCategory) {
      sellerConds.push('sp.seller_category = ?');
      sellerParams.push(filters.sellerCategory);
    }
    if (filters.dateFrom) {
      sellerConds.push('date(sp.created_at) >= date(?)');
      sellerParams.push(filters.dateFrom);
    }
    if (filters.dateTo) {
      sellerConds.push('date(sp.created_at) <= date(?)');
      sellerParams.push(filters.dateTo);
    }
    if (filters.state) {
      sellerConds.push('EXISTS (SELECT 1 FROM seller_addresses sa WHERE sa.seller_id = sp.id AND sa.state = ? AND sa.deleted_at IS NULL)');
      sellerParams.push(filters.state);
    }
    if (filters.city) {
      sellerConds.push('EXISTS (SELECT 1 FROM seller_addresses sa WHERE sa.seller_id = sp.id AND sa.city = ? AND sa.deleted_at IS NULL)');
      sellerParams.push(filters.city);
    }

    const sellerWhere = sellerConds.join(' AND ');
    const sellerStats = this.db
      .prepare(`
        SELECT
          COUNT(*) AS totalSellers,
          SUM(CASE WHEN sp.seller_category = 'INDIVIDUAL' THEN 1 ELSE 0 END) AS individualSellers,
          SUM(CASE WHEN sp.seller_category = 'SHOP' THEN 1 ELSE 0 END) AS shopSellers,
          SUM(CASE WHEN sp.seller_category = 'BULK' THEN 1 ELSE 0 END) AS bulkSellers,
          SUM(CASE WHEN sp.kyc_status IN ('PENDING_REVIEW', 'ADDITIONAL_INFO_REQUESTED') THEN 1 ELSE 0 END) AS pendingKyc,
          SUM(CASE WHEN sp.onboarding_status = 'APPROVED' THEN 1 ELSE 0 END) AS approvedSellers
        FROM seller_profiles sp
        WHERE ${sellerWhere}
      `)
      .get(...sellerParams) as Record<string, number | null>;

    const orderConds = ['so.deleted_at IS NULL'];
    const orderParams: unknown[] = [];
    if (filters.sellerCategory) {
      orderConds.push('sp.seller_category = ?');
      orderParams.push(filters.sellerCategory);
    }
    if (filters.orderStatus) {
      orderConds.push('so.status = ?');
      orderParams.push(filters.orderStatus);
    }
    if (filters.dateFrom) {
      orderConds.push('date(so.submitted_at) >= date(?)');
      orderParams.push(filters.dateFrom);
    }
    if (filters.dateTo) {
      orderConds.push('date(so.submitted_at) <= date(?)');
      orderParams.push(filters.dateTo);
    }
    if (filters.state) {
      orderConds.push('EXISTS (SELECT 1 FROM seller_addresses sa WHERE sa.seller_id = sp.id AND sa.state = ? AND sa.deleted_at IS NULL)');
      orderParams.push(filters.state);
    }
    if (filters.city) {
      orderConds.push('EXISTS (SELECT 1 FROM seller_addresses sa WHERE sa.seller_id = sp.id AND sa.city = ? AND sa.deleted_at IS NULL)');
      orderParams.push(filters.city);
    }

    const orderWhere = orderConds.join(' AND ');
    const orderStats = this.db
      .prepare(`
        SELECT
          SUM(CASE WHEN so.status IN ('SUBMITTED', 'UNDER_REVIEW', 'UNDER_INITIAL_REVIEW') THEN 1 ELSE 0 END) AS newSellOrders,
          SUM(CASE WHEN so.status IN ('INSPECTION_IN_PROGRESS', 'UNDER_INSPECTION') THEN 1 ELSE 0 END) AS ordersUnderInspection
        FROM sell_orders so
        JOIN seller_profiles sp ON sp.id = so.seller_id
        WHERE ${orderWhere}
      `)
      .get(...orderParams) as Record<string, number | null>;

    const itemStats = this.db
      .prepare(`
        SELECT
          SUM(CASE WHEN soi.item_status IN ('RECEIVED', 'UNDER_INSPECTION', 'INSPECTION_PASSED', 'INSPECTION_FAILED', 'UNDER_INVESTIGATION', 'REVISED_OFFER_SENT', 'FINAL_APPROVED_BY_SELLER', 'APPROVED_FOR_PURCHASE', 'PURCHASED') THEN 1 ELSE 0 END) AS devicesReceived,
          SUM(CASE WHEN soi.item_status IN ('INSPECTION_PASSED', 'FINAL_APPROVED_BY_SELLER') AND NOT EXISTS (SELECT 1 FROM purchase_items pi WHERE pi.sell_order_item_id = soi.id) THEN 1 ELSE 0 END) AS devicesAwaitingApproval
        FROM sell_order_items soi
        JOIN sell_orders so ON so.id = soi.sell_order_id
        JOIN seller_profiles sp ON sp.id = so.seller_id
        WHERE ${orderWhere}
      `)
      .get(...orderParams) as Record<string, number | null>;

    const purchaseStats = this.db
      .prepare(`
        SELECT
          COUNT(*) AS completedPurchases,
          COALESCE(SUM(pr.total_amount_paise), 0) AS totalPurchaseValuePaise
        FROM purchase_records pr
        JOIN sell_orders so ON so.id = pr.sell_order_id
        JOIN seller_profiles sp ON sp.id = pr.seller_id
        WHERE pr.status IN ('APPROVED', 'PAYMENT_INITIATED', 'PAID', 'COMPLETED') AND ${orderWhere}
      `)
      .get(...orderParams) as { completedPurchases: number; totalPurchaseValuePaise: number };

    const pendingPayRow = this.db
      .prepare(`
        SELECT COUNT(*) AS cnt
        FROM purchase_records pr
        WHERE pr.status IN ('APPROVED', 'PAYMENT_INITIATED')
      `)
      .get() as { cnt: number };

    const dailyPurchases = this.db
      .prepare(`
        SELECT date(pr.approved_at) AS label, COUNT(*) AS count, COALESCE(SUM(pr.total_amount_paise), 0) AS amountPaise
        FROM purchase_records pr
        WHERE pr.status != 'CANCELLED'
        GROUP BY date(pr.approved_at)
        ORDER BY label ASC
        LIMIT 30
      `)
      .all();

    const monthlyPurchases = this.db
      .prepare(`
        SELECT strftime('%Y-%m', pr.approved_at) AS label, COUNT(*) AS count, COALESCE(SUM(pr.total_amount_paise), 0) AS amountPaise
        FROM purchase_records pr
        WHERE pr.status != 'CANCELLED'
        GROUP BY strftime('%Y-%m', pr.approved_at)
        ORDER BY label ASC
        LIMIT 12
      `)
      .all();

    const sellerRegistrationTrends = this.db
      .prepare(`
        SELECT date(created_at) AS label, COUNT(*) AS count
        FROM seller_profiles
        WHERE deleted_at IS NULL
        GROUP BY date(created_at)
        ORDER BY label ASC
        LIMIT 30
      `)
      .all();

    const orderStatusDistribution = this.db
      .prepare(`
        SELECT so.status, COUNT(*) AS count
        FROM sell_orders so
        JOIN seller_profiles sp ON sp.id = so.seller_id
        WHERE ${orderWhere}
        GROUP BY so.status
        ORDER BY count DESC
      `)
      .all(...orderParams);

    const topSellingModels = this.db
      .prepare(`
        SELECT b.name AS brandName, dm.model_name AS modelName,
               COUNT(*) AS count, COALESCE(SUM(soi.current_offer_paise), 0) AS valuePaise
        FROM sell_order_items soi
        JOIN devices d ON d.id = soi.device_id
        JOIN brands b ON b.id = d.brand_id
        JOIN device_models dm ON dm.id = d.model_id
        GROUP BY b.id, dm.id
        ORDER BY count DESC
        LIMIT 6
      `)
      .all();

    const geographicDistribution = this.db
      .prepare(`
        SELECT sa.state, sa.city, COUNT(DISTINCT sa.seller_id) AS sellerCount
        FROM seller_addresses sa
        JOIN seller_profiles sp ON sp.id = sa.seller_id
        WHERE sa.deleted_at IS NULL AND sp.deleted_at IS NULL
        GROUP BY sa.state, sa.city
        ORDER BY sellerCount DESC
        LIMIT 8
      `)
      .all();

    const recentOrders = this.db
      .prepare(`
        SELECT so.public_id AS publicId, so.order_number AS orderNumber,
               sp.full_name AS sellerName, sp.seller_category AS sellerCategory,
               so.total_declared_devices AS totalDeclaredDevices,
               so.expected_total_paise AS expectedTotalPaise,
               so.status, so.priority, so.submitted_at AS submittedAt
        FROM sell_orders so
        JOIN seller_profiles sp ON sp.id = so.seller_id
        WHERE ${orderWhere}
        ORDER BY so.id DESC
        LIMIT 6
      `)
      .all(...orderParams);

    const recentActivity = this.db
      .prepare(`
        SELECT public_id AS publicId, actor_type AS actorType, action,
               entity_type AS entityType, entity_id AS entityId, created_at AS createdAt
        FROM audit_logs
        ORDER BY id DESC
        LIMIT 8
      `)
      .all();

    const pendingTasks = {
      pendingKycReviews: (this.db.prepare("SELECT COUNT(*) AS cnt FROM seller_kyc WHERE status IN ('PENDING_REVIEW', 'ADDITIONAL_INFO_REQUESTED') AND deleted_at IS NULL").get() as { cnt: number }).cnt,
      pendingCategoryUpgrades: (this.db.prepare("SELECT COUNT(*) AS cnt FROM seller_profiles WHERE category_change_status = 'PENDING' AND deleted_at IS NULL").get() as { cnt: number }).cnt,
      ordersAwaitingInitialOffer: (this.db.prepare("SELECT COUNT(*) AS cnt FROM sell_orders WHERE status IN ('SUBMITTED', 'UNDER_REVIEW') AND deleted_at IS NULL").get() as { cnt: number }).cnt,
      devicesAwaitingPurchaseApproval: Number(itemStats?.devicesAwaitingApproval || 0),
      pendingPayouts: pendingPayRow.cnt,
    };

    const suspiciousInspections = this.db
      .prepare(`
        SELECT di.public_id AS publicId, d.public_id AS devicePublicId, di.suspicious_reason AS reason, di.inspected_at AS occurredAt
        FROM device_inspections di
        JOIN devices d ON d.id = di.device_id
        WHERE di.is_suspicious = 1
        ORDER BY di.id DESC LIMIT 5
      `)
      .all() as Array<{ publicId: string; devicePublicId: string; reason: string; occurredAt: string }>;

    const failedPayments = this.db
      .prepare(`
        SELECT public_id AS publicId, payment_reference AS paymentReference, failure_reason AS reason, updated_at AS occurredAt
        FROM payment_records
        WHERE status = 'FAILED'
        ORDER BY id DESC LIMIT 5
      `)
      .all() as Array<{ publicId: string; paymentReference: string; reason: string; occurredAt: string }>;

    return {
      kpis: {
        totalSellers: Number(sellerStats?.totalSellers || 0),
        individualSellers: Number(sellerStats?.individualSellers || 0),
        shopSellers: Number(sellerStats?.shopSellers || 0),
        bulkSellers: Number(sellerStats?.bulkSellers || 0),
        pendingKyc: Number(sellerStats?.pendingKyc || 0),
        approvedSellers: Number(sellerStats?.approvedSellers || 0),
        newSellOrders: Number(orderStats?.newSellOrders || 0),
        ordersUnderInspection: Number(orderStats?.ordersUnderInspection || 0),
        devicesReceived: Number(itemStats?.devicesReceived || 0),
        devicesAwaitingApproval: Number(itemStats?.devicesAwaitingApproval || 0),
        completedPurchases: Number(purchaseStats?.completedPurchases || 0),
        pendingPayments: pendingPayRow.cnt,
        totalPurchaseValuePaise: Number(purchaseStats?.totalPurchaseValuePaise || 0),
      },
      charts: {
        dailyPurchases,
        monthlyPurchases,
        sellerRegistrationTrends,
        orderStatusDistribution,
        topSellingModels,
        geographicDistribution,
      },
      feeds: {
        recentOrders,
        recentActivity,
        pendingTasks,
        alertsAndExceptions: [
          ...suspiciousInspections.map((s) => ({
            type: 'SUSPICIOUS_DEVICE',
            ref: s.devicePublicId,
            message: s.reason || 'Flagged during QC inspection',
            occurredAt: s.occurredAt,
          })),
          ...failedPayments.map((p) => ({
            type: 'FAILED_PAYMENT',
            ref: p.paymentReference,
            message: p.reason || 'Bank transfer failed',
            occurredAt: p.occurredAt,
          })),
        ],
      },
    };
  }

  globalSearch(query: string) {
    const q = query.trim();
    if (!q) {
      return { sellers: [], orders: [], imeis: [], payments: [] };
    }
    const like = `%${q}%`;

    const sellers = this.db
      .prepare(`
        SELECT sp.public_id AS publicId, sp.full_name AS fullName, sp.seller_category AS sellerCategory,
               u.mobile_number AS mobileNumber, sp.kyc_status AS kycStatus
        FROM seller_profiles sp
        JOIN users u ON u.id = sp.user_id
        WHERE sp.deleted_at IS NULL AND (sp.public_id LIKE ? OR sp.full_name LIKE ? OR u.mobile_number LIKE ?)
        LIMIT 8
      `)
      .all(like, like, like);

    const orders = this.db
      .prepare(`
        SELECT so.public_id AS publicId, so.order_number AS orderNumber, so.status,
               sp.full_name AS sellerName, so.expected_total_paise AS expectedTotalPaise
        FROM sell_orders so
        JOIN seller_profiles sp ON sp.id = so.seller_id
        WHERE so.deleted_at IS NULL AND (so.public_id LIKE ? OR so.order_number LIKE ?)
        LIMIT 8
      `)
      .all(like, like);

    const imeis = this.db
      .prepare(`
        SELECT d.public_id AS devicePublicId, di.imei_1 AS imei1, di.imei_2 AS imei2,
               b.name AS brandName, dm.model_name AS modelName, d.status
        FROM device_imeis di
        JOIN devices d ON d.id = di.device_id
        JOIN brands b ON b.id = d.brand_id
        JOIN device_models dm ON dm.id = d.model_id
        WHERE d.deleted_at IS NULL AND (di.imei_1 LIKE ? OR di.imei_2 LIKE ?)
        LIMIT 8
      `)
      .all(like, like);

    const payments = this.db
      .prepare(`
        SELECT pr.public_id AS publicId, pr.payment_reference AS paymentReference,
               pr.amount_paise AS amountPaise, pr.status,
               (SELECT pref.utr_number FROM payment_references pref WHERE pref.payment_record_id = pr.id LIMIT 1) AS utrNumber
        FROM payment_records pr
        WHERE pr.public_id LIKE ? OR pr.payment_reference LIKE ?
           OR EXISTS (SELECT 1 FROM payment_references pref WHERE pref.payment_record_id = pr.id AND pref.utr_number LIKE ?)
        LIMIT 8
      `)
      .all(like, like, like);

    return { sellers, orders, imeis, payments };
  }

  listSellersDirectory(
    pagination: { limit: number; offset: number },
    filters: {
      search?: string;
      category?: string;
      kycStatus?: string;
      accountStatus?: string;
      city?: string;
      sortBy?: string;
      sortDir?: string;
    }
  ) {
    const conds: string[] = ['sp.deleted_at IS NULL'];
    const params: unknown[] = [];

    if (filters.search) {
      const like = `%${filters.search.trim()}%`;
      conds.push('(sp.public_id LIKE ? OR sp.full_name LIKE ? OR u.mobile_number LIKE ? OR COALESCE(sb.business_name, \'\') LIKE ?)');
      params.push(like, like, like, like);
    }
    if (filters.category) {
      conds.push('sp.seller_category = ?');
      params.push(filters.category);
    }
    if (filters.kycStatus) {
      conds.push('sp.kyc_status = ?');
      params.push(filters.kycStatus);
    }
    if (filters.accountStatus) {
      conds.push('u.account_status = ?');
      params.push(filters.accountStatus);
    }
    if (filters.city) {
      conds.push('EXISTS (SELECT 1 FROM seller_addresses sa WHERE sa.seller_id = sp.id AND LOWER(sa.city) = LOWER(?) AND sa.deleted_at IS NULL)');
      params.push(filters.city.trim());
    }

    const where = conds.join(' AND ');
    const countRow = this.db
      .prepare(`
        SELECT COUNT(*) AS cnt
        FROM seller_profiles sp
        JOIN users u ON u.id = sp.user_id
        LEFT JOIN seller_businesses sb ON sb.seller_id = sp.id AND sb.deleted_at IS NULL
        WHERE ${where}
      `)
      .get(...params) as { cnt: number };

    const sortMap: Record<string, string> = {
      createdAt: 'sp.created_at',
      fullName: 'sp.full_name',
      devicesSold: 'totalDevicesSold',
      purchaseAmount: 'totalPurchasePaise',
    };
    const sortCol = sortMap[filters.sortBy || 'createdAt'] || 'sp.created_at';
    const sortDir = filters.sortDir === 'asc' ? 'ASC' : 'DESC';

    const items = this.db
      .prepare(`
        SELECT
          sp.public_id AS publicId,
          sp.full_name AS fullName,
          sb.business_name AS businessName,
          sp.seller_category AS sellerCategory,
          sp.requested_category AS requestedCategory,
          sp.category_change_status AS categoryChangeStatus,
          u.mobile_number AS mobileNumber,
          u.email,
          (SELECT sa.city FROM seller_addresses sa WHERE sa.seller_id = sp.id AND sa.deleted_at IS NULL ORDER BY sa.is_primary DESC, sa.id ASC LIMIT 1) AS city,
          sp.kyc_status AS kycStatus,
          sp.onboarding_status AS onboardingStatus,
          u.account_status AS accountStatus,
          sp.created_at AS registrationDate,
          (SELECT COUNT(*) FROM purchase_items pi JOIN purchase_records pr ON pr.id = pi.purchase_record_id WHERE pr.seller_id = sp.id AND pr.status != 'CANCELLED') AS totalDevicesSold,
          (SELECT COALESCE(SUM(pr.total_amount_paise), 0) FROM purchase_records pr WHERE pr.seller_id = sp.id AND pr.status != 'CANCELLED') AS totalPurchasePaise
        FROM seller_profiles sp
        JOIN users u ON u.id = sp.user_id
        LEFT JOIN seller_businesses sb ON sb.seller_id = sp.id AND sb.deleted_at IS NULL
        WHERE ${where}
        ORDER BY ${sortCol} ${sortDir}
        LIMIT ? OFFSET ?
      `)
      .all(...params, pagination.limit, pagination.offset);

    return { items, total: countRow.cnt };
  }

  getSellerDetail360(sellerPublicId: string) {
    const seller = this.db
      .prepare(`
        SELECT sp.id, sp.public_id AS publicId, sp.user_id AS userId,
               sp.seller_category AS sellerCategory, sp.requested_category AS requestedCategory,
               sp.category_change_status AS categoryChangeStatus, sp.category_change_reason AS categoryChangeReason,
               sp.full_name AS fullName, sp.display_name AS displayName,
               sp.alternate_phone AS alternatePhone, sp.pan_masked AS panMasked,
               sp.date_of_birth AS dateOfBirth, sp.declarations_accepted_at AS declarationsAcceptedAt,
               sp.onboarding_status AS onboardingStatus, sp.kyc_status AS kycStatus,
               sp.internal_remarks AS internalRemarks,
               sp.approved_at AS approvedAt, sp.created_at AS createdAt, sp.updated_at AS updatedAt,
               u.mobile_number AS mobileNumber, u.email, u.account_status AS accountStatus,
               u.last_login_at AS lastLoginAt
        FROM seller_profiles sp
        JOIN users u ON u.id = sp.user_id
        WHERE sp.public_id = ? AND sp.deleted_at IS NULL
      `)
      .get(sellerPublicId) as Record<string, unknown> | undefined;

    if (!seller) {
      throw new ApiError(404, 'SELLER_NOT_FOUND', 'Seller not found');
    }

    const sellerId = Number(seller.id);
    const business = this.db
      .prepare(`
        SELECT public_id AS publicId, business_name AS businessName, legal_entity_name AS legalEntityName,
               business_type AS businessType, owner_name AS ownerName,
               authorized_rep_name AS authorizedRepName, authorized_rep_designation AS authorizedRepDesignation,
               authorized_rep_phone AS authorizedRepPhone, business_contact_phone AS businessContactPhone,
               business_contact_email AS businessContactEmail, gst_applicable AS gstApplicable,
               gstin, shop_license_number AS shopLicenseNumber,
               trade_registration_no AS tradeRegistrationNo, established_year AS establishedYear,
               monthly_volume_estimate AS monthlyVolumeEstimate, verification_status AS verificationStatus
        FROM seller_businesses WHERE seller_id = ? AND deleted_at IS NULL
      `)
      .get(sellerId);

    const addresses = this.db
      .prepare(`
        SELECT public_id AS publicId, address_type AS addressType, line1, line2, landmark,
               city, district, state, pincode, is_primary AS isPrimary
        FROM seller_addresses WHERE seller_id = ? AND deleted_at IS NULL
      `)
      .all(sellerId);

    const kycSubmissions = this.db
      .prepare(`
        SELECT sk.public_id AS publicId, sk.kyc_method AS kycMethod, sk.verification_reference AS verificationReference,
               sk.aadhaar_last4_masked AS aadhaarLast4Masked, sk.pan_number_masked AS panNumberMasked,
               sk.gstin_verified AS gstinVerified, sk.status, sk.provider_name AS providerName,
               sk.provider_status AS providerStatus, sk.provider_failure_reason AS providerFailureReason,
               sk.manual_fallback_used AS manualFallbackUsed,
               sk.rejection_reason AS rejectionReason, sk.additional_info_message AS additionalInfoMessage,
               sk.verified_at AS verifiedAt, sk.created_at AS createdAt
        FROM seller_kyc sk
        WHERE sk.seller_id = ? AND sk.deleted_at IS NULL
        ORDER BY sk.id DESC
      `)
      .all(sellerId);

    const sellerDocs = this.db
      .prepare(`
        SELECT sd.public_id AS publicId, sd.document_type AS documentType,
               sd.verification_status AS verificationStatus, sd.remarks, sd.verified_at AS verifiedAt,
               sf.public_id AS filePublicId, sf.original_filename AS originalFilename,
               sf.detected_mime_type AS mimeType, sd.created_at AS createdAt
        FROM seller_documents sd
        JOIN stored_files sf ON sf.id = sd.storage_file_id
        WHERE sd.seller_id = ? AND sd.deleted_at IS NULL
        ORDER BY sd.id DESC
      `)
      .all(sellerId) as Array<Record<string, unknown>>;

    const sellerDocsWithUrls = sellerDocs.map((d) => ({
      ...d,
      signedUrl: this.storage.createSignedDownloadUrl(String(d.filePublicId), 600).url,
    }));

    const bankAccounts = this.db
      .prepare(`
        SELECT public_id AS publicId, payout_method AS payoutMethod,
               account_holder_name AS accountHolderName,
               account_number_masked AS accountNumberMasked, upi_id_masked AS upiIdMasked,
               ifsc_code AS ifscCode,
               bank_name AS bankName, branch_name AS branchName, account_type AS accountType,
               is_primary AS isPrimary, verification_status AS verificationStatus,
               created_at AS createdAt
        FROM seller_bank_accounts
        WHERE seller_id = ? AND deleted_at IS NULL
      `)
      .all(sellerId);

    const sellOrders = this.db
      .prepare(`
        SELECT public_id AS publicId, order_number AS orderNumber, order_type AS orderType,
               fulfillment_mode AS fulfillmentMode, status, total_declared_devices AS totalDeclaredDevices,
               expected_total_paise AS expectedTotalPaise, final_approved_total_paise AS finalApprovedTotalPaise,
               submitted_at AS submittedAt
        FROM sell_orders
        WHERE seller_id = ? AND deleted_at IS NULL
        ORDER BY id DESC
      `)
      .all(sellerId);

    const devicesSold = this.db
      .prepare(`
        SELECT d.public_id AS devicePublicId, b.name AS brandName, dm.model_name AS modelName,
               dv.ram_gb AS ramGb, dv.storage_gb AS storageGb, di.imei_1 AS imei1,
               d.declared_condition_grade AS declaredConditionGrade, d.status,
               pi.net_payable_paise AS netPayablePaise, pr.purchase_number AS purchaseNumber
        FROM devices d
        JOIN brands b ON b.id = d.brand_id
        JOIN device_models dm ON dm.id = d.model_id
        JOIN device_variants dv ON dv.id = d.variant_id
        JOIN device_imeis di ON di.device_id = d.id
        LEFT JOIN purchase_items pi ON pi.device_id = d.id
        LEFT JOIN purchase_records pr ON pr.id = pi.purchase_record_id
        WHERE d.seller_id = ? AND d.deleted_at IS NULL
        ORDER BY d.id DESC
      `)
      .all(sellerId);

    const payments = this.db
      .prepare(`
        SELECT pr.public_id AS publicId, pr.payment_reference AS paymentReference,
               pr.payment_mode AS paymentMode, pr.amount_paise AS amountPaise,
               pr.status, pr.paid_at AS paidAt, pr.created_at AS createdAt,
               pur.purchase_number AS purchaseNumber
        FROM payment_records pr
        JOIN purchase_records pur ON pur.id = pr.purchase_record_id
        WHERE pr.seller_id = ?
        ORDER BY pr.id DESC
      `)
      .all(sellerId);

    const generatedDocuments = this.db
      .prepare(`
        SELECT public_id AS publicId, document_number AS documentNumber,
               document_type AS documentType, status, generated_at AS generatedAt
        FROM documents
        WHERE seller_id = ?
        ORDER BY id DESC
      `)
      .all(sellerId);

    const activityTimeline = this.db
      .prepare(`
        SELECT public_id AS publicId, actor_type AS actorType, action,
               entity_type AS entityType, entity_id AS entityId, created_at AS createdAt
        FROM audit_logs
        WHERE entity_id = ? OR actor_user_id = ?
        ORDER BY id DESC
        LIMIT 50
      `)
      .all(sellerPublicId, seller.userId);

    const internalNotes = this.db
      .prepare(`
        SELECT n.public_id AS publicId, n.note_body AS noteBody, n.is_pinned AS isPinned,
               n.created_at AS createdAt, COALESCE(au.employee_code, u.email, u.mobile_number) AS authorName
        FROM internal_notes n
        JOIN users u ON u.id = n.author_user_id
        LEFT JOIN admin_users au ON au.user_id = u.id
        WHERE n.entity_type = 'SELLER' AND n.entity_public_id = ?
        ORDER BY n.is_pinned DESC, n.id DESC
      `)
      .all(sellerPublicId);

    const kycProgress = computeKycProgressTracker(this.db, sellerId);
    const { id: _id, userId: _uid, ...publicSeller } = seller;
    return {
      profile: {
        ...publicSeller,
        declarationsAccepted: Boolean(publicSeller.declarationsAcceptedAt),
        kycProgressStage: kycProgress.currentStage,
      },
      kycProgress,
      business: business || null,
      addresses,
      kycSubmissions,
      sellerDocuments: sellerDocsWithUrls,
      bankAccounts,
      sellOrders,
      devicesSold,
      payments,
      generatedDocuments,
      activityTimeline,
      internalNotes,
    };
  }

  updateSellerByAdmin(
    adminUserId: number,
    sellerPublicId: string,
    input: {
      fullName?: string;
      displayName?: string;
      alternatePhone?: string;
      onboardingStatus?: 'INCOMPLETE' | 'PENDING_REVIEW' | 'APPROVED' | 'REJECTED' | 'SUSPENDED';
      accountStatus?: 'ACTIVE' | 'SUSPENDED' | 'DEACTIVATED';
      internalRemarks?: string;
    }
  ) {
    const seller = this.db
      .prepare('SELECT id, user_id, onboarding_status FROM seller_profiles WHERE public_id = ? AND deleted_at IS NULL')
      .get(sellerPublicId) as { id: number; user_id: number; onboarding_status: string } | undefined;

    if (!seller) {
      throw new ApiError(404, 'SELLER_NOT_FOUND', 'Seller not found');
    }

    this.db.transaction(() => {
      this.db
        .prepare(`
          UPDATE seller_profiles
          SET full_name = COALESCE(?, full_name),
              display_name = COALESCE(?, display_name),
              alternate_phone = COALESCE(?, alternate_phone),
              onboarding_status = COALESCE(?, onboarding_status),
              internal_remarks = COALESCE(?, internal_remarks),
              approved_by = CASE WHEN ? = 'APPROVED' THEN ? ELSE approved_by END,
              approved_at = CASE WHEN ? = 'APPROVED' THEN datetime('now') ELSE approved_at END,
              updated_by = ?,
              updated_at = datetime('now')
          WHERE id = ?
        `)
        .run(
          input.fullName ?? null,
          input.displayName ?? null,
          input.alternatePhone ?? null,
          input.onboardingStatus ?? null,
          input.internalRemarks ?? null,
          input.onboardingStatus ?? null,
          adminUserId,
          input.onboardingStatus ?? null,
          adminUserId,
          seller.id
        );

      if (input.accountStatus) {
        this.db
          .prepare("UPDATE users SET account_status = ?, updated_by = ?, updated_at = datetime('now') WHERE id = ?")
          .run(input.accountStatus, adminUserId, seller.user_id);

        if (input.accountStatus === 'SUSPENDED' || input.accountStatus === 'DEACTIVATED') {
          this.db
            .prepare("UPDATE user_sessions SET revoked_at = datetime('now'), revoke_reason = 'ADMIN_ACCOUNT_STATUS_CHANGE' WHERE user_id = ? AND revoked_at IS NULL")
            .run(seller.user_id);
        }
      }

      this.audit.record({
        actorUserId: adminUserId,
        actorType: 'ADMIN',
        action: 'SELLER_UPDATED_BY_ADMIN',
        entityType: 'seller_profiles',
        entityId: sellerPublicId,
        before: { onboardingStatus: seller.onboarding_status },
        after: input,
      });
    })();

    return { sellerPublicId, updated: true };
  }

  revealBankAccount(adminUserId: number, sellerPublicId: string, bankPublicId: string) {
    const row = this.db
      .prepare(`
        SELECT sba.public_id, sba.payout_method, sba.account_number_encrypted, sba.account_holder_name, sba.ifsc_code
        FROM seller_bank_accounts sba
        JOIN seller_profiles sp ON sp.id = sba.seller_id
        WHERE sp.public_id = ? AND sba.public_id = ? AND sba.deleted_at IS NULL
      `)
      .get(sellerPublicId, bankPublicId) as
      | { public_id: string; payout_method: string; account_number_encrypted: string; account_holder_name: string; ifsc_code: string }
      | undefined;

    if (!row) {
      throw new ApiError(404, 'BANK_ACCOUNT_NOT_FOUND', 'Bank account not found');
    }

    const accountNumber = decryptSensitiveText(row.account_number_encrypted, this.config.dataEncryptionKey);
    this.audit.record({
      actorUserId: adminUserId,
      actorType: 'ADMIN',
      action: 'BANK_ACCOUNT_UNMASKED',
      entityType: 'seller_bank_accounts',
      entityId: bankPublicId,
      after: { sellerPublicId, payoutMethod: row.payout_method },
    });

    return {
      publicId: row.public_id,
      payoutMethod: row.payout_method,
      accountHolderName: row.account_holder_name,
      accountNumber,
      upiId: row.payout_method === 'UPI' ? accountNumber : null,
      ifscCode: row.ifsc_code,
    };
  }

  addInternalNote(
    adminUserId: number,
    entityType: 'SELLER' | 'ORDER' | 'KYC' | 'DEVICE' | 'PURCHASE',
    entityPublicId: string,
    noteBody: string,
    isPinned = false
  ) {
    const publicId = generatePublicId('nte');
    this.db
      .prepare(`
        INSERT INTO internal_notes (public_id, entity_type, entity_public_id, author_user_id, note_body, is_pinned)
        VALUES (?, ?, ?, ?, ?, ?)
      `)
      .run(publicId, entityType, entityPublicId, adminUserId, noteBody, isPinned ? 1 : 0);

    this.audit.record({
      actorUserId: adminUserId,
      actorType: 'ADMIN',
      action: 'INTERNAL_NOTE_ADDED',
      entityType: entityType.toLowerCase(),
      entityId: entityPublicId,
    });

    return { publicId, entityType, entityPublicId, noteBody };
  }

  listKycQueue(
    pagination: { limit: number; offset: number },
    filters: { status?: string; sellerCategory?: string; search?: string }
  ) {
    const conds: string[] = ['sk.deleted_at IS NULL'];
    const params: unknown[] = [];

    if (filters.status) {
      conds.push('sk.status = ?');
      params.push(filters.status);
    }
    if (filters.sellerCategory) {
      conds.push('sp.seller_category = ?');
      params.push(filters.sellerCategory);
    }
    if (filters.search) {
      const like = `%${filters.search.trim()}%`;
      conds.push('(sk.public_id LIKE ? OR sk.verification_reference LIKE ? OR sp.full_name LIKE ? OR u.mobile_number LIKE ?)');
      params.push(like, like, like, like);
    }

    const where = conds.join(' AND ');
    const countRow = this.db
      .prepare(`
        SELECT COUNT(*) AS cnt
        FROM seller_kyc sk
        JOIN seller_profiles sp ON sp.id = sk.seller_id
        JOIN users u ON u.id = sp.user_id
        WHERE ${where}
      `)
      .get(...params) as { cnt: number };

    const items = this.db
      .prepare(`
        SELECT sk.public_id AS publicId, sk.kyc_method AS kycMethod,
               sk.verification_reference AS verificationReference,
               sk.aadhaar_last4_masked AS aadhaarLast4Masked,
               sk.pan_number_masked AS panNumberMasked,
               sk.gstin_verified AS gstinVerified,
               sk.status, sk.provider_name AS providerName,
               sk.provider_status AS providerStatus,
               sk.provider_failure_reason AS providerFailureReason,
               sk.manual_fallback_used AS manualFallbackUsed,
               sk.rejection_reason AS rejectionReason,
               sk.additional_info_message AS additionalInfoMessage,
               sk.created_at AS submittedAt, sk.verified_at AS verifiedAt,
               sp.public_id AS sellerPublicId, sp.full_name AS sellerName,
               sp.seller_category AS sellerCategory, u.mobile_number AS mobileNumber
        FROM seller_kyc sk
        JOIN seller_profiles sp ON sp.id = sk.seller_id
        JOIN users u ON u.id = sp.user_id
        WHERE ${where}
        ORDER BY sk.id DESC
        LIMIT ? OFFSET ?
      `)
      .all(...params, pagination.limit, pagination.offset);

    const statusCounts = this.db
      .prepare(`
        SELECT status, COUNT(*) AS count
        FROM seller_kyc WHERE deleted_at IS NULL
        GROUP BY status
      `)
      .all();

    return { items, total: countRow.cnt, statusCounts };
  }

  getKycDetail(kycPublicId: string) {
    const kyc = this.db
      .prepare(`
        SELECT sk.id, sk.public_id AS publicId, sk.seller_id AS sellerId,
               sk.kyc_method AS kycMethod, sk.verification_reference AS verificationReference,
               sk.aadhaar_last4_masked AS aadhaarLast4Masked, sk.pan_number_masked AS panNumberMasked,
               sk.gstin_verified AS gstinVerified, sk.status,
               sk.provider_name AS providerName, sk.provider_status AS providerStatus,
               sk.provider_failure_reason AS providerFailureReason, sk.manual_fallback_used AS manualFallbackUsed,
               sk.provider_response_summary_json AS providerSummaryJson,
               sk.rejection_reason AS rejectionReason,
               sk.additional_info_message AS additionalInfoMessage,
               sk.verified_at AS verifiedAt, sk.created_at AS submittedAt,
               sp.public_id AS sellerPublicId, sp.full_name AS sellerName,
               sp.seller_category AS sellerCategory, sp.date_of_birth AS dateOfBirth,
               sp.declarations_accepted_at AS declarationsAcceptedAt,
               u.mobile_number AS mobileNumber, u.email,
               sc.consent_type AS consentType, sc.consent_version AS consentVersion,
               sc.accepted AS consentAccepted, sc.accepted_at AS consentAcceptedAt
        FROM seller_kyc sk
        JOIN seller_profiles sp ON sp.id = sk.seller_id
        JOIN users u ON u.id = sp.user_id
        JOIN seller_consents sc ON sc.id = sk.consent_id
        WHERE sk.public_id = ? AND sk.deleted_at IS NULL
      `)
      .get(kycPublicId) as Record<string, unknown> | undefined;

    if (!kyc) {
      throw new ApiError(404, 'KYC_NOT_FOUND', 'KYC record not found');
    }

    const sellerId = Number(kyc.sellerId);
    const business = this.db
      .prepare(`
        SELECT business_name AS businessName, business_type AS businessType,
               owner_name AS ownerName, authorized_rep_name AS authorizedRepName,
               authorized_rep_designation AS authorizedRepDesignation, authorized_rep_phone AS authorizedRepPhone,
               business_contact_phone AS businessContactPhone, business_contact_email AS businessContactEmail,
               gst_applicable AS gstApplicable, gstin, shop_license_number AS shopLicenseNumber,
               trade_registration_no AS tradeRegistrationNo
        FROM seller_businesses WHERE seller_id = ? AND deleted_at IS NULL
      `)
      .get(sellerId);

    const primaryAddress = this.db
      .prepare(`
        SELECT address_type AS addressType, line1, line2, city, district, state, pincode
        FROM seller_addresses WHERE seller_id = ? AND deleted_at IS NULL
        ORDER BY is_primary DESC, id ASC LIMIT 1
      `)
      .get(sellerId);

    const docs = this.db
      .prepare(`
        SELECT sd.public_id AS publicId, sd.document_type AS documentType,
               sd.verification_status AS verificationStatus, sd.remarks,
               sd.verified_at AS verifiedAt, sf.public_id AS filePublicId,
               sf.original_filename AS originalFilename, sf.detected_mime_type AS mimeType,
               sd.created_at AS createdAt
        FROM seller_documents sd
        JOIN stored_files sf ON sf.id = sd.storage_file_id
        WHERE sd.seller_id = ? AND sd.deleted_at IS NULL
        ORDER BY sd.id DESC
      `)
      .all(sellerId) as Array<Record<string, unknown>>;

    const reviewHistory = this.db
      .prepare(`
        SELECT krh.public_id AS publicId, krh.action, krh.previous_status AS previousStatus,
               krh.new_status AS newStatus, krh.remarks, krh.created_at AS createdAt,
               COALESCE(au.employee_code, u.email) AS reviewedBy
        FROM kyc_review_history krh
        JOIN users u ON u.id = krh.reviewed_by
        LEFT JOIN admin_users au ON au.user_id = u.id
        WHERE krh.seller_kyc_id = ?
        ORDER BY krh.id DESC
      `)
      .all(Number(kyc.id));

    const internalNotes = this.db
      .prepare(`
        SELECT n.public_id AS publicId, n.note_body AS noteBody, n.created_at AS createdAt,
               COALESCE(au.employee_code, u.email) AS authorName
        FROM internal_notes n
        JOIN users u ON u.id = n.author_user_id
        LEFT JOIN admin_users au ON au.user_id = u.id
        WHERE n.entity_type = 'KYC' AND n.entity_public_id = ?
        ORDER BY n.id DESC
      `)
      .all(kycPublicId);

    const kycProgress = computeKycProgressTracker(this.db, sellerId);
    const { id: _id, sellerId: _sid, ...publicKyc } = kyc;
    return {
      ...publicKyc,
      business: business || null,
      primaryAddress: primaryAddress || null,
      kycProgress,
      documents: docs.map((d) => ({
        ...d,
        signedUrl: this.storage.createSignedDownloadUrl(String(d.filePublicId), 600).url,
      })),
      reviewHistory,
      internalNotes,
    };
  }

  reviewKycDocument(
    adminUserId: number,
    kycPublicId: string,
    docPublicId: string,
    input: { decision: 'VERIFIED' | 'REJECTED'; remarks?: string }
  ) {
    const kyc = this.db
      .prepare('SELECT id, seller_id, status FROM seller_kyc WHERE public_id = ? AND deleted_at IS NULL')
      .get(kycPublicId) as { id: number; seller_id: number; status: string } | undefined;

    if (!kyc) {
      throw new ApiError(404, 'KYC_NOT_FOUND', 'KYC submission not found');
    }
    if (input.decision === 'REJECTED' && (!input.remarks || input.remarks.trim().length < 3)) {
      throw new ApiError(400, 'REMARKS_REQUIRED', 'Please provide a clear rejection reason for the document');
    }

    const doc = this.db
      .prepare('SELECT id, document_type, verification_status FROM seller_documents WHERE public_id = ? AND seller_id = ? AND deleted_at IS NULL')
      .get(docPublicId, kyc.seller_id) as { id: number; document_type: string; verification_status: string } | undefined;

    if (!doc) {
      throw new ApiError(404, 'DOCUMENT_NOT_FOUND', 'Seller KYC document not found');
    }

    this.db.transaction(() => {
      this.db
        .prepare(`
          UPDATE seller_documents
          SET verification_status = ?, verified_by = ?, verified_at = datetime('now'),
              remarks = COALESCE(?, remarks), updated_by = ?, updated_at = datetime('now')
          WHERE id = ?
        `)
        .run(input.decision, adminUserId, input.remarks?.trim() || null, adminUserId, doc.id);

      this.db
        .prepare(`
          INSERT INTO kyc_review_history (public_id, seller_kyc_id, action, previous_status, new_status, remarks, reviewed_by)
          VALUES (?, ?, 'NOTE_ADDED', ?, ?, ?, ?)
        `)
        .run(
          generatePublicId('krh'),
          kyc.id,
          kyc.status,
          kyc.status,
          `Document ${doc.document_type} (${docPublicId}) marked ${input.decision}${input.remarks ? `: ${input.remarks.trim()}` : ''}`,
          adminUserId
        );

      this.audit.record({
        actorUserId: adminUserId,
        actorType: 'ADMIN',
        action: `KYC_DOCUMENT_${input.decision}`,
        entityType: 'seller_documents',
        entityId: docPublicId,
        before: { verificationStatus: doc.verification_status },
        after: { verificationStatus: input.decision, remarks: input.remarks },
      });
    })();

    return { kycPublicId, docPublicId, verificationStatus: input.decision };
  }

  reviewKycExtended(
    adminUserId: number,
    kycPublicId: string,
    input: {
      decision: 'VERIFIED' | 'REJECTED' | 'ADDITIONAL_INFO_REQUESTED';
      reason?: string;
    }
  ) {
    const kyc = this.db
      .prepare(`
        SELECT sk.id, sk.seller_id, sk.status, sp.user_id AS seller_user_id
        FROM seller_kyc sk
        JOIN seller_profiles sp ON sp.id = sk.seller_id
        WHERE sk.public_id = ? AND sk.deleted_at IS NULL
      `)
      .get(kycPublicId) as
      | { id: number; seller_id: number; status: string; seller_user_id: number }
      | undefined;

    if (!kyc) {
      throw new ApiError(404, 'KYC_NOT_FOUND', 'KYC submission not found');
    }
    if ((input.decision === 'REJECTED' || input.decision === 'ADDITIONAL_INFO_REQUESTED') && !input.reason) {
      throw new ApiError(400, 'REASON_REQUIRED', 'Reason or instructions message is required');
    }

    this.db.transaction(() => {
      this.db
        .prepare(`
          UPDATE seller_kyc
          SET status = ?,
              verified_by = ?,
              verified_at = CASE WHEN ? = 'VERIFIED' THEN datetime('now') ELSE verified_at END,
              rejection_reason = CASE WHEN ? = 'REJECTED' THEN ? ELSE rejection_reason END,
              additional_info_message = CASE WHEN ? = 'ADDITIONAL_INFO_REQUESTED' THEN ? ELSE additional_info_message END,
              updated_by = ?,
              updated_at = datetime('now')
          WHERE id = ?
        `)
        .run(
          input.decision,
          adminUserId,
          input.decision,
          input.decision,
          input.reason ?? null,
          input.decision,
          input.reason ?? null,
          adminUserId,
          kyc.id
        );

      const profileKycStatus = input.decision === 'ADDITIONAL_INFO_REQUESTED' ? 'PENDING_REVIEW' : input.decision;
      const onboardingStatus =
        input.decision === 'VERIFIED'
          ? 'APPROVED'
          : input.decision === 'REJECTED'
          ? 'REJECTED'
          : 'PENDING_REVIEW';

      this.db
        .prepare(`
          UPDATE seller_profiles
          SET kyc_status = ?, onboarding_status = ?,
              approved_by = CASE WHEN ? = 'VERIFIED' THEN ? ELSE approved_by END,
              approved_at = CASE WHEN ? = 'VERIFIED' THEN datetime('now') ELSE approved_at END,
              updated_by = ?, updated_at = datetime('now')
          WHERE id = ?
        `)
        .run(profileKycStatus, onboardingStatus, input.decision, adminUserId, input.decision, adminUserId, kyc.seller_id);

      this.db
        .prepare(`
          INSERT INTO kyc_review_history (public_id, seller_kyc_id, action, previous_status, new_status, remarks, reviewed_by)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          generatePublicId('krh'),
          kyc.id,
          input.decision,
          kyc.status,
          input.decision,
          input.reason ?? null,
          adminUserId
        );

      this.db
        .prepare(`
          INSERT INTO notifications (public_id, user_id, channel, category, title, body, reference_type, reference_id)
          VALUES (?, ?, 'IN_APP', 'KYC', ?, ?, 'seller_kyc', ?)
        `)
        .run(
          generatePublicId('ntf'),
          kyc.seller_user_id,
          `KYC Status Updated: ${input.decision.replaceAll('_', ' ')}`,
          input.reason || 'Your seller KYC review status has been updated.',
          kycPublicId
        );

      this.audit.record({
        actorUserId: adminUserId,
        actorType: 'ADMIN',
        action: `KYC_${input.decision}`,
        entityType: 'seller_kyc',
        entityId: kycPublicId,
        before: { status: kyc.status },
        after: { status: input.decision, reason: input.reason },
      });
    })();

    return { kycPublicId, status: input.decision };
  }

  listOrdersAdmin(
    pagination: { limit: number; offset: number },
    filters: {
      search?: string;
      status?: string;
      sellerCategory?: string;
      city?: string;
      state?: string;
      brandPublicId?: string;
      modelPublicId?: string;
      minValuePaise?: number;
      maxValuePaise?: number;
      assignedStaffPublicId?: string;
      dateFrom?: string;
      dateTo?: string;
      sortBy?: string;
      sortDir?: string;
    }
  ) {
    const conds: string[] = ['so.deleted_at IS NULL'];
    const params: unknown[] = [];

    if (filters.search) {
      const like = `%${filters.search.trim()}%`;
      conds.push(`(
        so.public_id LIKE ? OR so.order_number LIKE ? OR sp.full_name LIKE ? OR u.mobile_number LIKE ?
        OR EXISTS (
          SELECT 1 FROM sell_order_items soi
          JOIN device_imeis di ON di.device_id = soi.device_id
          WHERE soi.sell_order_id = so.id AND (di.imei_1 LIKE ? OR di.imei_2 LIKE ?)
        )
      )`);
      params.push(like, like, like, like, like, like);
    }
    if (filters.status) {
      conds.push('so.status = ?');
      params.push(filters.status);
    }
    if (filters.sellerCategory) {
      conds.push('sp.seller_category = ?');
      params.push(filters.sellerCategory);
    }
    if (filters.city) {
      conds.push('EXISTS (SELECT 1 FROM seller_addresses sa WHERE sa.seller_id = sp.id AND LOWER(sa.city) = LOWER(?) AND sa.deleted_at IS NULL)');
      params.push(filters.city.trim());
    }
    if (filters.state) {
      conds.push('EXISTS (SELECT 1 FROM seller_addresses sa WHERE sa.seller_id = sp.id AND LOWER(sa.state) = LOWER(?) AND sa.deleted_at IS NULL)');
      params.push(filters.state.trim());
    }
    if (filters.brandPublicId) {
      conds.push(`EXISTS (
        SELECT 1 FROM sell_order_items soi
        JOIN devices d ON d.id = soi.device_id
        JOIN brands b ON b.id = d.brand_id
        WHERE soi.sell_order_id = so.id AND b.public_id = ?
      )`);
      params.push(filters.brandPublicId);
    }
    if (filters.modelPublicId) {
      conds.push(`EXISTS (
        SELECT 1 FROM sell_order_items soi
        JOIN devices d ON d.id = soi.device_id
        JOIN device_models dm ON dm.id = d.model_id
        WHERE soi.sell_order_id = so.id AND dm.public_id = ?
      )`);
      params.push(filters.modelPublicId);
    }
    if (filters.minValuePaise !== undefined && Number.isFinite(filters.minValuePaise)) {
      conds.push('so.expected_total_paise >= ?');
      params.push(filters.minValuePaise);
    }
    if (filters.maxValuePaise !== undefined && Number.isFinite(filters.maxValuePaise)) {
      conds.push('so.expected_total_paise <= ?');
      params.push(filters.maxValuePaise);
    }
    if (filters.assignedStaffPublicId) {
      conds.push('au.public_id = ?');
      params.push(filters.assignedStaffPublicId);
    }
    if (filters.dateFrom) {
      conds.push('date(so.submitted_at) >= date(?)');
      params.push(filters.dateFrom);
    }
    if (filters.dateTo) {
      conds.push('date(so.submitted_at) <= date(?)');
      params.push(filters.dateTo);
    }

    const where = conds.join(' AND ');
    const countRow = this.db
      .prepare(`
        SELECT COUNT(*) AS cnt
        FROM sell_orders so
        JOIN seller_profiles sp ON sp.id = so.seller_id
        JOIN users u ON u.id = sp.user_id
        LEFT JOIN admin_users au ON au.user_id = so.assigned_staff_user_id
        WHERE ${where}
      `)
      .get(...params) as { cnt: number };

    const sortMap: Record<string, string> = {
      createdAt: 'so.submitted_at',
      expectedValue: 'so.expected_total_paise',
      quantity: 'so.total_declared_devices',
      status: 'so.status',
    };
    const sortCol = sortMap[filters.sortBy || 'createdAt'] || 'so.submitted_at';
    const sortDir = filters.sortDir === 'asc' ? 'ASC' : 'DESC';

    const items = this.db
      .prepare(`
        SELECT
          so.public_id AS publicId,
          so.order_number AS orderNumber,
          sp.public_id AS sellerPublicId,
          sp.full_name AS sellerName,
          sp.seller_category AS sellerCategory,
          so.order_type AS orderType,
          so.fulfillment_mode AS fulfillmentMode,
          so.total_declared_devices AS totalDeclaredDevices,
          so.expected_total_paise AS expectedTotalPaise,
          so.seller_expected_total_paise AS sellerExpectedTotalPaise,
          so.final_approved_total_paise AS finalApprovedTotalPaise,
          (SELECT sa.city || ', ' || sa.state FROM seller_addresses sa WHERE sa.seller_id = sp.id AND sa.deleted_at IS NULL ORDER BY sa.is_primary DESC, sa.id ASC LIMIT 1) AS location,
          so.submitted_at AS createdAt,
          so.status,
          so.priority,
          au.public_id AS assignedStaffPublicId,
          COALESCE(au.employee_code, '') AS assignedStaffCode
        FROM sell_orders so
        JOIN seller_profiles sp ON sp.id = so.seller_id
        JOIN users u ON u.id = sp.user_id
        LEFT JOIN admin_users au ON au.user_id = so.assigned_staff_user_id
        WHERE ${where}
        ORDER BY ${sortCol} ${sortDir}
        LIMIT ? OFFSET ?
      `)
      .all(...params, pagination.limit, pagination.offset);

    return { items, total: countRow.cnt };
  }

  getOrderDetailFull(orderPublicId: string) {
    const order = this.db
      .prepare(`
        SELECT so.id, so.public_id AS publicId, so.order_number AS orderNumber,
               so.seller_id AS sellerId, sp.public_id AS sellerPublicId,
               sp.full_name AS sellerName, sp.seller_category AS sellerCategory,
               sp.kyc_status AS sellerKycStatus, u.mobile_number AS sellerMobile, u.email AS sellerEmail,
               so.order_type AS orderType, so.fulfillment_mode AS fulfillmentMode,
               so.status, so.priority, so.version, so.total_declared_devices AS totalDeclaredDevices,
               so.expected_total_paise AS expectedTotalPaise,
               so.seller_expected_total_paise AS sellerExpectedTotalPaise,
               so.final_approved_total_paise AS finalApprovedTotalPaise,
               so.seller_notes AS sellerNotes, so.submitted_at AS submittedAt,
               so.dispatch_authorized_at AS dispatchAuthorizedAt,
               so.closed_at AS closedAt, so.cancelled_at AS cancelledAt,
               so.cancellation_reason AS cancellationReason,
               au.public_id AS assignedStaffPublicId, au.employee_code AS assignedStaffCode,
               au_ver.public_id AS verificationStaffPublicId, au_ver.employee_code AS verificationStaffCode,
               au_pur.public_id AS purchaseExecutivePublicId, au_pur.employee_code AS purchaseExecutiveCode,
               au_ins.public_id AS inspectorStaffPublicId, au_ins.employee_code AS inspectorStaffCode,
               au_acc.public_id AS accountsStaffPublicId, au_acc.employee_code AS accountsStaffCode,
               cp.public_id AS checkpointPublicId, cp.name AS checkpointName, cp.city AS checkpointCity
        FROM sell_orders so
        JOIN seller_profiles sp ON sp.id = so.seller_id
        JOIN users u ON u.id = sp.user_id
        LEFT JOIN admin_users au ON au.user_id = so.assigned_staff_user_id
        LEFT JOIN admin_users au_ver ON au_ver.user_id = so.verification_staff_user_id
        LEFT JOIN admin_users au_pur ON au_pur.user_id = so.purchase_executive_user_id
        LEFT JOIN admin_users au_ins ON au_ins.user_id = so.inspector_staff_user_id
        LEFT JOIN admin_users au_acc ON au_acc.user_id = so.accounts_staff_user_id
        LEFT JOIN checkpoints cp ON cp.id = so.assigned_checkpoint_id
        WHERE so.public_id = ? AND so.deleted_at IS NULL
      `)
      .get(orderPublicId) as Record<string, unknown> | undefined;

    if (!order) {
      throw new ApiError(404, 'ORDER_NOT_FOUND', 'Sell order not found');
    }

    const orderId = Number(order.id);
    const sellerId = Number(order.sellerId);

    const items = this.db
      .prepare(`
        SELECT soi.id AS internalItemId, soi.public_id AS itemPublicId, d.id AS internalDeviceId,
               d.public_id AS devicePublicId, b.name AS brandName, dm.model_name AS modelName,
               dv.ram_gb AS ramGb, dv.storage_gb AS storageGb, dv.color,
               dv.base_procurement_price_paise AS basePricePaise,
               di.imei_1 AS imei1, di.imei_2 AS imei2,
               d.serial_number AS serialNumber, d.network_compatibility AS networkCompatibility,
               d.purchase_date AS purchaseDate, d.original_purchase_price_paise AS originalPurchasePricePaise,
               d.expected_price_paise AS deviceExpectedPricePaise,
               d.ocr_extracted_imei1 AS ocrExtractedImei1, d.ocr_extracted_imei2 AS ocrExtractedImei2,
               d.ocr_confirmed_by_seller AS ocrConfirmedBySeller,
               d.review_status AS reviewStatus, d.review_remarks AS reviewRemarks,
               d.is_suspicious AS isSuspicious, d.suspicious_reason AS suspiciousReason,
               d.declared_condition_grade AS declaredConditionGrade,
               d.box_available AS boxAvailable, d.bill_available AS billAvailable, d.charger_available AS chargerAvailable,
               dc.screen_condition AS screenCondition, dc.body_condition AS bodyCondition,
               dc.display_condition AS displayCondition, dc.touch_condition AS touchCondition,
               dc.battery_condition AS batteryCondition, dc.body_grade AS bodyGrade,
               dc.back_glass_condition AS backGlassCondition, dc.component_checks_json AS componentChecksJson,
               dc.water_damage AS waterDamage, dc.repair_history AS repairHistory,
               dc.additional_remarks AS additionalRemarks,
               dc.battery_health_pct AS declaredBatteryPct, dc.power_on AS powerOn,
               dc.icloud_frp_clear AS icloudFrpClear,
               soi.item_status AS itemStatus, soi.version, soi.rejection_reason AS rejectionReason,
               soi.investigation_reason AS investigationReason,
               soi.initial_quote_paise AS initialQuotePaise,
               soi.seller_expected_price_paise AS sellerExpectedPricePaise,
               soi.current_offer_paise AS currentOfferPaise, soi.approved_price_paise AS approvedPricePaise,
               pi.final_price_paise AS purchasedFinalPricePaise,
               pi.net_payable_paise AS purchasedNetPayablePaise,
               pur.public_id AS purchasePublicId, pur.purchase_number AS purchaseNumber, pur.status AS purchaseStatus,
               COALESCE((SELECT SUM(pa.allocated_amount_paise) FROM payment_allocations pa JOIN payment_records pr ON pr.id = pa.payment_record_id WHERE pa.purchase_item_id = pi.id AND pr.status = 'COMPLETED'), 0) AS paidAmountPaise
        FROM sell_order_items soi
        JOIN devices d ON d.id = soi.device_id
        JOIN brands b ON b.id = d.brand_id
        JOIN device_models dm ON dm.id = d.model_id
        JOIN device_variants dv ON dv.id = d.variant_id
        JOIN device_imeis di ON di.device_id = d.id
        LEFT JOIN device_conditions dc ON dc.device_id = d.id
        LEFT JOIN purchase_items pi ON pi.sell_order_item_id = soi.id
        LEFT JOIN purchase_records pur ON pur.id = pi.purchase_record_id
        WHERE soi.sell_order_id = ?
      `)
      .all(orderId) as Array<Record<string, unknown>>;

    const itemPhotos = this.db
      .prepare(`
        SELECT dimg.public_id AS publicId, d.public_id AS devicePublicId,
               dimg.image_type AS imageType, sf.public_id AS filePublicId,
               sf.original_filename AS originalFilename
        FROM device_images dimg
        JOIN devices d ON d.id = dimg.device_id
        JOIN sell_order_items soi ON soi.device_id = d.id
        JOIN stored_files sf ON sf.id = dimg.storage_file_id
        WHERE soi.sell_order_id = ? AND dimg.deleted_at IS NULL
      `)
      .all(orderId) as Array<Record<string, unknown>>;

    const rawOffers = this.db
      .prepare(`
        SELECT po.public_id AS offerPublicId, soi.public_id AS itemPublicId,
               po.offer_round AS offerRound, po.offer_stage AS offerStage,
               po.offered_amount_paise AS offeredAmountPaise, po.valid_until AS validUntil,
               po.status, po.remarks, po.pricing_breakdown_json AS pricingBreakdownJson,
               po.created_at AS createdAt
        FROM price_offers po
        JOIN sell_order_items soi ON soi.id = po.sell_order_item_id
        WHERE po.sell_order_id = ?
        ORDER BY po.id DESC
      `)
      .all(orderId) as Array<Record<string, unknown>>;

    const offers = rawOffers.map(({ pricingBreakdownJson, ...rest }) => {
      let pricingBreakdown: unknown = null;
      try {
        pricingBreakdown = pricingBreakdownJson ? JSON.parse(String(pricingBreakdownJson)) : null;
      } catch {
        pricingBreakdown = null;
      }
      return { ...rest, pricingBreakdown };
    });

    const clarifications = this.db
      .prepare(`
        SELECT oc.public_id AS publicId, po.public_id AS offerPublicId, soi.public_id AS itemPublicId,
               oc.question, oc.response_text AS responseText, oc.status,
               oc.responded_at AS respondedAt, oc.created_at AS createdAt
        FROM offer_clarifications oc
        JOIN price_offers po ON po.id = oc.price_offer_id
        JOIN sell_order_items soi ON soi.id = oc.sell_order_item_id
        WHERE oc.sell_order_id = ?
        ORDER BY oc.id DESC
      `)
      .all(orderId);

    const rawInspections = this.db
      .prepare(`
        SELECT ins.public_id AS publicId, soi.public_id AS itemPublicId,
               ins.inspection_stage AS inspectionStage, ins.physical_grade AS physicalGrade,
               ins.functional_checklist_json AS functionalChecklistJson,
               ins.component_results_json AS componentResultsJson,
               ins.inspection_photo_file_ids_json AS inspectionPhotoFileIdsJson,
               ins.verified_imei_1 AS verifiedImei1, ins.verified_imei_2 AS verifiedImei2,
               ins.imei_matched AS imeiMatched, ins.lock_check_passed AS lockCheckPassed,
               ins.battery_health_pct AS batteryHealthPct, ins.display_status AS displayStatus,
               ins.camera_status AS cameraStatus, ins.network_status AS networkStatus,
               ins.repair_history_notes AS repairHistoryNotes,
               ins.is_suspicious AS isSuspicious, ins.suspicious_reason AS suspiciousReason,
               ins.recommended_deduction_paise AS recommendedDeductionPaise,
               ins.recommended_price_paise AS recommendedPricePaise,
               ins.status, ins.notes, ins.inspected_at AS inspectedAt
        FROM device_inspections ins
        JOIN sell_order_items soi ON soi.id = ins.sell_order_item_id
        WHERE soi.sell_order_id = ?
        ORDER BY ins.id DESC
      `)
      .all(orderId) as Array<Record<string, unknown>>;

    const inspections = rawInspections.map(({ inspectionPhotoFileIdsJson, componentResultsJson, ...rest }) => {
      let componentResults: Record<string, unknown> = {};
      let photoIds: string[] = [];
      try {
        componentResults = componentResultsJson ? JSON.parse(String(componentResultsJson)) : {};
      } catch {
        componentResults = {};
      }
      try {
        photoIds = inspectionPhotoFileIdsJson ? JSON.parse(String(inspectionPhotoFileIdsJson)) : [];
      } catch {
        photoIds = [];
      }
      return {
        ...rest,
        componentResults,
        photos: photoIds.map((fid) => ({
          filePublicId: fid,
          signedUrl: this.storage.createSignedDownloadUrl(String(fid), 600).url,
        })),
      };
    });

    const shipments = this.db
      .prepare(`
        SELECT sh.public_id AS publicId, sh.shipment_number AS shipmentNumber,
               sh.shipment_mode AS shipmentMode, sh.awb_number AS awbNumber,
               sh.tracking_url AS trackingUrl, sh.status,
               sh.dispatched_at AS dispatchedAt, sh.delivered_at AS deliveredAt,
               cp.name AS checkpointName
        FROM shipments sh
        LEFT JOIN checkpoints cp ON cp.id = sh.checkpoint_id
        WHERE sh.sell_order_id = ?
        ORDER BY sh.id DESC
      `)
      .all(orderId);

    const receivingRecords = this.db
      .prepare(`
        SELECT rcv.public_id AS publicId, soi.public_id AS itemPublicId,
               rcv.package_seal_intact AS packageSealIntact, rcv.physical_match AS physicalMatch,
               rcv.received_at AS receivedAt, rcv.notes, cp.name AS checkpointName
        FROM device_receiving_records rcv
        JOIN sell_order_items soi ON soi.id = rcv.sell_order_item_id
        JOIN checkpoints cp ON cp.id = rcv.checkpoint_id
        WHERE soi.sell_order_id = ?
      `)
      .all(orderId);

    const kyc = this.db
      .prepare(`
        SELECT public_id AS publicId, kyc_method AS kycMethod, verification_reference AS verificationReference,
               status, verified_at AS verifiedAt
        FROM seller_kyc WHERE seller_id = ? AND deleted_at IS NULL ORDER BY id DESC LIMIT 1
      `)
      .get(sellerId);

    const purchases = this.db
      .prepare(`
        SELECT public_id AS publicId, purchase_number AS purchaseNumber,
               total_items AS totalItems, total_amount_paise AS totalAmountPaise,
               status, approved_at AS approvedAt, completed_at AS completedAt
        FROM purchase_records WHERE sell_order_id = ?
        ORDER BY id DESC
      `)
      .all(orderId) as Array<{ publicId: string }>;
    const purchase = purchases[0] || null;

    const payments = this.db
      .prepare(`
        SELECT pr.public_id AS publicId, pr.payment_reference AS paymentReference,
               pur.purchase_number AS purchaseNumber,
               pr.payment_mode AS paymentMode, pr.amount_paise AS amountPaise,
               pr.status, pr.paid_at AS paidAt
        FROM payment_records pr
        JOIN purchase_records pur ON pur.id = pr.purchase_record_id
        WHERE pur.sell_order_id = ?
        ORDER BY pr.id DESC
      `)
      .all(orderId);

    const documents = this.db
      .prepare(`
        SELECT public_id AS publicId, document_number AS documentNumber,
               document_type AS documentType, status, generated_at AS generatedAt
        FROM documents WHERE sell_order_id = ?
           OR purchase_record_id IN (SELECT id FROM purchase_records WHERE sell_order_id = ?)
        ORDER BY id DESC
      `)
      .all(orderId, orderId);

    const rawRejections = this.db
      .prepare(`
        SELECT dr.public_id AS publicId, soi.public_id AS itemPublicId,
               dr.rejection_reason AS rejectionReason, dr.evidence_file_ids_json AS evidenceFileIdsJson,
               dr.return_required AS returnRequired, dr.return_courier_name AS returnCourierName,
               dr.return_awb_number AS returnAwbNumber, dr.return_tracking_url AS returnTrackingUrl,
               dr.return_status AS returnStatus, dr.closure_status AS closureStatus,
               dr.notified_at AS notifiedAt, dr.closed_at AS closedAt, dr.created_at AS createdAt
        FROM device_rejections dr
        JOIN sell_order_items soi ON soi.id = dr.sell_order_item_id
        WHERE dr.sell_order_id = ?
        ORDER BY dr.id DESC
      `)
      .all(orderId) as Array<Record<string, unknown>>;

    const deviceRejections = rawRejections.map(({ evidenceFileIdsJson, ...rest }) => {
      let ids: string[] = [];
      try {
        ids = evidenceFileIdsJson ? JSON.parse(String(evidenceFileIdsJson)) : [];
      } catch {
        ids = [];
      }
      return {
        ...rest,
        returnRequired: rest.returnRequired === 1,
        evidencePhotos: ids.map((fid) => ({
          filePublicId: fid,
          signedUrl: this.storage.createSignedDownloadUrl(String(fid), 600).url,
        })),
      };
    });

    const disputes = this.db
      .prepare(`
        SELECT od.public_id AS publicId, soi.public_id AS itemPublicId,
               od.dispute_type AS disputeType, od.reason, od.status,
               od.resolution_notes AS resolutionNotes, st.public_id AS ticketPublicId,
               st.ticket_number AS ticketNumber, od.resolved_at AS resolvedAt, od.created_at AS createdAt
        FROM order_disputes od
        LEFT JOIN sell_order_items soi ON soi.id = od.sell_order_item_id
        LEFT JOIN support_tickets st ON st.id = od.support_ticket_id
        WHERE od.sell_order_id = ?
        ORDER BY od.id DESC
      `)
      .all(orderId);

    const assignmentHistory = this.db
      .prepare(`
        SELECT oah.public_id AS publicId, oah.assignment_role AS assignmentRole,
               prev_au.employee_code AS previousStaffCode, new_au.employee_code AS newStaffCode,
               by_au.employee_code AS assignedByCode, oah.reason, oah.created_at AS createdAt
        FROM order_assignment_history oah
        LEFT JOIN admin_users prev_au ON prev_au.user_id = oah.previous_staff_user_id
        LEFT JOIN admin_users new_au ON new_au.user_id = oah.new_staff_user_id
        LEFT JOIN admin_users by_au ON by_au.user_id = oah.assigned_by
        WHERE oah.sell_order_id = ?
        ORDER BY oah.id DESC
      `)
      .all(orderId);

    const timeline = this.db
      .prepare(`
        SELECT from_status AS fromStatus, to_status AS toStatus,
               change_reason AS changeReason, created_at AS createdAt
        FROM order_status_history WHERE sell_order_id = ? ORDER BY id ASC
      `)
      .all(orderId);

    const itemStatusHistory = this.db
      .prepare(`
        SELECT soi.public_id AS itemPublicId, ish.from_status AS fromStatus, ish.to_status AS toStatus,
               ish.change_reason AS changeReason, ish.created_at AS createdAt
        FROM item_status_history ish
        JOIN sell_order_items soi ON soi.id = ish.sell_order_item_id
        WHERE ish.sell_order_id = ?
        ORDER BY ish.id ASC
      `)
      .all(orderId);

    const internalNotes = this.db
      .prepare(`
        SELECT n.public_id AS publicId, n.note_body AS noteBody, n.created_at AS createdAt,
               COALESCE(au.employee_code, u.email) AS authorName
        FROM internal_notes n
        JOIN users u ON u.id = n.author_user_id
        LEFT JOIN admin_users au ON au.user_id = u.id
        WHERE n.entity_type = 'ORDER' AND n.entity_public_id = ?
        ORDER BY n.id DESC
      `)
      .all(orderPublicId);

    const { id: _id, sellerId: _sid, ...publicOrder } = order;
    return {
      order: publicOrder,
      items: items.map(({ internalItemId: _ii, internalDeviceId: _idv, ...rest }) => rest),
      photos: itemPhotos.map((p) => ({
        ...p,
        signedUrl: this.storage.createSignedDownloadUrl(String(p.filePublicId), 600).url,
      })),
      kyc: kyc || null,
      offers,
      clarifications,
      inspections,
      logistics: { shipments, receivingRecords },
      purchase,
      purchases,
      payments,
      documents,
      deviceRejections,
      disputes,
      assignmentHistory,
      timeline,
      itemStatusHistory,
      internalNotes,
    };
  }

  assignOrderStaffAndPriority(
    adminUserId: number,
    orderPublicId: string,
    input: {
      priority?: 'LOW' | 'NORMAL' | 'HIGH' | 'URGENT';
      assignedStaffPublicId?: string | null;
      assignmentRole?: 'PRIMARY_HANDLER' | 'VERIFICATION_STAFF' | 'PURCHASE_EXECUTIVE' | 'INSPECTION_STAFF' | 'ACCOUNTS_STAFF';
      reason?: string;
      expectedVersion?: number;
    }
  ) {
    const order = this.db
      .prepare(`
        SELECT id, priority, version,
               assigned_staff_user_id, verification_staff_user_id,
               purchase_executive_user_id, inspector_staff_user_id, accounts_staff_user_id
        FROM sell_orders WHERE public_id = ? AND deleted_at IS NULL
      `)
      .get(orderPublicId) as
      | {
          id: number;
          priority: string;
          version: number;
          assigned_staff_user_id: number | null;
          verification_staff_user_id: number | null;
          purchase_executive_user_id: number | null;
          inspector_staff_user_id: number | null;
          accounts_staff_user_id: number | null;
        }
      | undefined;
    if (!order) throw new ApiError(404, 'ORDER_NOT_FOUND', 'Order not found');
    if (input.expectedVersion !== undefined && order.version !== input.expectedVersion) {
      throw new ApiError(
        409,
        'CONCURRENT_MODIFICATION',
        `Order ${orderPublicId} was modified concurrently (expected v${input.expectedVersion}, actual v${order.version})`
      );
    }

    let staffUserId: number | null | undefined = undefined;
    if (input.assignedStaffPublicId === null) {
      staffUserId = null;
    } else if (input.assignedStaffPublicId) {
      const staff = this.db
        .prepare('SELECT user_id FROM admin_users WHERE public_id = ? AND is_active = 1')
        .get(input.assignedStaffPublicId) as { user_id: number } | undefined;
      if (!staff) throw new ApiError(404, 'STAFF_NOT_FOUND', 'Admin staff member not found');
      staffUserId = staff.user_id;
    }

    const roleSlot = input.assignmentRole || 'PRIMARY_HANDLER';
    const columnByRole: Record<string, keyof typeof order> = {
      PRIMARY_HANDLER: 'assigned_staff_user_id',
      VERIFICATION_STAFF: 'verification_staff_user_id',
      PURCHASE_EXECUTIVE: 'purchase_executive_user_id',
      INSPECTION_STAFF: 'inspector_staff_user_id',
      ACCOUNTS_STAFF: 'accounts_staff_user_id',
    };
    const dbCol = columnByRole[roleSlot];

    this.db.transaction(() => {
      if (staffUserId !== undefined) {
        const previousVal = order[dbCol] as number | null;
        this.db
          .prepare(`
            UPDATE sell_orders
            SET priority = COALESCE(?, priority),
                ${dbCol} = ?,
                version = version + 1,
                updated_by = ?, updated_at = datetime('now')
            WHERE id = ?
          `)
          .run(input.priority ?? null, staffUserId, adminUserId, order.id);

        this.db
          .prepare(`
            INSERT INTO order_assignment_history (
              public_id, sell_order_id, assignment_role, previous_staff_user_id, new_staff_user_id, assigned_by, reason
            ) VALUES (?, ?, ?, ?, ?, ?, ?)
          `)
          .run(
            generatePublicId('asn'),
            order.id,
            roleSlot,
            previousVal,
            staffUserId,
            adminUserId,
            input.reason?.trim() ?? null
          );
      } else {
        this.db
          .prepare(`
            UPDATE sell_orders
            SET priority = COALESCE(?, priority),
                version = version + 1,
                updated_by = ?, updated_at = datetime('now')
            WHERE id = ?
          `)
          .run(input.priority ?? null, adminUserId, order.id);
      }

      this.audit.record({
        actorUserId: adminUserId,
        actorType: 'ADMIN',
        action: 'ORDER_ASSIGNMENT_UPDATED',
        entityType: 'sell_orders',
        entityId: orderPublicId,
        after: { ...input, assignmentRole: roleSlot },
      });
    })();

    return { orderPublicId, updated: true, version: order.version + 1 };
  }

  transitionOrderStatus(
    adminUserId: number,
    orderPublicId: string,
    input: { toStatus: string; reason: string; expectedVersion?: number }
  ) {
    const order = this.db
      .prepare(`
        SELECT so.id, so.public_id, so.order_number, so.status, so.version, sp.user_id AS sellerUserId
        FROM sell_orders so
        JOIN seller_profiles sp ON sp.id = so.seller_id
        WHERE so.public_id = ? AND so.deleted_at IS NULL
      `)
      .get(orderPublicId) as
      | { id: number; public_id: string; order_number: string; status: string; version: number; sellerUserId: number }
      | undefined;

    if (!order) throw new ApiError(404, 'ORDER_NOT_FOUND', 'Order not found');
    if (input.expectedVersion !== undefined && order.version !== input.expectedVersion) {
      throw new ApiError(
        409,
        'CONCURRENT_MODIFICATION',
        `Order ${orderPublicId} was modified concurrently (expected v${input.expectedVersion}, actual v${order.version})`
      );
    }

    const allowedStates = new Set([
      ...this.settings.getJson<string[]>('orders.lifecycle_states', []),
      'UNDER_REVIEW', 'OFFER_SENT', 'PARTIALLY_ACCEPTED', 'ACCEPTED',
      'DISPATCHED', 'RECEIVED_AT_CHECKPOINT', 'INSPECTION_IN_PROGRESS',
      'FINAL_OFFER_PENDING', 'APPROVED_FOR_PURCHASE', 'COMPLETED', 'PARTIAL_PURCHASE',
    ]);
    if (!allowedStates.has(input.toStatus)) {
      throw new ApiError(400, 'INVALID_ORDER_STATUS', `Unsupported order lifecycle status: ${input.toStatus}`);
    }

    if (['CLOSED', 'PURCHASE_COMPLETED', 'COMPLETED'].includes(input.toStatus)) {
      const requireSignedDocs = this.settings.getBoolean('orders.require_signed_docs_for_completion', true);
      if (requireSignedDocs) {
        const signedDoc = this.db
          .prepare(`
            SELECT d.id FROM documents d
            LEFT JOIN purchase_records pr ON pr.id = d.purchase_record_id
            WHERE d.status = 'SIGNED' AND (d.sell_order_id = ? OR pr.sell_order_id = ?)
            LIMIT 1
          `)
          .get(order.id, order.id);
        if (!signedDoc) {
          throw new ApiError(
            400,
            'SIGNED_DOCUMENTATION_REQUIRED',
            'Signed legal procurement document is required before closing or completing order'
          );
        }
      }
    }

    this.db.transaction(() => {
      this.db
        .prepare(`
          UPDATE sell_orders
          SET status = ?,
              dispatch_authorized_at = CASE WHEN ? = 'DISPATCH_AUTHORIZED' THEN datetime('now') ELSE dispatch_authorized_at END,
              closed_at = CASE WHEN ? IN ('CLOSED', 'PURCHASE_COMPLETED') THEN datetime('now') ELSE closed_at END,
              cancelled_at = CASE WHEN ? = 'CANCELLED' THEN datetime('now') ELSE cancelled_at END,
              cancellation_reason = CASE WHEN ? = 'CANCELLED' THEN ? ELSE cancellation_reason END,
              version = version + 1,
              updated_by = ?, updated_at = datetime('now')
          WHERE id = ?
        `)
        .run(
          input.toStatus,
          input.toStatus,
          input.toStatus,
          input.toStatus,
          input.toStatus,
          input.reason.trim(),
          adminUserId,
          order.id
        );

      this.db
        .prepare(`
          INSERT INTO order_status_history (sell_order_id, from_status, to_status, changed_by, change_reason)
          VALUES (?, ?, ?, ?, ?)
        `)
        .run(order.id, order.status, input.toStatus, adminUserId, input.reason.trim());

      this.db
        .prepare(`
          INSERT INTO notifications (public_id, user_id, channel, category, title, body, reference_type, reference_id)
          VALUES (?, ?, 'IN_APP', 'ORDER', ?, ?, 'sell_orders', ?)
        `)
        .run(
          generatePublicId('ntf'),
          order.sellerUserId,
          `Order ${order.order_number}: ${input.toStatus.replaceAll('_', ' ')}`,
          input.reason.trim(),
          orderPublicId
        );

      this.audit.record({
        actorUserId: adminUserId,
        actorType: 'ADMIN',
        action: 'ORDER_STATUS_TRANSITIONED',
        entityType: 'sell_orders',
        entityId: orderPublicId,
        before: { status: order.status },
        after: { status: input.toStatus, reason: input.reason.trim() },
      });
    })();

    return { orderPublicId, status: input.toStatus, version: order.version + 1 };
  }

  authorizeDispatch(
    adminUserId: number,
    orderPublicId: string,
    input: { checkpointPublicId?: string; itemPublicIds?: string[]; notes?: string; expectedVersion?: number }
  ) {
    const order = this.db
      .prepare(`
        SELECT so.id, so.order_number, so.status, so.version, so.assigned_checkpoint_id, sp.user_id AS sellerUserId
        FROM sell_orders so
        JOIN seller_profiles sp ON sp.id = so.seller_id
        WHERE so.public_id = ? AND so.deleted_at IS NULL
      `)
      .get(orderPublicId) as
      | {
          id: number;
          order_number: string;
          status: string;
          version: number;
          assigned_checkpoint_id: number | null;
          sellerUserId: number;
        }
      | undefined;

    if (!order) throw new ApiError(404, 'ORDER_NOT_FOUND', 'Order not found');
    if (input.expectedVersion !== undefined && order.version !== input.expectedVersion) {
      throw new ApiError(409, 'CONCURRENT_MODIFICATION', 'Order modified concurrently');
    }

    let checkpointId = order.assigned_checkpoint_id;
    if (input.checkpointPublicId) {
      const cp = this.db.prepare('SELECT id FROM checkpoints WHERE public_id = ? AND is_active = 1').get(input.checkpointPublicId) as
        | { id: number }
        | undefined;
      if (!cp) throw new ApiError(404, 'CHECKPOINT_NOT_FOUND', 'Checkpoint not found');
      checkpointId = cp.id;
    }

    return this.db.transaction(() => {
      const allItems = this.db
        .prepare('SELECT id, public_id, item_status FROM sell_order_items WHERE sell_order_id = ?')
        .all(order.id) as Array<{ id: number; public_id: string; item_status: string }>;

      const targetItems = input.itemPublicIds?.length
        ? allItems.filter((i) => input.itemPublicIds!.includes(i.public_id))
        : allItems.filter((i) => i.item_status === 'SELLER_ACCEPTED');

      if (targetItems.length === 0) {
        throw new ApiError(400, 'NO_ACCEPTED_ITEMS_FOR_DISPATCH', 'At least one seller-accepted item is required to authorize dispatch');
      }

      for (const it of targetItems) {
        if (!['SELLER_ACCEPTED', 'DISPATCH_AUTHORIZED'].includes(it.item_status)) {
          throw new ApiError(400, 'ITEM_NOT_SELLER_ACCEPTED', `Item ${it.public_id} is in ${it.item_status} and cannot be authorized for dispatch`);
        }
        this.db
          .prepare("UPDATE sell_order_items SET item_status = 'DISPATCH_AUTHORIZED', version = version + 1, updated_by = ?, updated_at = datetime('now') WHERE id = ?")
          .run(adminUserId, it.id);
        this.db
          .prepare(`
            INSERT INTO item_status_history (sell_order_id, sell_order_item_id, from_status, to_status, changed_by, change_reason)
            VALUES (?, ?, ?, 'DISPATCH_AUTHORIZED', ?, ?)
          `)
          .run(order.id, it.id, it.item_status, adminUserId, input.notes?.trim() || 'Dispatch authorized by admin');
      }

      this.db
        .prepare(`
          UPDATE sell_orders
          SET status = 'DISPATCH_AUTHORIZED',
              assigned_checkpoint_id = COALESCE(?, assigned_checkpoint_id),
              dispatch_authorized_at = datetime('now'),
              version = version + 1, updated_by = ?, updated_at = datetime('now')
          WHERE id = ?
        `)
        .run(checkpointId, adminUserId, order.id);

      this.db
        .prepare(`
          INSERT INTO order_status_history (sell_order_id, from_status, to_status, changed_by, change_reason)
          VALUES (?, ?, 'DISPATCH_AUTHORIZED', ?, ?)
        `)
        .run(order.id, order.status, adminUserId, input.notes?.trim() || 'Admin authorized device dispatch');

      this.db
        .prepare(`
          INSERT INTO notifications (public_id, user_id, channel, category, title, body, reference_type, reference_id)
          VALUES (?, ?, 'IN_APP', 'LOGISTICS', ?, ?, 'sell_orders', ?)
        `)
        .run(
          generatePublicId('ntf'),
          order.sellerUserId,
          `Dispatch Authorized: ${order.order_number}`,
          `You may now dispatch ${targetItems.length} accepted device(s) to the assigned checkpoint.`,
          orderPublicId
        );

      return { orderPublicId, status: 'DISPATCH_AUTHORIZED', authorizedItems: targetItems.length };
    })();
  }

  holdItemUnderInvestigation(
    adminUserId: number,
    orderPublicId: string,
    itemPublicId: string,
    input: { reason: string; expectedVersion?: number }
  ) {
    const order = this.db
      .prepare('SELECT id, order_number, version, seller_id FROM sell_orders WHERE public_id = ? AND deleted_at IS NULL')
      .get(orderPublicId) as { id: number; order_number: string; version: number; seller_id: number } | undefined;
    if (!order) throw new ApiError(404, 'ORDER_NOT_FOUND', 'Order not found');
    if (input.expectedVersion !== undefined && order.version !== input.expectedVersion) {
      throw new ApiError(409, 'CONCURRENT_MODIFICATION', 'Order modified concurrently');
    }

    const item = this.db
      .prepare('SELECT id, device_id, item_status FROM sell_order_items WHERE public_id = ? AND sell_order_id = ?')
      .get(itemPublicId, order.id) as { id: number; device_id: number; item_status: string } | undefined;
    if (!item) throw new ApiError(404, 'ORDER_ITEM_NOT_FOUND', 'Order item not found');

    const purchased = this.db.prepare('SELECT id FROM purchase_items WHERE sell_order_item_id = ?').get(item.id);
    if (purchased) {
      throw new ApiError(409, 'ITEM_ALREADY_PURCHASED', 'Cannot hold an already-purchased item under investigation');
    }

    return this.db.transaction(() => {
      this.db
        .prepare(`
          UPDATE sell_order_items
          SET item_status = 'UNDER_INVESTIGATION', investigation_reason = ?,
              version = version + 1, updated_by = ?, updated_at = datetime('now')
          WHERE id = ?
        `)
        .run(input.reason.trim(), adminUserId, item.id);

      this.db
        .prepare(`
          INSERT INTO item_status_history (sell_order_id, sell_order_item_id, from_status, to_status, changed_by, change_reason)
          VALUES (?, ?, ?, 'UNDER_INVESTIGATION', ?, ?)
        `)
        .run(order.id, item.id, item.item_status, adminUserId, input.reason.trim());

      this.db
        .prepare("UPDATE sell_orders SET version = version + 1, updated_by = ?, updated_at = datetime('now') WHERE id = ?")
        .run(adminUserId, order.id);

      this.audit.record({
        actorUserId: adminUserId,
        actorType: 'ADMIN',
        action: 'ITEM_UNDER_INVESTIGATION',
        entityType: 'sell_order_items',
        entityId: itemPublicId,
        before: { itemStatus: item.item_status },
        after: { itemStatus: 'UNDER_INVESTIGATION', reason: input.reason.trim() },
      });

      return { itemPublicId, itemStatus: 'UNDER_INVESTIGATION' };
    })();
  }

  resolveItemInvestigation(
    adminUserId: number,
    orderPublicId: string,
    itemPublicId: string,
    input: {
      outcome: 'APPROVE_FOR_PURCHASE_READY' | 'REJECT';
      notes: string;
      returnRequired?: boolean;
      evidenceFileIds?: string[];
      expectedVersion?: number;
    }
  ) {
    if (input.outcome === 'REJECT') {
      return this.rejectOrderItem(adminUserId, orderPublicId, itemPublicId, {
        reason: input.notes,
        returnRequired: input.returnRequired ?? true,
        evidenceFileIds: input.evidenceFileIds,
        expectedVersion: input.expectedVersion,
      });
    }

    const order = this.db
      .prepare('SELECT id, version FROM sell_orders WHERE public_id = ? AND deleted_at IS NULL')
      .get(orderPublicId) as { id: number; version: number } | undefined;
    if (!order) throw new ApiError(404, 'ORDER_NOT_FOUND', 'Order not found');
    if (input.expectedVersion !== undefined && order.version !== input.expectedVersion) {
      throw new ApiError(409, 'CONCURRENT_MODIFICATION', 'Order modified concurrently');
    }

    const item = this.db
      .prepare('SELECT id, device_id, item_status FROM sell_order_items WHERE public_id = ? AND sell_order_id = ?')
      .get(itemPublicId, order.id) as { id: number; device_id: number; item_status: string } | undefined;
    if (!item) throw new ApiError(404, 'ORDER_ITEM_NOT_FOUND', 'Order item not found');

    const latestFinalAccepted = this.db
      .prepare("SELECT id FROM price_offers WHERE sell_order_item_id = ? AND offer_stage IN ('POST_INSPECTION', 'REVISED') AND status = 'ACCEPTED' ORDER BY id DESC LIMIT 1")
      .get(item.id);
    const nextStatus = latestFinalAccepted ? 'FINAL_APPROVED_BY_SELLER' : 'INSPECTION_PASSED';

    return this.db.transaction(() => {
      this.db
        .prepare("UPDATE devices SET is_suspicious = 0, suspicious_reason = NULL, review_status = 'INITIAL_APPROVED', updated_by = ?, updated_at = datetime('now') WHERE id = ?")
        .run(adminUserId, item.device_id);

      this.db
        .prepare("UPDATE sell_order_items SET item_status = ?, investigation_reason = ?, version = version + 1, updated_by = ?, updated_at = datetime('now') WHERE id = ?")
        .run(nextStatus, `Cleared: ${input.notes.trim()}`, adminUserId, item.id);

      this.db
        .prepare(`
          INSERT INTO item_status_history (sell_order_id, sell_order_item_id, from_status, to_status, changed_by, change_reason)
          VALUES (?, ?, ?, ?, ?, ?)
        `)
        .run(order.id, item.id, item.item_status, nextStatus, adminUserId, `Investigation cleared: ${input.notes.trim()}`);

      this.db
        .prepare("UPDATE sell_orders SET version = version + 1, updated_by = ?, updated_at = datetime('now') WHERE id = ?")
        .run(adminUserId, order.id);

      return { itemPublicId, itemStatus: nextStatus };
    })();
  }

  rejectOrderItem(
    adminUserId: number,
    orderPublicId: string,
    itemPublicId: string,
    input: {
      reason: string;
      inspectionPublicId?: string;
      evidenceFileIds?: string[];
      returnRequired: boolean;
      returnCourierName?: string;
      returnAwbNumber?: string;
      returnTrackingUrl?: string;
      expectedVersion?: number;
    }
  ) {
    const order = this.db
      .prepare(`
        SELECT so.id, so.order_number, so.version, sp.user_id AS sellerUserId
        FROM sell_orders so
        JOIN seller_profiles sp ON sp.id = so.seller_id
        WHERE so.public_id = ? AND so.deleted_at IS NULL
      `)
      .get(orderPublicId) as
      | { id: number; order_number: string; version: number; sellerUserId: number }
      | undefined;

    if (!order) throw new ApiError(404, 'ORDER_NOT_FOUND', 'Order not found');
    if (input.expectedVersion !== undefined && order.version !== input.expectedVersion) {
      throw new ApiError(409, 'CONCURRENT_MODIFICATION', 'Order modified concurrently');
    }

    const item = this.db
      .prepare('SELECT id, device_id, item_status FROM sell_order_items WHERE public_id = ? AND sell_order_id = ?')
      .get(itemPublicId, order.id) as { id: number; device_id: number; item_status: string } | undefined;
    if (!item) throw new ApiError(404, 'ORDER_ITEM_NOT_FOUND', 'Order item not found');

    const purchased = this.db.prepare('SELECT id FROM purchase_items WHERE sell_order_item_id = ?').get(item.id);
    if (purchased) {
      throw new ApiError(409, 'ITEM_ALREADY_PURCHASED', 'Purchased device cannot be rejected');
    }

    let inspectionId: number | null = null;
    if (input.inspectionPublicId) {
      const ins = this.db.prepare('SELECT id FROM device_inspections WHERE public_id = ?').get(input.inspectionPublicId) as
        | { id: number }
        | undefined;
      if (ins) inspectionId = ins.id;
    } else {
      const latestIns = this.db.prepare('SELECT id FROM device_inspections WHERE sell_order_item_id = ? ORDER BY id DESC LIMIT 1').get(item.id) as
        | { id: number }
        | undefined;
      if (latestIns) inspectionId = latestIns.id;
    }

    const rejectionPublicId = generatePublicId('drj');
    const nextItemStatus = input.returnRequired ? 'RETURN_REQUIRED' : 'REJECTED';
    const initialReturnStatus = input.returnRequired
      ? input.returnAwbNumber
        ? 'RETURN_DISPATCHED'
        : 'PENDING_RETURN'
      : 'NO_RETURN_REQUIRED';
    const closureStatus = input.returnRequired ? 'OPEN' : 'CLOSED';

    return this.db.transaction(() => {
      this.db
        .prepare(`
          INSERT INTO device_rejections (
            public_id, sell_order_id, sell_order_item_id, device_id, rejection_reason,
            inspection_id, evidence_file_ids_json, return_required,
            return_courier_name, return_awb_number, return_tracking_url,
            return_status, closure_status, rejected_by, notified_at, closed_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), CASE WHEN ? = 'CLOSED' THEN datetime('now') ELSE NULL END)
          ON CONFLICT(sell_order_item_id) DO UPDATE SET
            rejection_reason = excluded.rejection_reason,
            inspection_id = COALESCE(excluded.inspection_id, device_rejections.inspection_id),
            evidence_file_ids_json = excluded.evidence_file_ids_json,
            return_required = excluded.return_required,
            return_courier_name = COALESCE(excluded.return_courier_name, device_rejections.return_courier_name),
            return_awb_number = COALESCE(excluded.return_awb_number, device_rejections.return_awb_number),
            return_tracking_url = COALESCE(excluded.return_tracking_url, device_rejections.return_tracking_url),
            return_status = excluded.return_status,
            closure_status = excluded.closure_status,
            updated_at = datetime('now')
        `)
        .run(
          rejectionPublicId,
          order.id,
          item.id,
          item.device_id,
          input.reason.trim(),
          inspectionId,
          JSON.stringify(input.evidenceFileIds || []),
          input.returnRequired ? 1 : 0,
          input.returnCourierName ?? null,
          input.returnAwbNumber ?? null,
          input.returnTrackingUrl ?? null,
          initialReturnStatus,
          closureStatus,
          adminUserId,
          closureStatus
        );

      this.db
        .prepare(`
          UPDATE sell_order_items
          SET item_status = ?, rejection_reason = ?, approved_price_paise = 0,
              version = version + 1, updated_by = ?, updated_at = datetime('now')
          WHERE id = ?
        `)
        .run(nextItemStatus, input.reason.trim(), adminUserId, item.id);

      this.db
        .prepare(`
          INSERT INTO item_status_history (sell_order_id, sell_order_item_id, from_status, to_status, changed_by, change_reason)
          VALUES (?, ?, ?, ?, ?, ?)
        `)
        .run(order.id, item.id, item.item_status, nextItemStatus, adminUserId, input.reason.trim());

      this.db
        .prepare("UPDATE devices SET status = 'REJECTED', review_status = 'REJECTED', review_remarks = ?, updated_by = ?, updated_at = datetime('now') WHERE id = ?")
        .run(input.reason.trim(), adminUserId, item.device_id);
      this.db
        .prepare("UPDATE device_imeis SET is_active_lock = 0, updated_by = ?, updated_at = datetime('now') WHERE device_id = ?")
        .run(adminUserId, item.device_id);

      this.db
        .prepare("UPDATE sell_orders SET version = version + 1, updated_by = ?, updated_at = datetime('now') WHERE id = ?")
        .run(adminUserId, order.id);

      this.db
        .prepare(`
          INSERT INTO notifications (public_id, user_id, channel, category, title, body, reference_type, reference_id)
          VALUES (?, ?, 'IN_APP', 'ORDER', ?, ?, 'sell_orders', ?)
        `)
        .run(
          generatePublicId('ntf'),
          order.sellerUserId,
          `Device Rejected in ${order.order_number}`,
          `${input.reason.trim()}${input.returnRequired ? ' Return dispatch tracking will be updated shortly.' : ''}`,
          orderPublicId
        );

      this.audit.record({
        actorUserId: adminUserId,
        actorType: 'ADMIN',
        action: 'ORDER_ITEM_REJECTED',
        entityType: 'device_rejections',
        entityId: rejectionPublicId,
        after: { orderPublicId, itemPublicId, reason: input.reason.trim(), returnRequired: input.returnRequired },
      });

      const saved = this.db
        .prepare('SELECT public_id AS publicId, return_status AS returnStatus, closure_status AS closureStatus FROM device_rejections WHERE sell_order_item_id = ?')
        .get(item.id) as { publicId: string; returnStatus: string; closureStatus: string };

      return { ...saved, itemPublicId, itemStatus: nextItemStatus };
    })();
  }

  updateDeviceReturnTracking(
    adminUserId: number,
    rejectionPublicId: string,
    input: {
      returnStatus: 'NO_RETURN_REQUIRED' | 'PENDING_RETURN' | 'RETURN_DISPATCHED' | 'RETURN_DELIVERED';
      returnCourierName?: string;
      returnAwbNumber?: string;
      returnTrackingUrl?: string;
      closureStatus?: 'OPEN' | 'CLOSED' | 'DISPUTED';
    }
  ) {
    const rej = this.db
      .prepare(`
        SELECT dr.id, dr.sell_order_id, dr.sell_order_item_id, dr.device_id, so.public_id AS orderPublicId,
               so.order_number AS orderNumber, sp.user_id AS sellerUserId
        FROM device_rejections dr
        JOIN sell_orders so ON so.id = dr.sell_order_id
        JOIN seller_profiles sp ON sp.id = so.seller_id
        WHERE dr.public_id = ?
      `)
      .get(rejectionPublicId) as
      | {
          id: number;
          sell_order_id: number;
          sell_order_item_id: number;
          device_id: number;
          orderPublicId: string;
          orderNumber: string;
          sellerUserId: number;
        }
      | undefined;
    if (!rej) throw new ApiError(404, 'REJECTION_NOT_FOUND', 'Device rejection record not found');

    const effectiveClosure =
      input.closureStatus || (input.returnStatus === 'RETURN_DELIVERED' || input.returnStatus === 'NO_RETURN_REQUIRED' ? 'CLOSED' : 'OPEN');

    return this.db.transaction(() => {
      this.db
        .prepare(`
          UPDATE device_rejections
          SET return_status = ?,
              return_courier_name = COALESCE(?, return_courier_name),
              return_awb_number = COALESCE(?, return_awb_number),
              return_tracking_url = COALESCE(?, return_tracking_url),
              closure_status = ?,
              closed_at = CASE WHEN ? = 'CLOSED' THEN datetime('now') ELSE closed_at END,
              updated_at = datetime('now')
          WHERE id = ?
        `)
        .run(
          input.returnStatus,
          input.returnCourierName ?? null,
          input.returnAwbNumber ?? null,
          input.returnTrackingUrl ?? null,
          effectiveClosure,
          effectiveClosure,
          rej.id
        );

      if (input.returnStatus === 'RETURN_DELIVERED') {
        this.db
          .prepare("UPDATE sell_order_items SET item_status = 'RETURNED', version = version + 1, updated_by = ?, updated_at = datetime('now') WHERE id = ?")
          .run(adminUserId, rej.sell_order_item_id);
        this.db
          .prepare("UPDATE devices SET status = 'RETURNED', updated_by = ?, updated_at = datetime('now') WHERE id = ?")
          .run(adminUserId, rej.device_id);
        this.db
          .prepare(`
            INSERT INTO item_status_history (sell_order_id, sell_order_item_id, from_status, to_status, changed_by, change_reason)
            VALUES (?, ?, 'RETURN_REQUIRED', 'RETURNED', ?, ?)
          `)
          .run(rej.sell_order_id, rej.sell_order_item_id, adminUserId, `Return delivered (AWB: ${input.returnAwbNumber || 'N/A'})`);
      }

      this.db
        .prepare(`
          INSERT INTO notifications (public_id, user_id, channel, category, title, body, reference_type, reference_id)
          VALUES (?, ?, 'IN_APP', 'LOGISTICS', ?, ?, 'sell_orders', ?)
        `)
        .run(
          generatePublicId('ntf'),
          rej.sellerUserId,
          `Device Return Update (${rej.orderNumber})`,
          `Return status updated to ${input.returnStatus.replaceAll('_', ' ')}${input.returnAwbNumber ? ` · AWB: ${input.returnAwbNumber}` : ''}`,
          rej.orderPublicId
        );

      return { rejectionPublicId, returnStatus: input.returnStatus, closureStatus: effectiveClosure };
    })();
  }

  listDisputes(pagination: { limit: number; offset: number }, status?: string) {
    const conds = ['1=1'];
    const params: unknown[] = [];
    if (status && status !== 'ALL') {
      conds.push('od.status = ?');
      params.push(status);
    }
    const where = conds.join(' AND ');
    const countRow = this.db.prepare(`SELECT COUNT(*) AS cnt FROM order_disputes od WHERE ${where}`).get(...params) as { cnt: number };

    const items = this.db
      .prepare(`
        SELECT od.public_id AS publicId, so.public_id AS orderPublicId, so.order_number AS orderNumber,
               soi.public_id AS itemPublicId, sp.full_name AS sellerName,
               od.dispute_type AS disputeType, od.reason, od.status,
               od.resolution_notes AS resolutionNotes, st.public_id AS ticketPublicId,
               st.ticket_number AS ticketNumber, od.resolved_at AS resolvedAt, od.created_at AS createdAt
        FROM order_disputes od
        JOIN sell_orders so ON so.id = od.sell_order_id
        JOIN seller_profiles sp ON sp.id = od.seller_id
        LEFT JOIN sell_order_items soi ON soi.id = od.sell_order_item_id
        LEFT JOIN support_tickets st ON st.id = od.support_ticket_id
        WHERE ${where}
        ORDER BY od.id DESC
        LIMIT ? OFFSET ?
      `)
      .all(...params, pagination.limit, pagination.offset);

    return { items, total: countRow.cnt };
  }

  resolveDispute(
    adminUserId: number,
    disputePublicId: string,
    input: { status: 'UNDER_REVIEW' | 'RESOLVED' | 'DISMISSED'; resolutionNotes: string }
  ) {
    const dsp = this.db
      .prepare(`
        SELECT od.id, od.sell_order_id, od.sell_order_item_id, od.support_ticket_id,
               so.public_id AS orderPublicId, so.order_number AS orderNumber, sp.user_id AS sellerUserId
        FROM order_disputes od
        JOIN sell_orders so ON so.id = od.sell_order_id
        JOIN seller_profiles sp ON sp.id = od.seller_id
        WHERE od.public_id = ?
      `)
      .get(disputePublicId) as
      | {
          id: number;
          sell_order_id: number;
          sell_order_item_id: number | null;
          support_ticket_id: number | null;
          orderPublicId: string;
          orderNumber: string;
          sellerUserId: number;
        }
      | undefined;
    if (!dsp) throw new ApiError(404, 'DISPUTE_NOT_FOUND', 'Order dispute not found');

    return this.db.transaction(() => {
      this.db
        .prepare(`
          UPDATE order_disputes
          SET status = ?, resolution_notes = ?,
              resolved_by = CASE WHEN ? IN ('RESOLVED', 'DISMISSED') THEN ? ELSE resolved_by END,
              resolved_at = CASE WHEN ? IN ('RESOLVED', 'DISMISSED') THEN datetime('now') ELSE resolved_at END,
              updated_at = datetime('now')
          WHERE id = ?
        `)
        .run(input.status, input.resolutionNotes.trim(), input.status, adminUserId, input.status, dsp.id);

      if (dsp.support_ticket_id) {
        const tktStatus = input.status === 'UNDER_REVIEW' ? 'IN_PROGRESS' : 'RESOLVED';
        this.db
          .prepare("UPDATE support_tickets SET status = ?, assigned_to = ?, updated_at = datetime('now') WHERE id = ?")
          .run(tktStatus, adminUserId, dsp.support_ticket_id);
        this.db
          .prepare('INSERT INTO support_messages (ticket_id, sender_user_id, message_body, is_internal_note) VALUES (?, ?, ?, 0)')
          .run(dsp.support_ticket_id, adminUserId, input.resolutionNotes.trim());
      }

      if (dsp.sell_order_item_id && input.status === 'RESOLVED') {
        this.db
          .prepare("UPDATE device_rejections SET closure_status = 'CLOSED', updated_at = datetime('now') WHERE sell_order_item_id = ?")
          .run(dsp.sell_order_item_id);
      }

      this.db
        .prepare(`
          INSERT INTO notifications (public_id, user_id, channel, category, title, body, reference_type, reference_id)
          VALUES (?, ?, 'IN_APP', 'ORDER', ?, ?, 'sell_orders', ?)
        `)
        .run(
          generatePublicId('ntf'),
          dsp.sellerUserId,
          `Dispute Updated (${dsp.orderNumber}): ${input.status}`,
          input.resolutionNotes.trim(),
          dsp.orderPublicId
        );

      return { disputePublicId, status: input.status };
    })();
  }

  bulkUpdateOrders(
    adminUserId: number,
    input: {
      orderPublicIds: string[];
      action: 'SET_PRIORITY' | 'ASSIGN_STAFF' | 'CANCEL';
      priority?: 'LOW' | 'NORMAL' | 'HIGH' | 'URGENT';
      assignedStaffPublicId?: string;
      reason?: string;
    }
  ) {
    return this.db.transaction(() => {
      let updatedCount = 0;
      for (const orderPubId of input.orderPublicIds) {
        if (input.action === 'SET_PRIORITY' && input.priority) {
          this.assignOrderStaffAndPriority(adminUserId, orderPubId, { priority: input.priority });
          updatedCount++;
        } else if (input.action === 'ASSIGN_STAFF' && input.assignedStaffPublicId) {
          this.assignOrderStaffAndPriority(adminUserId, orderPubId, {
            assignedStaffPublicId: input.assignedStaffPublicId,
          });
          updatedCount++;
        } else if (input.action === 'CANCEL') {
          const order = this.db
            .prepare("SELECT id, status FROM sell_orders WHERE public_id = ? AND status NOT IN ('COMPLETED', 'APPROVED_FOR_PURCHASE')")
            .get(orderPubId) as { id: number; status: string } | undefined;
          if (order) {
            this.db
              .prepare("UPDATE sell_orders SET status = 'CANCELLED', updated_by = ?, updated_at = datetime('now') WHERE id = ?")
              .run(adminUserId, order.id);
            this.db
              .prepare(`
                INSERT INTO order_status_history (sell_order_id, from_status, to_status, changed_by, change_reason)
                VALUES (?, ?, 'CANCELLED', ?, ?)
              `)
              .run(order.id, order.status, adminUserId, input.reason || 'Bulk cancelled by administrator');
            updatedCount++;
          }
        }
      }

      this.audit.record({
        actorUserId: adminUserId,
        actorType: 'ADMIN',
        action: `ORDER_BULK_${input.action}`,
        entityType: 'sell_orders',
        entityId: input.orderPublicIds.join(','),
        after: { updatedCount, action: input.action },
      });

      return { updatedCount };
    })();
  }

  // Catalog & Device Management
  private recordCatalogAudit(params: {
    adminUserId: number;
    entityType: 'BRAND' | 'MODEL' | 'VARIANT';
    entityPublicId: string;
    action: 'CREATED' | 'UPDATED' | 'ACTIVATED' | 'DEACTIVATED';
    before: unknown;
    after: unknown;
    reason?: string;
  }) {
    this.db
      .prepare(`
        INSERT INTO catalog_audit_history (
          public_id, entity_type, entity_public_id, action, before_json, after_json, reason, changed_by
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        generatePublicId('cat'),
        params.entityType,
        params.entityPublicId,
        params.action,
        params.before ? JSON.stringify(params.before) : null,
        JSON.stringify(params.after),
        params.reason ?? null,
        params.adminUserId
      );

    this.audit.record({
      actorUserId: params.adminUserId,
      actorType: 'ADMIN',
      action: `CATALOG_${params.entityType}_${params.action}`,
      entityType: params.entityType.toLowerCase(),
      entityId: params.entityPublicId,
      before: params.before,
      after: params.after,
    });
  }

  listCatalogAllAdmin() {
    const brands = this.db
      .prepare('SELECT public_id AS publicId, name, slug, sort_order AS sortOrder, is_active AS isActive, updated_at AS updatedAt FROM brands ORDER BY sort_order ASC, name ASC')
      .all() as Array<Record<string, unknown>>;
    const models = this.db
      .prepare(`
        SELECT dm.public_id AS publicId, b.public_id AS brandPublicId, b.name AS brandName,
               dm.model_name AS modelName, dm.model_code AS modelCode,
               dm.release_year AS releaseYear, dm.is_5g AS is5g, dm.is_active AS isActive,
               dm.updated_at AS updatedAt
        FROM device_models dm
        JOIN brands b ON b.id = dm.brand_id
        ORDER BY b.sort_order ASC, dm.release_year DESC, dm.model_name ASC
      `)
      .all() as Array<Record<string, unknown>>;
    const variants = this.db
      .prepare(`
        SELECT dv.public_id AS publicId, dm.public_id AS modelPublicId, b.name AS brandName,
               dm.model_name AS modelName, dv.ram_gb AS ramGb, dv.storage_gb AS storageGb,
               dv.color, dv.base_procurement_price_paise AS baseProcurementPricePaise,
               dv.is_active AS isActive, dv.updated_at AS updatedAt
        FROM device_variants dv
        JOIN device_models dm ON dm.id = dv.model_id
        JOIN brands b ON b.id = dm.brand_id
        ORDER BY b.sort_order ASC, dm.model_name ASC, dv.storage_gb ASC
      `)
      .all() as Array<Record<string, unknown>>;

    return {
      brands: brands.map((b) => ({ ...b, isActive: b.isActive === 1 })),
      models: models.map((m) => ({ ...m, is5g: m.is5g === 1, isActive: m.isActive === 1 })),
      variants: variants.map((v) => ({ ...v, isActive: v.isActive === 1 })),
    };
  }

  listCatalogAuditHistory(limit = 60) {
    return this.db
      .prepare(`
        SELECT cah.public_id AS publicId, cah.entity_type AS entityType,
               cah.entity_public_id AS entityPublicId, cah.action,
               cah.before_json AS beforeJson, cah.after_json AS afterJson,
               cah.reason, cah.created_at AS createdAt,
               COALESCE(au.employee_code, u.email, u.mobile_number) AS changedBy
        FROM catalog_audit_history cah
        JOIN users u ON u.id = cah.changed_by
        LEFT JOIN admin_users au ON au.user_id = u.id
        ORDER BY cah.id DESC
        LIMIT ?
      `)
      .all(limit);
  }

  createBrand(name: string, slug: string, sortOrder = 0, adminUserId?: number) {
    const publicId = generatePublicId('brd');
    const cleanName = name.trim();
    const cleanSlug = slug.trim().toLowerCase();
    try {
      this.db
        .prepare('INSERT INTO brands (public_id, name, slug, sort_order) VALUES (?, ?, ?, ?)')
        .run(publicId, cleanName, cleanSlug, sortOrder);
    } catch {
      throw new ApiError(409, 'BRAND_EXISTS', 'Brand name or slug already exists');
    }
    if (adminUserId) {
      this.recordCatalogAudit({
        adminUserId,
        entityType: 'BRAND',
        entityPublicId: publicId,
        action: 'CREATED',
        before: null,
        after: { name: cleanName, slug: cleanSlug, sortOrder },
        reason: 'Brand created',
      });
    }
    return { publicId, name: cleanName, slug: cleanSlug };
  }

  updateBrand(
    adminUserId: number,
    brandPublicId: string,
    input: { name?: string; slug?: string; sortOrder?: number; isActive?: boolean; reason?: string }
  ) {
    const existing = this.db
      .prepare('SELECT id, name, slug, sort_order, is_active FROM brands WHERE public_id = ?')
      .get(brandPublicId) as
      | { id: number; name: string; slug: string; sort_order: number; is_active: number }
      | undefined;
    if (!existing) throw new ApiError(404, 'BRAND_NOT_FOUND', 'Brand not found');

    const nextName = input.name?.trim() ?? existing.name;
    const nextSlug = input.slug?.trim().toLowerCase() ?? existing.slug;
    const nextSort = input.sortOrder ?? existing.sort_order;
    const nextActive = input.isActive === undefined ? existing.is_active : input.isActive ? 1 : 0;

    try {
      this.db.transaction(() => {
        this.db
          .prepare("UPDATE brands SET name = ?, slug = ?, sort_order = ?, is_active = ?, updated_at = datetime('now') WHERE id = ?")
          .run(nextName, nextSlug, nextSort, nextActive, existing.id);

        const action =
          input.isActive !== undefined && nextActive !== existing.is_active
            ? nextActive === 1
              ? 'ACTIVATED'
              : 'DEACTIVATED'
            : 'UPDATED';

        this.recordCatalogAudit({
          adminUserId,
          entityType: 'BRAND',
          entityPublicId: brandPublicId,
          action,
          before: { name: existing.name, slug: existing.slug, sortOrder: existing.sort_order, isActive: existing.is_active === 1 },
          after: { name: nextName, slug: nextSlug, sortOrder: nextSort, isActive: nextActive === 1 },
          reason: input.reason || 'Catalog brand updated by administrator',
        });
      })();
    } catch (err) {
      if (err instanceof ApiError) throw err;
      throw new ApiError(409, 'BRAND_CONFLICT', 'Brand name or slug conflicts with another brand');
    }

    return { publicId: brandPublicId, name: nextName, slug: nextSlug, isActive: nextActive === 1 };
  }

  createModel(brandPublicId: string, modelName: string, modelCode?: string, releaseYear?: number, is5g = true, adminUserId?: number) {
    const brand = this.db.prepare('SELECT id FROM brands WHERE public_id = ?').get(brandPublicId) as
      | { id: number }
      | undefined;
    if (!brand) throw new ApiError(404, 'BRAND_NOT_FOUND', 'Brand not found');
    const publicId = generatePublicId('mdl');
    const cleanModel = modelName.trim();
    try {
      this.db
        .prepare(`
          INSERT INTO device_models (public_id, brand_id, model_name, model_code, release_year, is_5g)
          VALUES (?, ?, ?, ?, ?, ?)
        `)
        .run(publicId, brand.id, cleanModel, modelCode ?? null, releaseYear ?? null, is5g ? 1 : 0);
    } catch {
      throw new ApiError(409, 'MODEL_EXISTS', 'Model already exists for this brand');
    }
    if (adminUserId) {
      this.recordCatalogAudit({
        adminUserId,
        entityType: 'MODEL',
        entityPublicId: publicId,
        action: 'CREATED',
        before: null,
        after: { brandPublicId, modelName: cleanModel, modelCode: modelCode ?? null, releaseYear: releaseYear ?? null, is5g },
        reason: 'Model created',
      });
    }
    return { publicId, modelName: cleanModel };
  }

  updateModel(
    adminUserId: number,
    modelPublicId: string,
    input: { modelName?: string; modelCode?: string | null; releaseYear?: number | null; is5g?: boolean; isActive?: boolean; reason?: string }
  ) {
    const existing = this.db
      .prepare('SELECT id, model_name, model_code, release_year, is_5g, is_active FROM device_models WHERE public_id = ?')
      .get(modelPublicId) as
      | { id: number; model_name: string; model_code: string | null; release_year: number | null; is_5g: number; is_active: number }
      | undefined;
    if (!existing) throw new ApiError(404, 'MODEL_NOT_FOUND', 'Device model not found');

    const nextName = input.modelName?.trim() ?? existing.model_name;
    const nextCode = input.modelCode === undefined ? existing.model_code : input.modelCode;
    const nextYear = input.releaseYear === undefined ? existing.release_year : input.releaseYear;
    const next5g = input.is5g === undefined ? existing.is_5g : input.is5g ? 1 : 0;
    const nextActive = input.isActive === undefined ? existing.is_active : input.isActive ? 1 : 0;

    try {
      this.db.transaction(() => {
        this.db
          .prepare(`
            UPDATE device_models
            SET model_name = ?, model_code = ?, release_year = ?, is_5g = ?, is_active = ?, updated_at = datetime('now')
            WHERE id = ?
          `)
          .run(nextName, nextCode, nextYear, next5g, nextActive, existing.id);

        const action =
          input.isActive !== undefined && nextActive !== existing.is_active
            ? nextActive === 1
              ? 'ACTIVATED'
              : 'DEACTIVATED'
            : 'UPDATED';

        this.recordCatalogAudit({
          adminUserId,
          entityType: 'MODEL',
          entityPublicId: modelPublicId,
          action,
          before: {
            modelName: existing.model_name,
            modelCode: existing.model_code,
            releaseYear: existing.release_year,
            is5g: existing.is_5g === 1,
            isActive: existing.is_active === 1,
          },
          after: {
            modelName: nextName,
            modelCode: nextCode,
            releaseYear: nextYear,
            is5g: next5g === 1,
            isActive: nextActive === 1,
          },
          reason: input.reason || 'Catalog model updated by administrator',
        });
      })();
    } catch (err) {
      if (err instanceof ApiError) throw err;
      throw new ApiError(409, 'MODEL_CONFLICT', 'Model name conflicts with existing model for this brand');
    }

    return { publicId: modelPublicId, modelName: nextName, isActive: nextActive === 1 };
  }

  createVariant(
    adminUserId: number,
    modelPublicId: string,
    ramGb: number,
    storageGb: number,
    color: string,
    baseProcurementPricePaise: number
  ) {
    const model = this.db.prepare('SELECT id FROM device_models WHERE public_id = ?').get(modelPublicId) as
      | { id: number }
      | undefined;
    if (!model) throw new ApiError(404, 'MODEL_NOT_FOUND', 'Model not found');
    const publicId = generatePublicId('var');
    const cleanColor = color.trim();
    try {
      this.db
        .prepare(`
          INSERT INTO device_variants (public_id, model_id, ram_gb, storage_gb, color, base_procurement_price_paise)
          VALUES (?, ?, ?, ?, ?, ?)
        `)
        .run(publicId, model.id, ramGb, storageGb, cleanColor, baseProcurementPricePaise);
    } catch {
      throw new ApiError(409, 'VARIANT_EXISTS', 'Variant with this RAM/Storage/Color already exists');
    }

    this.db
      .prepare(`
        INSERT INTO price_history (public_id, target_type, target_public_id, target_label, previous_value, new_value, reason, changed_by)
        VALUES (?, 'VARIANT_BASE', ?, ?, 0, ?, 'Initial variant base price created', ?)
      `)
      .run(generatePublicId('ph'), publicId, `${ramGb}GB / ${storageGb}GB (${cleanColor})`, baseProcurementPricePaise, adminUserId);

    this.recordCatalogAudit({
      adminUserId,
      entityType: 'VARIANT',
      entityPublicId: publicId,
      action: 'CREATED',
      before: null,
      after: { modelPublicId, ramGb, storageGb, color: cleanColor, baseProcurementPricePaise },
      reason: 'Variant created',
    });

    return { publicId, ramGb, storageGb, color: cleanColor, baseProcurementPricePaise };
  }

  updateVariant(
    adminUserId: number,
    variantPublicId: string,
    input: { ramGb?: number; storageGb?: number; color?: string; baseProcurementPricePaise?: number; isActive?: boolean; reason?: string }
  ) {
    const existing = this.db
      .prepare(`
        SELECT dv.id, dv.ram_gb, dv.storage_gb, dv.color, dv.base_procurement_price_paise, dv.is_active,
               b.name || ' ' || dm.model_name || ' (' || dv.ram_gb || '/' || dv.storage_gb || 'GB)' AS label
        FROM device_variants dv
        JOIN device_models dm ON dm.id = dv.model_id
        JOIN brands b ON b.id = dm.brand_id
        WHERE dv.public_id = ?
      `)
      .get(variantPublicId) as
      | {
          id: number;
          ram_gb: number;
          storage_gb: number;
          color: string | null;
          base_procurement_price_paise: number;
          is_active: number;
          label: string;
        }
      | undefined;
    if (!existing) throw new ApiError(404, 'VARIANT_NOT_FOUND', 'Device variant not found');

    const nextRam = input.ramGb ?? existing.ram_gb;
    const nextStorage = input.storageGb ?? existing.storage_gb;
    const nextColor = input.color?.trim() ?? existing.color;
    const nextPrice = input.baseProcurementPricePaise ?? existing.base_procurement_price_paise;
    const nextActive = input.isActive === undefined ? existing.is_active : input.isActive ? 1 : 0;

    try {
      this.db.transaction(() => {
        this.db
          .prepare(`
            UPDATE device_variants
            SET ram_gb = ?, storage_gb = ?, color = ?, base_procurement_price_paise = ?, is_active = ?, updated_at = datetime('now')
            WHERE id = ?
          `)
          .run(nextRam, nextStorage, nextColor, nextPrice, nextActive, existing.id);

        if (nextPrice !== existing.base_procurement_price_paise) {
          this.db
            .prepare(`
              INSERT INTO price_history (public_id, target_type, target_public_id, target_label, previous_value, new_value, reason, changed_by)
              VALUES (?, 'VARIANT_BASE', ?, ?, ?, ?, ?, ?)
            `)
            .run(
              generatePublicId('ph'),
              variantPublicId,
              existing.label,
              existing.base_procurement_price_paise,
              nextPrice,
              input.reason || 'Variant updated from catalog',
              adminUserId
            );
        }

        const action =
          input.isActive !== undefined && nextActive !== existing.is_active
            ? nextActive === 1
              ? 'ACTIVATED'
              : 'DEACTIVATED'
            : 'UPDATED';

        this.recordCatalogAudit({
          adminUserId,
          entityType: 'VARIANT',
          entityPublicId: variantPublicId,
          action,
          before: {
            ramGb: existing.ram_gb,
            storageGb: existing.storage_gb,
            color: existing.color,
            baseProcurementPricePaise: existing.base_procurement_price_paise,
            isActive: existing.is_active === 1,
          },
          after: {
            ramGb: nextRam,
            storageGb: nextStorage,
            color: nextColor,
            baseProcurementPricePaise: nextPrice,
            isActive: nextActive === 1,
          },
          reason: input.reason || 'Catalog variant updated by administrator',
        });
      })();
    } catch (err) {
      if (err instanceof ApiError) throw err;
      throw new ApiError(409, 'VARIANT_CONFLICT', 'Variant combination already exists for this model');
    }

    return { publicId: variantPublicId, ramGb: nextRam, storageGb: nextStorage, color: nextColor, baseProcurementPricePaise: nextPrice, isActive: nextActive === 1 };
  }

  listDevicesAdmin(
    pagination: { limit: number; offset: number },
    filters: { search?: string; status?: string; reviewStatus?: string; brandPublicId?: string; onlySuspicious?: boolean }
  ) {
    const conds = ['d.deleted_at IS NULL'];
    const params: unknown[] = [];

    if (filters.search) {
      const like = `%${filters.search.trim()}%`;
      conds.push('(d.public_id LIKE ? OR di.imei_1 LIKE ? OR di.imei_2 LIKE ? OR COALESCE(d.serial_number, \'\') LIKE ? OR dm.model_name LIKE ? OR sp.full_name LIKE ?)');
      params.push(like, like, like, like, like, like);
    }
    if (filters.status) {
      conds.push('d.status = ?');
      params.push(filters.status);
    }
    if (filters.reviewStatus) {
      conds.push('d.review_status = ?');
      params.push(filters.reviewStatus);
    }
    if (filters.brandPublicId) {
      conds.push('b.public_id = ?');
      params.push(filters.brandPublicId);
    }
    if (filters.onlySuspicious) {
      conds.push('(d.is_suspicious = 1 OR EXISTS (SELECT 1 FROM device_inspections ins WHERE ins.device_id = d.id AND ins.is_suspicious = 1))');
    }

    const where = conds.join(' AND ');
    const countRow = this.db
      .prepare(`
        SELECT COUNT(*) AS cnt
        FROM devices d
        JOIN seller_profiles sp ON sp.id = d.seller_id
        JOIN brands b ON b.id = d.brand_id
        JOIN device_models dm ON dm.id = d.model_id
        JOIN device_imeis di ON di.device_id = d.id
        WHERE ${where}
      `)
      .get(...params) as { cnt: number };

    const items = this.db
      .prepare(`
        SELECT d.public_id AS publicId, b.name AS brandName, dm.model_name AS modelName,
               dv.ram_gb AS ramGb, dv.storage_gb AS storageGb, dv.color,
               di.imei_1 AS imei1, di.imei_2 AS imei2, di.is_active_lock AS isActiveLock,
               d.serial_number AS serialNumber, d.network_compatibility AS networkCompatibility,
               d.expected_price_paise AS expectedPricePaise,
               d.ocr_confirmed_by_seller AS ocrConfirmedBySeller,
               d.declared_condition_grade AS declaredConditionGrade, d.status,
               d.review_status AS reviewStatus, d.review_remarks AS reviewRemarks,
               d.is_suspicious AS isSuspicious, d.suspicious_reason AS suspiciousReason,
               sp.public_id AS sellerPublicId, sp.full_name AS sellerName,
               (SELECT COUNT(*) FROM device_images img WHERE img.device_id = d.id AND img.deleted_at IS NULL) AS photoCount,
               (SELECT COUNT(*) FROM device_inspections ins WHERE ins.device_id = d.id AND ins.is_suspicious = 1) AS suspiciousFlags,
               (SELECT dvr.result_status FROM device_verification_records dvr WHERE dvr.device_id = d.id ORDER BY dvr.id DESC LIMIT 1) AS imeiCheckStatus,
               (SELECT so.public_id FROM sell_order_items soi JOIN sell_orders so ON so.id = soi.sell_order_id WHERE soi.device_id = d.id LIMIT 1) AS orderPublicId,
               (SELECT so.order_number FROM sell_order_items soi JOIN sell_orders so ON so.id = soi.sell_order_id WHERE soi.device_id = d.id LIMIT 1) AS orderNumber,
               d.created_at AS createdAt
        FROM devices d
        JOIN seller_profiles sp ON sp.id = d.seller_id
        JOIN brands b ON b.id = d.brand_id
        JOIN device_models dm ON dm.id = d.model_id
        JOIN device_variants dv ON dv.id = d.variant_id
        JOIN device_imeis di ON di.device_id = d.id
        WHERE ${where}
        ORDER BY d.id DESC
        LIMIT ? OFFSET ?
      `)
      .all(...params, pagination.limit, pagination.offset);

    return { items, total: countRow.cnt };
  }

  getDeviceDetailAdmin(devicePublicId: string) {
    const dev = this.db
      .prepare(`
        SELECT d.id, d.public_id AS publicId, d.seller_id AS sellerId,
               sp.public_id AS sellerPublicId, sp.full_name AS sellerName, u.mobile_number AS sellerMobile,
               b.name AS brandName, dm.model_name AS modelName, dm.model_code AS modelCode,
               dv.ram_gb AS ramGb, dv.storage_gb AS storageGb, dv.color,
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
               d.reviewed_at AS reviewedAt, d.created_at AS createdAt, d.updated_at AS updatedAt,
               (SELECT so.public_id FROM sell_order_items soi JOIN sell_orders so ON so.id = soi.sell_order_id WHERE soi.device_id = d.id LIMIT 1) AS orderPublicId,
               (SELECT so.order_number FROM sell_order_items soi JOIN sell_orders so ON so.id = soi.sell_order_id WHERE soi.device_id = d.id LIMIT 1) AS orderNumber,
               (SELECT soi.public_id FROM sell_order_items soi WHERE soi.device_id = d.id LIMIT 1) AS itemPublicId
        FROM devices d
        JOIN seller_profiles sp ON sp.id = d.seller_id
        JOIN users u ON u.id = sp.user_id
        JOIN brands b ON b.id = d.brand_id
        JOIN device_models dm ON dm.id = d.model_id
        JOIN device_variants dv ON dv.id = d.variant_id
        JOIN device_imeis di ON di.device_id = d.id
        LEFT JOIN stored_files inv ON inv.id = d.original_invoice_file_id
        WHERE d.public_id = ? AND d.deleted_at IS NULL
      `)
      .get(devicePublicId) as Record<string, unknown> | undefined;

    if (!dev) throw new ApiError(404, 'DEVICE_NOT_FOUND', 'Device not found');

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
        FROM device_conditions WHERE device_id = ?
      `)
      .get(deviceId) as Record<string, unknown> | undefined;

    const images = this.db
      .prepare(`
        SELECT dimg.public_id AS publicId, dimg.image_type AS imageType,
               dimg.ocr_extracted_text AS ocrExtractedText, dimg.notes, dimg.created_at AS createdAt,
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
        SELECT dvr.public_id AS publicId, dvr.imei_number AS imeiNumber, dvr.imei_slot AS imeiSlot,
               dvr.verification_source AS verificationSource, dvr.check_type AS checkType,
               dvr.verification_reference AS verificationReference, dvr.result_status AS resultStatus,
               dvr.raw_summary_json AS rawSummaryJson, dvr.notes, dvr.verified_at AS verifiedAt,
               COALESCE(au.employee_code, u.email) AS verifiedBy
        FROM device_verification_records dvr
        LEFT JOIN users u ON u.id = dvr.created_by
        LEFT JOIN admin_users au ON au.user_id = u.id
        WHERE dvr.device_id = ?
        ORDER BY dvr.id DESC
      `)
      .all(deviceId);

    const duplicateAlerts = this.db
      .prepare(`
        SELECT public_id AS publicId, imei_number AS imeiNumber, source, status, notes, created_at AS createdAt
        FROM duplicate_imei_alerts
        WHERE existing_device_id = ? OR imei_number IN (?, ?)
        ORDER BY id DESC
      `)
      .all(deviceId, String(dev.imei1), String(dev.imei2 || dev.imei1));

    const { id: _id, sellerId: _sid, ...publicDev } = dev;
    return {
      ...publicDev,
      luhnValidImei1: isValidImei(String(dev.imei1)),
      luhnValidImei2: dev.imei2 ? isValidImei(String(dev.imei2)) : null,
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
      photos: images.map((p) => ({
        ...p,
        signedUrl: this.storage.createSignedDownloadUrl(String(p.filePublicId), 600).url,
      })),
      verifications,
      duplicateAlerts,
      imeiDisclaimer: IMEI_FORMAT_DISCLAIMER,
      priceDisclaimer: EXPECTED_PRICE_DISCLAIMER,
    };
  }

  reviewDeviceAdmin(
    adminUserId: number,
    devicePublicId: string,
    input: {
      action: 'APPROVE_INITIAL' | 'FLAG_SUSPICIOUS' | 'REQUEST_ADDITIONAL_INFO' | 'REJECT';
      reason?: string;
      remarks?: string;
    }
  ) {
    const dev = this.db
      .prepare(`
        SELECT d.id, d.public_id, d.status, d.review_status, d.seller_id,
               sp.user_id AS sellerUserId, di.imei_1 AS imei1
        FROM devices d
        JOIN seller_profiles sp ON sp.id = d.seller_id
        JOIN device_imeis di ON di.device_id = d.id
        WHERE d.public_id = ? AND d.deleted_at IS NULL
      `)
      .get(devicePublicId) as
      | { id: number; public_id: string; status: string; review_status: string; seller_id: number; sellerUserId: number; imei1: string }
      | undefined;

    if (!dev) throw new ApiError(404, 'DEVICE_NOT_FOUND', 'Device not found');

    if ((input.action === 'FLAG_SUSPICIOUS' || input.action === 'REQUEST_ADDITIONAL_INFO' || input.action === 'REJECT') && !input.reason?.trim() && !input.remarks?.trim()) {
      throw new ApiError(400, 'REASON_REQUIRED', 'Reason or instructions message is required for this review action');
    }

    const combinedRemarks = input.remarks?.trim() || input.reason?.trim() || null;

    const nextReviewStatus =
      input.action === 'APPROVE_INITIAL'
        ? 'INITIAL_APPROVED'
        : input.action === 'FLAG_SUSPICIOUS'
        ? 'FLAGGED_SUSPICIOUS'
        : input.action === 'REQUEST_ADDITIONAL_INFO'
        ? 'ADDITIONAL_INFO_REQUESTED'
        : 'REJECTED';

    this.db.transaction(() => {
      this.db
        .prepare(`
          UPDATE devices
          SET review_status = ?,
              review_remarks = ?,
              is_suspicious = CASE WHEN ? = 'FLAG_SUSPICIOUS' THEN 1 WHEN ? = 'APPROVE_INITIAL' THEN 0 ELSE is_suspicious END,
              suspicious_reason = CASE WHEN ? = 'FLAG_SUSPICIOUS' THEN ? WHEN ? = 'APPROVE_INITIAL' THEN NULL ELSE suspicious_reason END,
              status = CASE WHEN ? = 'REJECT' THEN 'REJECTED' ELSE status END,
              reviewed_by = ?,
              reviewed_at = datetime('now'),
              updated_by = ?,
              updated_at = datetime('now')
          WHERE id = ?
        `)
        .run(
          nextReviewStatus,
          combinedRemarks,
          input.action,
          input.action,
          input.action,
          input.reason?.trim() || combinedRemarks,
          input.action,
          input.action,
          adminUserId,
          adminUserId,
          dev.id
        );

      if (input.action === 'REJECT') {
        // Release active IMEI lock and reject order item if still pre-purchase
        this.db
          .prepare("UPDATE device_imeis SET is_active_lock = 0, updated_by = ?, updated_at = datetime('now') WHERE device_id = ?")
          .run(adminUserId, dev.id);

        this.db
          .prepare(`
            UPDATE sell_order_items
            SET item_status = 'RETURNED', rejection_reason = ?, updated_at = datetime('now')
            WHERE device_id = ? AND item_status NOT IN ('APPROVED_FOR_PURCHASE', 'PURCHASED')
          `)
          .run(combinedRemarks || 'Rejected by admin during initial device review', dev.id);
      }

      // Notify seller
      const notifTitle =
        input.action === 'APPROVE_INITIAL'
          ? 'Device Passed Initial Review'
          : input.action === 'FLAG_SUSPICIOUS'
          ? 'Device Flagged for Verification'
          : input.action === 'REQUEST_ADDITIONAL_INFO'
          ? 'Additional Information Requested for Device'
          : 'Device Submission Rejected';

      const notifBody =
        combinedRemarks ||
        `Device ${devicePublicId} (IMEI ending ${dev.imei1.slice(-4)}) status updated to ${nextReviewStatus.replaceAll('_', ' ')}.`;

      this.db
        .prepare(`
          INSERT INTO notifications (public_id, user_id, channel, category, title, body, reference_type, reference_id)
          VALUES (?, ?, 'IN_APP', 'DEVICE_REVIEW', ?, ?, 'devices', ?)
        `)
        .run(generatePublicId('ntf'), dev.sellerUserId, notifTitle, notifBody, devicePublicId);

      this.audit.record({
        actorUserId: adminUserId,
        actorType: 'ADMIN',
        action: `DEVICE_REVIEW_${input.action}`,
        entityType: 'devices',
        entityId: devicePublicId,
        before: { reviewStatus: dev.review_status, status: dev.status },
        after: { reviewStatus: nextReviewStatus, remarks: combinedRemarks },
      });
    })();

    return {
      devicePublicId,
      status: input.action === 'REJECT' ? 'REJECTED' : dev.status,
      reviewStatus: nextReviewStatus,
      isSuspicious: input.action === 'FLAG_SUSPICIOUS',
      remarks: combinedRemarks,
    };
  }

  recordManualImeiCheck(
    adminUserId: number,
    devicePublicId: string,
    input: {
      imeiSlot?: 1 | 2;
      checkType: 'ADMIN_VISUAL_MATCH' | 'DUPLICATE_CHECK' | 'BLACKLIST' | 'STOLEN' | 'CARRIER_LOCK' | 'WARRANTY';
      resultStatus: 'MATCHED' | 'MISMATCHED' | 'CLEAN' | 'FLAGGED' | 'UNAVAILABLE' | 'CONFIRMED';
      notes?: string;
    }
  ) {
    const dev = this.db
      .prepare(`
        SELECT d.id, di.imei_1, di.imei_2
        FROM devices d
        JOIN device_imeis di ON di.device_id = d.id
        WHERE d.public_id = ? AND d.deleted_at IS NULL
      `)
      .get(devicePublicId) as { id: number; imei_1: string; imei_2: string | null } | undefined;

    if (!dev) throw new ApiError(404, 'DEVICE_NOT_FOUND', 'Device not found');

    const slot = input.imeiSlot ?? 1;
    const imeiNumber = slot === 2 && dev.imei_2 ? dev.imei_2 : dev.imei_1;
    const recPublicId = generatePublicId('imv');

    this.db.transaction(() => {
      this.db
        .prepare(`
          INSERT INTO device_verification_records (
            public_id, device_id, imei_number, imei_slot, verification_source,
            check_type, verification_reference, result_status, raw_summary_json,
            notes, verified_at, created_by
          ) VALUES (?, ?, ?, ?, 'ADMIN_MANUAL_REVIEW', ?, ?, ?, ?, ?, datetime('now'), ?)
        `)
        .run(
          recPublicId,
          dev.id,
          imeiNumber,
          slot,
          input.checkType,
          `ADM-${recPublicId}`,
          input.resultStatus,
          JSON.stringify({ imeiSlot: slot, adminUserId }),
          input.notes?.trim() || null,
          adminUserId
        );

      if (input.resultStatus === 'MISMATCHED' || input.resultStatus === 'FLAGGED') {
        this.db
          .prepare(`
            UPDATE devices
            SET is_suspicious = 1,
                suspicious_reason = COALESCE(suspicious_reason, ?),
                review_status = 'FLAGGED_SUSPICIOUS',
                updated_by = ?, updated_at = datetime('now')
            WHERE id = ?
          `)
          .run(input.notes?.trim() || `Admin ${input.checkType} marked ${input.resultStatus}`, adminUserId, dev.id);
      }

      this.audit.record({
        actorUserId: adminUserId,
        actorType: 'ADMIN',
        action: 'DEVICE_MANUAL_IMEI_CHECK',
        entityType: 'device_verification_records',
        entityId: recPublicId,
        after: { devicePublicId, checkType: input.checkType, resultStatus: input.resultStatus, imeiSlot: slot },
      });
    })();

    return { publicId: recPublicId, devicePublicId, imeiNumber, checkType: input.checkType, resultStatus: input.resultStatus };
  }

  listDuplicateImeiAlerts(statusFilter?: string) {
    const conds = ['1=1'];
    const params: unknown[] = [];
    if (statusFilter) {
      conds.push('dia.status = ?');
      params.push(statusFilter);
    }
    return this.db
      .prepare(`
        SELECT dia.public_id AS publicId, dia.imei_number AS imeiNumber,
               dia.source, dia.status, dia.notes, dia.created_at AS createdAt, dia.resolved_at AS resolvedAt,
               sp.public_id AS attemptedSellerPublicId, sp.full_name AS attemptedSellerName,
               ed.public_id AS existingDevicePublicId, ed.status AS existingDeviceStatus,
               esp.public_id AS existingSellerPublicId, esp.full_name AS existingSellerName
        FROM duplicate_imei_alerts dia
        JOIN seller_profiles sp ON sp.id = dia.attempted_seller_id
        LEFT JOIN devices ed ON ed.id = dia.existing_device_id
        LEFT JOIN seller_profiles esp ON esp.id = ed.seller_id
        WHERE ${conds.join(' AND ')}
        ORDER BY CASE WHEN dia.status = 'OPEN' THEN 0 ELSE 1 END, dia.id DESC
        LIMIT 100
      `)
      .all(...params);
  }

  resolveDuplicateImeiAlert(
    adminUserId: number,
    alertPublicId: string,
    input: { status: 'REVIEWED' | 'DISMISSED'; notes?: string }
  ) {
    const alert = this.db
      .prepare('SELECT id, status FROM duplicate_imei_alerts WHERE public_id = ?')
      .get(alertPublicId) as { id: number; status: string } | undefined;
    if (!alert) throw new ApiError(404, 'ALERT_NOT_FOUND', 'Duplicate IMEI alert not found');

    this.db
      .prepare(`
        UPDATE duplicate_imei_alerts
        SET status = ?, notes = COALESCE(?, notes), resolved_by = ?, resolved_at = datetime('now')
        WHERE id = ?
      `)
      .run(input.status, input.notes?.trim() ?? null, adminUserId, alert.id);

    this.audit.record({
      actorUserId: adminUserId,
      actorType: 'ADMIN',
      action: `DUPLICATE_IMEI_ALERT_${input.status}`,
      entityType: 'duplicate_imei_alerts',
      entityId: alertPublicId,
      before: { status: alert.status },
      after: input,
    });

    return { publicId: alertPublicId, status: input.status };
  }

  lookupImei(imei: string) {
    const clean = imei.trim();
    const luhnValid = isValidImei(clean);
    const matches = this.db
      .prepare(`
        SELECT d.public_id AS devicePublicId, di.imei_1 AS imei1, di.imei_2 AS imei2,
               di.is_active_lock AS isActiveLock, d.status, d.review_status AS reviewStatus,
               b.name AS brandName, dm.model_name AS modelName,
               sp.public_id AS sellerPublicId, sp.full_name AS sellerName,
               (SELECT so.order_number FROM sell_order_items soi JOIN sell_orders so ON so.id = soi.sell_order_id WHERE soi.device_id = d.id LIMIT 1) AS orderNumber
        FROM device_imeis di
        JOIN devices d ON d.id = di.device_id
        JOIN brands b ON b.id = d.brand_id
        JOIN device_models dm ON dm.id = d.model_id
        JOIN seller_profiles sp ON sp.id = d.seller_id
        WHERE di.imei_1 = ? OR di.imei_2 = ?
      `)
      .all(clean, clean);

    const verifications = this.db
      .prepare(`
        SELECT public_id AS publicId, verification_source AS verificationSource,
               check_type AS checkType, verification_reference AS verificationReference,
               result_status AS resultStatus, notes, verified_at AS verifiedAt
        FROM device_verification_records
        WHERE imei_number = ?
        ORDER BY id DESC
      `)
      .all(clean);

    return { imei: clean, luhnValid, activeDuplicateDetected: matches.length > 0, matches, verifications };
  }

  listInventory(pagination: { limit: number; offset: number }, search?: string) {
    const conds = ["d.status IN ('APPROVED', 'PURCHASED')", 'd.deleted_at IS NULL'];
    const params: unknown[] = [];
    if (search) {
      const like = `%${search.trim()}%`;
      conds.push('(d.public_id LIKE ? OR di.imei_1 LIKE ? OR dm.model_name LIKE ? OR pr.purchase_number LIKE ?)');
      params.push(like, like, like, like);
    }

    const where = conds.join(' AND ');
    const countRow = this.db
      .prepare(`
        SELECT COUNT(*) AS cnt
        FROM devices d
        JOIN device_models dm ON dm.id = d.model_id
        JOIN device_imeis di ON di.device_id = d.id
        LEFT JOIN purchase_items pi ON pi.device_id = d.id
        LEFT JOIN purchase_records pr ON pr.id = pi.purchase_record_id
        WHERE ${where}
      `)
      .get(...params) as { cnt: number };

    const items = this.db
      .prepare(`
        SELECT d.public_id AS devicePublicId, b.name AS brandName, dm.model_name AS modelName,
               dv.ram_gb AS ramGb, dv.storage_gb AS storageGb, dv.color,
               di.imei_1 AS imei1, d.status,
               pr.purchase_number AS purchaseNumber, pi.net_payable_paise AS costPaise,
               (SELECT ins.physical_grade FROM device_inspections ins WHERE ins.device_id = d.id ORDER BY ins.id DESC LIMIT 1) AS inspectedGrade,
               (SELECT cp.name FROM device_receiving_records rcv JOIN checkpoints cp ON cp.id = rcv.checkpoint_id WHERE rcv.device_id = d.id LIMIT 1) AS checkpointLocation,
               pr.approved_at AS acquiredAt
        FROM devices d
        JOIN brands b ON b.id = d.brand_id
        JOIN device_models dm ON dm.id = d.model_id
        JOIN device_variants dv ON dv.id = d.variant_id
        JOIN device_imeis di ON di.device_id = d.id
        LEFT JOIN purchase_items pi ON pi.device_id = d.id
        LEFT JOIN purchase_records pr ON pr.id = pi.purchase_record_id
        WHERE ${where}
        ORDER BY d.id DESC
        LIMIT ? OFFSET ?
      `)
      .all(...params, pagination.limit, pagination.offset);

    return { items, total: countRow.cnt };
  }

  listInspectionsWorkspace(pagination: { limit: number; offset: number }, filterStatus?: string) {
    // Shows items awaiting inspection + inspected items with seller declared condition & photos side-by-side
    const conds = ['so.deleted_at IS NULL'];
    const params: unknown[] = [];
    if (filterStatus === 'PENDING_QC') {
      conds.push("soi.item_status IN ('RECEIVED', 'UNDER_INSPECTION')");
    } else if (filterStatus === 'PASSED' || filterStatus === 'FAILED' || filterStatus === 'REVISED_OFFER_NEEDED') {
      conds.push('latest_ins.status = ?');
      params.push(filterStatus);
    } else {
      conds.push("(soi.item_status IN ('RECEIVED', 'UNDER_INSPECTION', 'INSPECTION_PASSED', 'INSPECTION_FAILED', 'UNDER_INVESTIGATION', 'REVISED_OFFER_SENT', 'FINAL_APPROVED_BY_SELLER', 'APPROVED_FOR_PURCHASE', 'PURCHASED', 'RETURN_REQUIRED', 'REJECTED') OR latest_ins.id IS NOT NULL)");
    }

    const where = conds.join(' AND ');
    const countRow = this.db
      .prepare(`
        SELECT COUNT(*) AS cnt
        FROM sell_order_items soi
        JOIN sell_orders so ON so.id = soi.sell_order_id
        LEFT JOIN device_inspections latest_ins ON latest_ins.id = (
          SELECT id FROM device_inspections WHERE sell_order_item_id = soi.id ORDER BY id DESC LIMIT 1
        )
        WHERE ${where}
      `)
      .get(...params) as { cnt: number };

    const rawItems = this.db
      .prepare(`
        SELECT
          soi.public_id AS itemPublicId,
          so.public_id AS orderPublicId,
          so.order_number AS orderNumber,
          so.version AS orderVersion,
          d.id AS internalDeviceId,
          d.public_id AS devicePublicId,
          b.name AS brandName,
          dm.model_name AS modelName,
          dv.ram_gb AS ramGb,
          dv.storage_gb AS storageGb,
          dv.base_procurement_price_paise AS baseProcurementPricePaise,
          di.imei_1 AS imei1,
          di.imei_2 AS imei2,
          soi.item_status AS itemStatus,
          soi.current_offer_paise AS currentOfferPaise,
          soi.seller_expected_price_paise AS sellerExpectedPricePaise,
          d.declared_condition_grade AS declaredGrade,
          dc.screen_condition AS declaredScreen,
          dc.body_condition AS declaredBody,
          dc.display_condition AS declaredDisplay,
          dc.touch_condition AS declaredTouch,
          dc.battery_condition AS declaredBatteryCondition,
          dc.body_grade AS declaredBodyGrade,
          dc.back_glass_condition AS declaredBackGlass,
          dc.water_damage AS declaredWaterDamage,
          dc.repair_history AS declaredRepairHistory,
          dc.component_checks_json AS declaredComponentChecksJson,
          dc.battery_health_pct AS declaredBatteryPct,
          dc.power_on AS declaredPowerOn,
          dc.icloud_frp_clear AS declaredIcloudClear,
          latest_ins.public_id AS inspectionPublicId,
          latest_ins.inspection_stage AS inspectionStage,
          latest_ins.physical_grade AS actualGrade,
          latest_ins.battery_health_pct AS actualBatteryPct,
          latest_ins.display_status AS displayStatus,
          latest_ins.camera_status AS cameraStatus,
          latest_ins.network_status AS networkStatus,
          latest_ins.verified_imei_1 AS verifiedImei1,
          latest_ins.verified_imei_2 AS verifiedImei2,
          latest_ins.component_results_json AS componentResultsJson,
          latest_ins.inspection_photo_file_ids_json AS inspectionPhotoFileIdsJson,
          latest_ins.repair_history_notes AS repairHistoryNotes,
          latest_ins.is_suspicious AS isSuspicious,
          latest_ins.suspicious_reason AS suspiciousReason,
          latest_ins.recommended_deduction_paise AS recommendedDeductionPaise,
          latest_ins.recommended_price_paise AS recommendedPricePaise,
          latest_ins.imei_matched AS imeiMatched,
          latest_ins.lock_check_passed AS lockCheckPassed,
          latest_ins.status AS inspectionStatus,
          latest_ins.notes AS inspectionNotes,
          latest_ins.inspected_at AS inspectedAt
        FROM sell_order_items soi
        JOIN sell_orders so ON so.id = soi.sell_order_id
        JOIN devices d ON d.id = soi.device_id
        JOIN brands b ON b.id = d.brand_id
        JOIN device_models dm ON dm.id = d.model_id
        JOIN device_variants dv ON dv.id = d.variant_id
        JOIN device_imeis di ON di.device_id = d.id
        LEFT JOIN device_conditions dc ON dc.device_id = d.id
        LEFT JOIN device_inspections latest_ins ON latest_ins.id = (
          SELECT id FROM device_inspections WHERE sell_order_item_id = soi.id ORDER BY id DESC LIMIT 1
        )
        WHERE ${where}
        ORDER BY CASE WHEN soi.item_status IN ('RECEIVED', 'UNDER_INSPECTION') THEN 0 ELSE 1 END, soi.id DESC
        LIMIT ? OFFSET ?
      `)
      .all(...params, pagination.limit, pagination.offset) as Array<Record<string, unknown>>;

    const items = rawItems.map(
      ({ internalDeviceId, declaredComponentChecksJson, componentResultsJson, inspectionPhotoFileIdsJson, ...rest }) => {
        const sellerPhotoRows = this.db
          .prepare(`
            SELECT dimg.image_type AS imageType, sf.public_id AS filePublicId
            FROM device_images dimg
            JOIN stored_files sf ON sf.id = dimg.storage_file_id
            WHERE dimg.device_id = ? AND dimg.deleted_at IS NULL
          `)
          .all(Number(internalDeviceId)) as Array<{ imageType: string; filePublicId: string }>;

        let declaredComponentChecks: Record<string, unknown> = {};
        let componentResults: Record<string, unknown> = {};
        let insPhotoIds: string[] = [];
        try {
          declaredComponentChecks = declaredComponentChecksJson ? JSON.parse(String(declaredComponentChecksJson)) : {};
        } catch {
          declaredComponentChecks = {};
        }
        try {
          componentResults = componentResultsJson ? JSON.parse(String(componentResultsJson)) : {};
        } catch {
          componentResults = {};
        }
        try {
          insPhotoIds = inspectionPhotoFileIdsJson ? JSON.parse(String(inspectionPhotoFileIdsJson)) : [];
        } catch {
          insPhotoIds = [];
        }

        return {
          ...rest,
          declaredWaterDamage: rest.declaredWaterDamage === 1,
          declaredComponentChecks,
          componentResults,
          sellerPhotos: sellerPhotoRows.map((p) => ({
            imageType: p.imageType,
            filePublicId: p.filePublicId,
            signedUrl: this.storage.createSignedDownloadUrl(p.filePublicId, 600).url,
          })),
          inspectorPhotos: insPhotoIds.map((fid) => ({
            filePublicId: fid,
            signedUrl: this.storage.createSignedDownloadUrl(String(fid), 600).url,
          })),
        };
      }
    );

    return { items, total: countRow.cnt };
  }

  recordExtendedInspection(
    inspectorUserId: number,
    input: {
      itemPublicId: string;
      checkpointPublicId?: string;
      inspectionStage: 'INITIAL' | 'CHECKPOINT_PHYSICAL' | 'FINAL_QC';
      physicalGrade: 'A_MINT' | 'B_GOOD' | 'C_FAIR' | 'D_DAMAGED' | 'FAILED';
      displayStatus: string;
      cameraStatus: string;
      networkStatus: string;
      batteryHealthPct: number;
      repairHistoryNotes?: string;
      verifiedImei1?: string;
      verifiedImei2?: string;
      componentResults?: Record<string, string>;
      isSuspicious: boolean;
      suspiciousReason?: string;
      recommendedDeductionPaise: number;
      recommendedPricePaise: number;
      imeiMatched: boolean;
      lockCheckPassed: boolean;
      status: 'PASSED' | 'FAILED' | 'REVISED_OFFER_NEEDED';
      notes?: string;
      inspectionPhotoFileIds?: string[];
      expectedVersion?: number;
    }
  ) {
    const requireMandatory = this.settings.getBoolean('inspections.require_mandatory_qc_fields', true);
    if (requireMandatory && (!input.displayStatus || !input.cameraStatus || !input.networkStatus)) {
      throw new ApiError(
        400,
        'MANDATORY_QC_FIELDS_MISSING',
        'Display, camera, and network inspection statuses are mandatory per system rules'
      );
    }
    if (input.isSuspicious && !input.suspiciousReason) {
      throw new ApiError(400, 'SUSPICIOUS_REASON_REQUIRED', 'Please provide a reason when flagging a device as suspicious');
    }

    const item = this.db
      .prepare(`
        SELECT soi.id, soi.sell_order_id, soi.device_id, soi.item_status,
               so.status AS order_status, so.version AS order_version, di.imei_1 AS declared_imei1
        FROM sell_order_items soi
        JOIN sell_orders so ON so.id = soi.sell_order_id
        JOIN device_imeis di ON di.device_id = soi.device_id
        WHERE soi.public_id = ?
      `)
      .get(input.itemPublicId) as
      | {
          id: number;
          sell_order_id: number;
          device_id: number;
          item_status: string;
          order_status: string;
          order_version: number;
          declared_imei1: string;
        }
      | undefined;

    if (!item) throw new ApiError(404, 'ORDER_ITEM_NOT_FOUND', 'Order item not found');
    if (input.expectedVersion !== undefined && item.order_version !== input.expectedVersion) {
      throw new ApiError(409, 'CONCURRENT_MODIFICATION', 'Order was updated concurrently by another user');
    }

    const allowedStates = [
      'RECEIVED',
      'UNDER_INSPECTION',
      'INSPECTION_PASSED',
      'REVISED_OFFER_SENT',
      'UNDER_INVESTIGATION',
      'FINAL_OFFER_GENERATED',
      'AWAITING_FINAL_SELLER_APPROVAL',
    ];
    if (input.inspectionStage !== 'INITIAL' && !allowedStates.includes(item.item_status)) {
      throw new ApiError(400, 'ITEM_NOT_RECEIVED', 'Device must be received at checkpoint before physical QC');
    }

    let checkpointId: number | null = null;
    if (input.checkpointPublicId) {
      const cp = this.db.prepare('SELECT id FROM checkpoints WHERE public_id = ?').get(input.checkpointPublicId) as
        | { id: number }
        | undefined;
      if (!cp) throw new ApiError(404, 'CHECKPOINT_NOT_FOUND', 'Checkpoint not found');
      checkpointId = cp.id;
    }

    const effectiveImeiMatched =
      input.verifiedImei1 && input.verifiedImei1.trim() !== item.declared_imei1 ? false : input.imeiMatched;

    const inspectionPublicId = generatePublicId('ins');
    const checklist = {
      display: input.displayStatus,
      camera: input.cameraStatus,
      network: input.networkStatus,
      batteryHealthPct: input.batteryHealthPct,
      ...(input.componentResults || {}),
    };

    return this.db.transaction(() => {
      this.db
        .prepare(`
          INSERT INTO device_inspections (
            public_id, sell_order_item_id, device_id, inspector_id, checkpoint_id,
            inspection_stage, physical_grade, functional_checklist_json, component_results_json,
            verified_imei_1, verified_imei_2,
            imei_matched, lock_check_passed, recommended_price_paise, status, notes,
            battery_health_pct, display_status, camera_status, network_status,
            repair_history_notes, is_suspicious, suspicious_reason,
            recommended_deduction_paise, inspection_photo_file_ids_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          inspectionPublicId,
          item.id,
          item.device_id,
          inspectorUserId,
          checkpointId,
          input.inspectionStage,
          input.physicalGrade,
          JSON.stringify(checklist),
          JSON.stringify(input.componentResults || checklist),
          input.verifiedImei1?.trim() ?? item.declared_imei1,
          input.verifiedImei2?.trim() ?? null,
          effectiveImeiMatched ? 1 : 0,
          input.lockCheckPassed ? 1 : 0,
          input.recommendedPricePaise,
          input.status,
          input.notes ?? null,
          input.batteryHealthPct,
          input.displayStatus,
          input.cameraStatus,
          input.networkStatus,
          input.repairHistoryNotes ?? null,
          input.isSuspicious ? 1 : 0,
          input.suspiciousReason ?? null,
          input.recommendedDeductionPaise,
          JSON.stringify(input.inspectionPhotoFileIds || [])
        );

      const nextItemStatus =
        input.status === 'PASSED'
          ? 'INSPECTION_PASSED'
          : input.status === 'FAILED'
          ? 'INSPECTION_FAILED'
          : 'REVISED_OFFER_SENT';

      this.db
        .prepare(`
          UPDATE sell_order_items
          SET item_status = ?,
              approved_price_paise = CASE WHEN ? = 'PASSED' THEN ? ELSE approved_price_paise END,
              version = version + 1,
              updated_by = ?,
              updated_at = datetime('now')
          WHERE id = ?
        `)
        .run(nextItemStatus, input.status, input.recommendedPricePaise, inspectorUserId, item.id);

      this.db
        .prepare(`
          INSERT INTO item_status_history (sell_order_id, sell_order_item_id, from_status, to_status, changed_by, change_reason)
          VALUES (?, ?, ?, ?, ?, ?)
        `)
        .run(
          item.sell_order_id,
          item.id,
          item.item_status,
          nextItemStatus,
          inspectorUserId,
          input.notes || `Extended QC recorded (${input.status})`
        );

      const nextDeviceStatus = input.status === 'FAILED' ? 'REJECTED' : 'UNDER_INSPECTION';
      this.db
        .prepare("UPDATE devices SET status = ?, is_suspicious = CASE WHEN ? = 1 THEN 1 ELSE is_suspicious END, suspicious_reason = COALESCE(?, suspicious_reason), updated_by = ?, updated_at = datetime('now') WHERE id = ?")
        .run(nextDeviceStatus, input.isSuspicious ? 1 : 0, input.suspiciousReason ?? null, inspectorUserId, item.device_id);

      if (item.order_status !== 'INSPECTION_IN_PROGRESS') {
        this.db
          .prepare("UPDATE sell_orders SET status = 'INSPECTION_IN_PROGRESS', version = version + 1, updated_by = ?, updated_at = datetime('now') WHERE id = ?")
          .run(inspectorUserId, item.sell_order_id);
        this.db
          .prepare(`
            INSERT INTO order_status_history (sell_order_id, from_status, to_status, changed_by, change_reason)
            VALUES (?, ?, 'INSPECTION_IN_PROGRESS', ?, 'Extended QC inspection recorded')
          `)
          .run(item.sell_order_id, item.order_status, inspectorUserId);
      } else {
        this.db
          .prepare("UPDATE sell_orders SET version = version + 1, updated_by = ?, updated_at = datetime('now') WHERE id = ?")
          .run(inspectorUserId, item.sell_order_id);
      }

      this.audit.record({
        actorUserId: inspectorUserId,
        actorType: 'ADMIN',
        action: 'EXTENDED_INSPECTION_RECORDED',
        entityType: 'device_inspections',
        entityId: inspectionPublicId,
        after: {
          itemPublicId: input.itemPublicId,
          status: input.status,
          imeiMatched: effectiveImeiMatched,
          isSuspicious: input.isSuspicious,
          recommendedPricePaise: input.recommendedPricePaise,
        },
      });

      return { publicId: inspectionPublicId, status: input.status, imeiMatched: effectiveImeiMatched };
    })();
  }

  // Price Management
  getPricingOverview() {
    const variants = this.db
      .prepare(`
        SELECT dv.public_id AS variantPublicId, b.name AS brandName, dm.model_name AS modelName,
               dv.ram_gb AS ramGb, dv.storage_gb AS storageGb, dv.color,
               dv.base_procurement_price_paise AS baseProcurementPricePaise,
               dv.is_active AS isActive, dv.updated_at AS updatedAt
        FROM device_variants dv
        JOIN device_models dm ON dm.id = dv.model_id
        JOIN brands b ON b.id = dm.brand_id
        ORDER BY b.sort_order ASC, dm.model_name ASC, dv.storage_gb ASC
      `)
      .all();

    const rules = this.db
      .prepare(`
        SELECT public_id AS publicId, rule_type AS ruleType, rule_key AS ruleKey, label,
               deduction_type AS deductionType, deduction_value AS deductionValue,
               is_active AS isActive, updated_at AS updatedAt
        FROM pricing_rules
        ORDER BY rule_type ASC, id ASC
      `)
      .all();

    const history = this.db
      .prepare(`
        SELECT ph.public_id AS publicId, ph.target_type AS targetType, ph.target_public_id AS targetPublicId,
               ph.target_label AS targetLabel, ph.previous_value AS previousValue, ph.new_value AS newValue,
               ph.reason, ph.created_at AS createdAt, COALESCE(au.employee_code, u.email) AS changedBy
        FROM price_history ph
        JOIN users u ON u.id = ph.changed_by
        LEFT JOIN admin_users au ON au.user_id = u.id
        ORDER BY ph.id DESC
        LIMIT 50
      `)
      .all();

    return { variants, rules, history };
  }

  updateVariantPrice(adminUserId: number, variantPublicId: string, newPricePaise: number, reason: string) {
    const row = this.db
      .prepare(`
        SELECT dv.id, dv.base_procurement_price_paise, b.name || ' ' || dm.model_name || ' (' || dv.ram_gb || '/' || dv.storage_gb || 'GB)' AS label
        FROM device_variants dv
        JOIN device_models dm ON dm.id = dv.model_id
        JOIN brands b ON b.id = dm.brand_id
        WHERE dv.public_id = ?
      `)
      .get(variantPublicId) as { id: number; base_procurement_price_paise: number; label: string } | undefined;

    if (!row) throw new ApiError(404, 'VARIANT_NOT_FOUND', 'Device variant not found');

    this.db.transaction(() => {
      this.db
        .prepare("UPDATE device_variants SET base_procurement_price_paise = ?, updated_at = datetime('now') WHERE id = ?")
        .run(newPricePaise, row.id);

      this.db
        .prepare(`
          INSERT INTO price_history (public_id, target_type, target_public_id, target_label, previous_value, new_value, reason, changed_by)
          VALUES (?, 'VARIANT_BASE', ?, ?, ?, ?, ?, ?)
        `)
        .run(
          generatePublicId('ph'),
          variantPublicId,
          row.label,
          row.base_procurement_price_paise,
          newPricePaise,
          reason,
          adminUserId
        );

      this.audit.record({
        actorUserId: adminUserId,
        actorType: 'ADMIN',
        action: 'VARIANT_PRICE_UPDATED',
        entityType: 'device_variants',
        entityId: variantPublicId,
        before: { basePricePaise: row.base_procurement_price_paise },
        after: { basePricePaise: newPricePaise, reason },
      });
    })();

    return { variantPublicId, baseProcurementPricePaise: newPricePaise };
  }

  updatePricingRule(adminUserId: number, rulePublicId: string, deductionValue: number, isActive: boolean, reason: string) {
    const row = this.db
      .prepare('SELECT id, label, deduction_value FROM pricing_rules WHERE public_id = ?')
      .get(rulePublicId) as { id: number; label: string; deduction_value: number } | undefined;
    if (!row) throw new ApiError(404, 'PRICING_RULE_NOT_FOUND', 'Pricing rule not found');

    this.db.transaction(() => {
      this.db
        .prepare("UPDATE pricing_rules SET deduction_value = ?, is_active = ?, updated_by = ?, updated_at = datetime('now') WHERE id = ?")
        .run(deductionValue, isActive ? 1 : 0, adminUserId, row.id);

      this.db
        .prepare(`
          INSERT INTO price_history (public_id, target_type, target_public_id, target_label, previous_value, new_value, reason, changed_by)
          VALUES (?, 'PRICING_RULE', ?, ?, ?, ?, ?, ?)
        `)
        .run(generatePublicId('ph'), rulePublicId, row.label, row.deduction_value, deductionValue, reason, adminUserId);

      this.audit.record({
        actorUserId: adminUserId,
        actorType: 'ADMIN',
        action: 'PRICING_RULE_UPDATED',
        entityType: 'pricing_rules',
        entityId: rulePublicId,
        before: { deductionValue: row.deduction_value },
        after: { deductionValue, isActive, reason },
      });
    })();

    return { rulePublicId, deductionValue, isActive };
  }

  manualOverrideItemPrice(adminUserId: number, itemPublicId: string, overridePricePaise: number, reason: string) {
    const item = this.db
      .prepare(`
        SELECT soi.id, soi.sell_order_id, soi.current_offer_paise, d.public_id AS devicePublicId
        FROM sell_order_items soi
        JOIN devices d ON d.id = soi.device_id
        WHERE soi.public_id = ?
      `)
      .get(itemPublicId) as
      | { id: number; sell_order_id: number; current_offer_paise: number; devicePublicId: string }
      | undefined;

    if (!item) throw new ApiError(404, 'ORDER_ITEM_NOT_FOUND', 'Order item not found');

    this.db.transaction(() => {
      const prev = item.current_offer_paise;
      this.db
        .prepare("UPDATE sell_order_items SET current_offer_paise = ?, approved_price_paise = ?, updated_at = datetime('now') WHERE id = ?")
        .run(overridePricePaise, overridePricePaise, item.id);

      this.db
        .prepare(`
          INSERT INTO price_history (public_id, target_type, target_public_id, target_label, previous_value, new_value, reason, changed_by)
          VALUES (?, 'MANUAL_OVERRIDE', ?, ?, ?, ?, ?, ?)
        `)
        .run(
          generatePublicId('ph'),
          itemPublicId,
          `Order Item ${itemPublicId} (${item.devicePublicId})`,
          prev,
          overridePricePaise,
          reason,
          adminUserId
        );

      this.audit.record({
        actorUserId: adminUserId,
        actorType: 'ADMIN',
        action: 'MANUAL_PRICE_OVERRIDE',
        entityType: 'sell_order_items',
        entityId: itemPublicId,
        before: { pricePaise: prev },
        after: { pricePaise: overridePricePaise, reason },
      });
    })();

    return { itemPublicId, overridePricePaise };
  }

  // Logistics, Purchases, Payments, Documents, Staff, Reports
  createCheckpoint(
    adminUserId: number,
    input: { code: string; name: string; addressLine1: string; city: string; state: string; pincode: string; phone: string; capacityPerDay?: number }
  ) {
    const publicId = generatePublicId('chk');
    try {
      this.db
        .prepare(`
          INSERT INTO checkpoints (public_id, code, name, address_line1, city, state, pincode, phone, capacity_per_day, created_by, updated_by)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          publicId,
          input.code.toUpperCase(),
          input.name,
          input.addressLine1,
          input.city,
          input.state,
          input.pincode,
          input.phone,
          input.capacityPerDay ?? 100,
          adminUserId,
          adminUserId
        );
    } catch {
      throw new ApiError(409, 'CHECKPOINT_CODE_EXISTS', 'Checkpoint code already exists');
    }
    return { publicId, code: input.code.toUpperCase(), name: input.name };
  }

  addCheckpointServiceability(
    checkpointPublicId: string,
    input: { pincode: string; city: string; state: string; pickupSupported: boolean; dropSupported: boolean; slaDays: number }
  ) {
    const cp = this.db.prepare('SELECT id FROM checkpoints WHERE public_id = ?').get(checkpointPublicId) as
      | { id: number }
      | undefined;
    if (!cp) throw new ApiError(404, 'CHECKPOINT_NOT_FOUND', 'Checkpoint not found');

    this.db
      .prepare(`
        INSERT OR REPLACE INTO checkpoint_serviceability (checkpoint_id, pincode, city, state, pickup_supported, drop_supported, sla_days, is_active)
        VALUES (?, ?, ?, ?, ?, ?, ?, 1)
      `)
      .run(cp.id, input.pincode, input.city, input.state, input.pickupSupported ? 1 : 0, input.dropSupported ? 1 : 0, input.slaDays);

    return { checkpointPublicId, pincode: input.pincode };
  }

  listShipmentsAdmin(pagination: { limit: number; offset: number }, status?: string) {
    const conds = ['1=1'];
    const params: unknown[] = [];
    if (status) {
      conds.push('sh.status = ?');
      params.push(status);
    }
    const where = conds.join(' AND ');
    const countRow = this.db.prepare(`SELECT COUNT(*) AS cnt FROM shipments sh WHERE ${where}`).get(...params) as { cnt: number };

    const items = this.db
      .prepare(`
        SELECT sh.public_id AS publicId, sh.shipment_number AS shipmentNumber,
               so.public_id AS orderPublicId, so.order_number AS orderNumber,
               sp.full_name AS sellerName, sh.shipment_mode AS shipmentMode,
               sh.awb_number AS awbNumber, sh.tracking_url AS trackingUrl,
               sh.status, cp.public_id AS checkpointPublicId, cp.name AS checkpointName,
               cur.name AS courierName, sh.dispatched_at AS dispatchedAt, sh.delivered_at AS deliveredAt,
               (SELECT GROUP_CONCAT(soi.public_id) FROM shipment_items si JOIN sell_order_items soi ON soi.id = si.sell_order_item_id WHERE si.shipment_id = sh.id) AS itemPublicIdsCsv
        FROM shipments sh
        JOIN sell_orders so ON so.id = sh.sell_order_id
        JOIN seller_profiles sp ON sp.id = sh.seller_id
        LEFT JOIN checkpoints cp ON cp.id = sh.checkpoint_id
        LEFT JOIN courier_partners cur ON cur.id = sh.courier_partner_id
        WHERE ${where}
        ORDER BY sh.id DESC
        LIMIT ? OFFSET ?
      `)
      .all(...params, pagination.limit, pagination.offset);

    return { items, total: countRow.cnt };
  }

  listPurchasesAdmin(pagination: { limit: number; offset: number }, filter?: string) {
    const conds = ['1=1'];
    const params: unknown[] = [];
    if (filter === 'PARTIAL') {
      conds.push('pr.total_items < so.total_declared_devices');
    } else if (filter && filter !== 'ALL') {
      conds.push('pr.status = ?');
      params.push(filter);
    }

    const where = conds.join(' AND ');
    const countRow = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM purchase_records pr JOIN sell_orders so ON so.id = pr.sell_order_id WHERE ${where}`)
      .get(...params) as { cnt: number };

    const items = this.db
      .prepare(`
        SELECT pr.public_id AS publicId, pr.purchase_number AS purchaseNumber,
               so.public_id AS orderPublicId, so.order_number AS orderNumber,
               so.total_declared_devices AS orderDeclaredDevices,
               sp.public_id AS sellerPublicId, sp.full_name AS sellerName,
               pr.total_items AS totalItems, pr.total_amount_paise AS totalAmountPaise,
               pr.status, pr.approved_at AS approvedAt, pr.completed_at AS completedAt
        FROM purchase_records pr
        JOIN sell_orders so ON so.id = pr.sell_order_id
        JOIN seller_profiles sp ON sp.id = pr.seller_id
        WHERE ${where}
        ORDER BY pr.id DESC
        LIMIT ? OFFSET ?
      `)
      .all(...params, pagination.limit, pagination.offset);

    // Also return orders ready for purchase approval (at least 1 unpurchased item in INSPECTION_PASSED or FINAL_APPROVED_BY_SELLER)
    const readyForApproval = this.db
      .prepare(`
        SELECT so.public_id AS orderPublicId, so.order_number AS orderNumber,
               sp.public_id AS sellerPublicId, sp.full_name AS sellerName, sp.kyc_status AS sellerKycStatus,
               COUNT(soi.id) AS readyItemsCount,
               COALESCE(SUM(COALESCE(NULLIF(soi.approved_price_paise, 0), soi.current_offer_paise)), 0) AS totalReadyAmountPaise
        FROM sell_orders so
        JOIN seller_profiles sp ON sp.id = so.seller_id
        JOIN sell_order_items soi ON soi.sell_order_id = so.id
        WHERE soi.item_status IN ('INSPECTION_PASSED', 'FINAL_APPROVED_BY_SELLER')
          AND NOT EXISTS (SELECT 1 FROM purchase_items pi WHERE pi.sell_order_item_id = soi.id)
        GROUP BY so.id
        ORDER BY so.id DESC
      `)
      .all();

    return { items, total: countRow.cnt, readyForApproval };
  }

  listPaymentsAdmin(pagination: { limit: number; offset: number }, status?: string) {
    const conds = ['1=1'];
    const params: unknown[] = [];
    if (status && status !== 'ALL') {
      conds.push('pr.status = ?');
      params.push(status);
    }

    const where = conds.join(' AND ');
    const countRow = this.db.prepare(`SELECT COUNT(*) AS cnt FROM payment_records pr WHERE ${where}`).get(...params) as { cnt: number };

    const items = this.db
      .prepare(`
        SELECT pr.public_id AS publicId, pr.payment_reference AS paymentReference,
               pur.public_id AS purchasePublicId, pur.purchase_number AS purchaseNumber,
               sp.public_id AS sellerPublicId, sp.full_name AS sellerName,
               pr.payment_mode AS paymentMode, pr.amount_paise AS amountPaise,
               pr.status, pr.failure_reason AS failureReason,
               pr.paid_at AS paidAt, pr.created_at AS createdAt,
               sba.account_number_masked AS bankAccountMasked, sba.ifsc_code AS ifscCode,
               (SELECT pref.utr_number FROM payment_references pref WHERE pref.payment_record_id = pr.id LIMIT 1) AS utrNumber,
               (SELECT COUNT(*) FROM payment_allocations pa WHERE pa.payment_record_id = pr.id) AS allocationCount
        FROM payment_records pr
        JOIN purchase_records pur ON pur.id = pr.purchase_record_id
        JOIN seller_profiles sp ON sp.id = pr.seller_id
        LEFT JOIN seller_bank_accounts sba ON sba.id = pr.bank_account_id
        WHERE ${where}
        ORDER BY pr.id DESC
        LIMIT ? OFFSET ?
      `)
      .all(...params, pagination.limit, pagination.offset);

    const paymentQueue = this.db
      .prepare(`
        SELECT pur.public_id AS purchasePublicId, pur.purchase_number AS purchaseNumber,
               sp.public_id AS sellerPublicId, sp.full_name AS sellerName,
               pur.total_items AS totalItems, pur.total_amount_paise AS totalAmountPaise,
               COALESCE((SELECT SUM(pay.amount_paise) FROM payment_records pay WHERE pay.purchase_record_id = pur.id AND pay.status NOT IN ('FAILED', 'REVERSED')), 0) AS paidSoFarPaise,
               pur.total_amount_paise - COALESCE((SELECT SUM(pay.amount_paise) FROM payment_records pay WHERE pay.purchase_record_id = pur.id AND pay.status NOT IN ('FAILED', 'REVERSED')), 0) AS remainingBalancePaise,
               pur.status AS purchaseStatus,
               (SELECT sba.public_id FROM seller_bank_accounts sba WHERE sba.seller_id = sp.id AND sba.deleted_at IS NULL ORDER BY sba.is_primary DESC LIMIT 1) AS primaryBankPublicId,
               (SELECT sba.account_number_masked FROM seller_bank_accounts sba WHERE sba.seller_id = sp.id AND sba.deleted_at IS NULL ORDER BY sba.is_primary DESC LIMIT 1) AS primaryBankMasked
        FROM purchase_records pur
        JOIN seller_profiles sp ON sp.id = pur.seller_id
        WHERE pur.status IN ('APPROVED', 'PAYMENT_INITIATED')
          AND pur.total_amount_paise > COALESCE((SELECT SUM(pay.amount_paise) FROM payment_records pay WHERE pay.purchase_record_id = pur.id AND pay.status = 'COMPLETED'), 0)
        ORDER BY pur.id ASC
      `)
      .all();

    return { items, total: countRow.cnt, paymentQueue };
  }

  updatePaymentStatus(
    adminUserId: number,
    paymentPublicId: string,
    input: { status: 'COMPLETED' | 'FAILED'; utrNumber?: string; failureReason?: string }
  ) {
    const pay = this.db
      .prepare('SELECT id, purchase_record_id, seller_id, amount_paise, status, payment_reference FROM payment_records WHERE public_id = ?')
      .get(paymentPublicId) as
      | { id: number; purchase_record_id: number; seller_id: number; amount_paise: number; status: string; payment_reference: string }
      | undefined;

    if (!pay) throw new ApiError(404, 'PAYMENT_NOT_FOUND', 'Payment record not found');

    this.db.transaction(() => {
      this.db
        .prepare(`
          UPDATE payment_records
          SET status = ?,
              approved_by = ?,
              paid_at = CASE WHEN ? = 'COMPLETED' THEN datetime('now') ELSE paid_at END,
              failure_reason = ?,
              updated_at = datetime('now')
          WHERE id = ?
        `)
        .run(input.status, adminUserId, input.status, input.failureReason ?? null, pay.id);

      if (input.status === 'COMPLETED') {
        if (input.utrNumber) {
          this.db
            .prepare('INSERT OR IGNORE INTO payment_references (payment_record_id, provider_name, utr_number) VALUES (?, ?, ?)')
            .run(pay.id, 'MANUAL_BANK_TRANSFER', input.utrNumber);
        }
        const purchase = this.db
          .prepare('SELECT sell_order_id, total_amount_paise FROM purchase_records WHERE id = ?')
          .get(pay.purchase_record_id) as { sell_order_id: number; total_amount_paise: number };

        const totalPaidRow = this.db
          .prepare("SELECT COALESCE(SUM(amount_paise), 0) AS totalPaid FROM payment_records WHERE purchase_record_id = ? AND status = 'COMPLETED'")
          .get(pay.purchase_record_id) as { totalPaid: number };

        if (totalPaidRow.totalPaid >= purchase.total_amount_paise) {
          this.db
            .prepare("UPDATE purchase_records SET status = 'PAID', completed_at = datetime('now'), updated_by = ? WHERE id = ?")
            .run(adminUserId, pay.purchase_record_id);

          this.db
            .prepare("UPDATE sell_orders SET status = 'COMPLETED', version = version + 1, updated_by = ? WHERE id = ?")
            .run(adminUserId, purchase.sell_order_id);

          const purItems = this.db
            .prepare('SELECT sell_order_item_id, device_id FROM purchase_items WHERE purchase_record_id = ?')
            .all(pay.purchase_record_id) as Array<{ sell_order_item_id: number; device_id: number }>;
          for (const pi of purItems) {
            this.db.prepare("UPDATE sell_order_items SET item_status = 'PURCHASED', version = version + 1 WHERE id = ?").run(pi.sell_order_item_id);
            this.db.prepare("UPDATE devices SET status = 'PURCHASED' WHERE id = ?").run(pi.device_id);
          }

          const now = new Date();
          const fyStart = now.getUTCMonth() >= 3 ? now.getUTCFullYear() : now.getUTCFullYear() - 1;
          const fy = `${fyStart}-${String(fyStart + 1).slice(-2)}`;
          this.db
            .prepare(`
              INSERT OR IGNORE INTO purchase_registers (
                public_id, register_entry_number, purchase_record_id, payment_record_id,
                seller_id, entry_date, gross_amount_paise, deductions_paise, net_amount_paise,
                gst_amount_paise, financial_year, recorded_by
              ) VALUES (?, ?, ?, ?, ?, date('now'), ?, 0, ?, 0, ?, ?)
            `)
            .run(
              generatePublicId('reg'),
              generateImmutableRef('REG'),
              pay.purchase_record_id,
              pay.id,
              pay.seller_id,
              purchase.total_amount_paise,
              purchase.total_amount_paise,
              fy,
              adminUserId
            );
        }
      }

      this.audit.record({
        actorUserId: adminUserId,
        actorType: 'ADMIN',
        action: `PAYMENT_MARKED_${input.status}`,
        entityType: 'payment_records',
        entityId: paymentPublicId,
        before: { status: pay.status },
        after: input,
      });
    })();

    return { publicId: paymentPublicId, status: input.status };
  }

  processBulkPayments(
    adminUserId: number,
    input: {
      purchasePublicIds: string[];
      paymentMode: 'IMPS' | 'NEFT' | 'RTGS' | 'UPI';
      batchReferencePrefix: string;
    }
  ) {
    return this.db.transaction(() => {
      const created: Array<{ purchasePublicId: string; paymentReference: string; amountPaise: number }> = [];
      let idx = 1;
      for (const purPubId of input.purchasePublicIds) {
        const pur = this.db
          .prepare(`
            SELECT id, sell_order_id, seller_id, total_amount_paise, status
            FROM purchase_records WHERE public_id = ?
          `)
          .get(purPubId) as
          | { id: number; sell_order_id: number; seller_id: number; total_amount_paise: number; status: string }
          | undefined;

        if (!pur || !['APPROVED', 'PAYMENT_INITIATED'].includes(pur.status)) {
          throw new ApiError(400, 'INVALID_BULK_PURCHASE', `Purchase ${purPubId} is not eligible for payout`);
        }

        const paidRow = this.db
          .prepare("SELECT COALESCE(SUM(amount_paise), 0) AS allocatedPaise FROM payment_records WHERE purchase_record_id = ? AND status NOT IN ('FAILED', 'REVERSED')")
          .get(pur.id) as { allocatedPaise: number };
        const remainingPaise = pur.total_amount_paise - paidRow.allocatedPaise;
        if (remainingPaise <= 0) {
          throw new ApiError(400, 'PAYMENT_EXCEEDS_PURCHASE_VALUE', `Purchase ${purPubId} has no remaining payable balance`);
        }

        const bank = this.db
          .prepare('SELECT id FROM seller_bank_accounts WHERE seller_id = ? AND deleted_at IS NULL ORDER BY is_primary DESC, id DESC LIMIT 1')
          .get(pur.seller_id) as { id: number } | undefined;
        if (!bank) {
          throw new ApiError(400, 'MISSING_BANK_ACCOUNT', `Seller for purchase ${purPubId} has no bank account on file`);
        }

        const payPublicId = generatePublicId('pay');
        const payRef = generateImmutableRef('PAY');
        const payRes = this.db
          .prepare(`
            INSERT INTO payment_records (
              public_id, payment_reference, purchase_record_id, seller_id, bank_account_id,
              payment_mode, amount_paise, status, initiated_by, approved_by, paid_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, 'COMPLETED', ?, ?, datetime('now'))
          `)
          .run(payPublicId, payRef, pur.id, pur.seller_id, bank.id, input.paymentMode, remainingPaise, adminUserId, adminUserId);

        const paymentId = Number(payRes.lastInsertRowid);
        const purItems = this.db
          .prepare('SELECT id, sell_order_item_id, device_id, net_payable_paise FROM purchase_items WHERE purchase_record_id = ?')
          .all(pur.id) as Array<{ id: number; sell_order_item_id: number; device_id: number; net_payable_paise: number }>;

        let toAllocate = remainingPaise;
        for (const pi of purItems) {
          const itemPaid = this.db
            .prepare("SELECT COALESCE(SUM(pa.allocated_amount_paise), 0) AS alloc FROM payment_allocations pa JOIN payment_records pr ON pr.id = pa.payment_record_id WHERE pa.purchase_item_id = ? AND pr.status NOT IN ('FAILED', 'REVERSED')")
            .get(pi.id) as { alloc: number };
          const alloc = Math.min(toAllocate, Math.max(0, pi.net_payable_paise - itemPaid.alloc));
          toAllocate -= alloc;
          if (alloc > 0) {
            this.db
              .prepare('INSERT INTO payment_allocations (payment_record_id, purchase_item_id, allocated_amount_paise) VALUES (?, ?, ?)')
              .run(paymentId, pi.id, alloc);
          }
          this.db.prepare("UPDATE sell_order_items SET item_status = 'PURCHASED', version = version + 1 WHERE id = ?").run(pi.sell_order_item_id);
          this.db.prepare("UPDATE devices SET status = 'PURCHASED' WHERE id = ?").run(pi.device_id);
        }

        this.db
          .prepare('INSERT INTO payment_references (payment_record_id, provider_name, utr_number) VALUES (?, ?, ?)')
          .run(paymentId, 'BULK_PAYOUT_BATCH', `${input.batchReferencePrefix}-${String(idx++).padStart(3, '0')}`);

        const now = new Date();
        const fyStart = now.getUTCMonth() >= 3 ? now.getUTCFullYear() : now.getUTCFullYear() - 1;
        const fy = `${fyStart}-${String(fyStart + 1).slice(-2)}`;
        this.db
          .prepare(`
            INSERT OR IGNORE INTO purchase_registers (
              public_id, register_entry_number, purchase_record_id, payment_record_id,
              seller_id, entry_date, gross_amount_paise, deductions_paise, net_amount_paise,
              gst_amount_paise, financial_year, recorded_by
            ) VALUES (?, ?, ?, ?, ?, date('now'), ?, 0, ?, 0, ?, ?)
          `)
          .run(
            generatePublicId('reg'),
            generateImmutableRef('REG'),
            pur.id,
            paymentId,
            pur.seller_id,
            pur.total_amount_paise,
            pur.total_amount_paise,
            fy,
            adminUserId
          );

        this.db
          .prepare("UPDATE purchase_records SET status = 'PAID', completed_at = datetime('now'), updated_by = ? WHERE id = ?")
          .run(adminUserId, pur.id);
        this.db
          .prepare("UPDATE sell_orders SET status = 'COMPLETED', version = version + 1, updated_by = ? WHERE id = ?")
          .run(adminUserId, pur.sell_order_id);

        created.push({ purchasePublicId: purPubId, paymentReference: payRef, amountPaise: remainingPaise });
      }

      this.audit.record({
        actorUserId: adminUserId,
        actorType: 'ADMIN',
        action: 'BULK_PAYOUT_COMPLETED',
        entityType: 'payment_records',
        entityId: input.batchReferencePrefix,
        after: { count: created.length },
      });

      return { processedCount: created.length, payouts: created };
    })();
  }

  listDocumentsAdmin(pagination: { limit: number; offset: number }) {
    const countRow = this.db.prepare('SELECT COUNT(*) AS cnt FROM documents').get() as { cnt: number };
    const items = this.db
      .prepare(`
        SELECT doc.public_id AS publicId, doc.document_number AS documentNumber,
               doc.document_type AS documentType, doc.status, doc.content_hash AS contentHash,
               doc.generated_at AS generatedAt,
               sp.public_id AS sellerPublicId, sp.full_name AS sellerName,
               so.order_number AS orderNumber, pr.purchase_number AS purchaseNumber,
               (SELECT COUNT(*) FROM document_signatures ds WHERE ds.document_id = doc.id) AS signatureCount
        FROM documents doc
        JOIN seller_profiles sp ON sp.id = doc.seller_id
        LEFT JOIN sell_orders so ON so.id = doc.sell_order_id
        LEFT JOIN purchase_records pr ON pr.id = doc.purchase_record_id
        ORDER BY doc.id DESC
        LIMIT ? OFFSET ?
      `)
      .all(pagination.limit, pagination.offset);

    const templates = this.db
      .prepare('SELECT public_id AS publicId, template_code AS templateCode, title, document_category AS category, version FROM document_templates WHERE is_active = 1')
      .all();

    return { items, total: countRow.cnt, templates };
  }

  listStaffUsers() {
    const staff = this.db
      .prepare(`
        SELECT au.id, au.public_id AS adminPublicId, au.employee_code AS employeeCode,
               au.department, au.designation, au.is_super_admin AS isSuperAdmin,
               au.is_active AS isActive, au.created_at AS createdAt,
               u.mobile_number AS mobileNumber, u.email, u.account_status AS accountStatus
        FROM admin_users au
        JOIN users u ON u.id = au.user_id
        ORDER BY au.id ASC
      `)
      .all() as Array<Record<string, unknown>>;

    return staff.map((s) => {
      const roles = this.db
        .prepare(`
          SELECT r.code, r.name
          FROM admin_user_roles aur
          JOIN roles r ON r.id = aur.role_id
          WHERE aur.admin_user_id = ?
        `)
        .all(Number(s.id));
      const { id: _id, ...rest } = s;
      return { ...rest, isSuperAdmin: s.isSuperAdmin === 1, isActive: s.isActive === 1, roles };
    });
  }

  listPermissionsCatalog() {
    return this.db.prepare('SELECT code, module, description FROM permissions ORDER BY module ASC, code ASC').all();
  }

  updateRolePermissions(actorUserId: number, roleCode: string, permissionCodes: string[]) {
    const role = this.db.prepare('SELECT id, code FROM roles WHERE code = ?').get(roleCode) as
      | { id: number; code: string }
      | undefined;
    if (!role) throw new ApiError(404, 'ROLE_NOT_FOUND', 'Role not found');
    if (role.code === 'SUPER_ADMIN') {
      throw new ApiError(400, 'SUPER_ADMIN_IMMUTABLE', 'SUPER_ADMIN permissions cannot be restricted');
    }

    this.db.transaction(() => {
      this.db.prepare('DELETE FROM role_permissions WHERE role_id = ?').run(role.id);
      const getPerm = this.db.prepare('SELECT id FROM permissions WHERE code = ?');
      const insertPerm = this.db.prepare('INSERT OR IGNORE INTO role_permissions (role_id, permission_id) VALUES (?, ?)');
      for (const code of permissionCodes) {
        const perm = getPerm.get(code) as { id: number } | undefined;
        if (perm) insertPerm.run(role.id, perm.id);
      }

      this.audit.record({
        actorUserId,
        actorType: 'ADMIN',
        action: 'ROLE_PERMISSIONS_UPDATED',
        entityType: 'roles',
        entityId: roleCode,
        after: { permissionCount: permissionCodes.length },
      });
    })();

    return { roleCode, permissions: permissionCodes };
  }

  replySupportTicket(adminUserId: number, ticketPublicId: string, messageBody: string, isInternalNote: boolean, nextStatus?: string) {
    const ticket = this.db.prepare('SELECT id, status FROM support_tickets WHERE public_id = ?').get(ticketPublicId) as
      | { id: number; status: string }
      | undefined;
    if (!ticket) throw new ApiError(404, 'TICKET_NOT_FOUND', 'Support ticket not found');

    this.db.transaction(() => {
      this.db
        .prepare('INSERT INTO support_messages (ticket_id, sender_user_id, message_body, is_internal_note) VALUES (?, ?, ?, ?)')
        .run(ticket.id, adminUserId, messageBody, isInternalNote ? 1 : 0);

      if (nextStatus) {
        this.db
          .prepare("UPDATE support_tickets SET status = ?, assigned_to = ?, updated_at = datetime('now') WHERE id = ?")
          .run(nextStatus, adminUserId, ticket.id);
      }
    })();

    return { ticketPublicId, replied: true };
  }

  getTicketMessages(ticketPublicId: string) {
    const ticket = this.db
      .prepare(`
        SELECT st.id, st.public_id AS publicId, st.ticket_number AS ticketNumber,
               st.subject, st.category, st.priority, st.status, st.created_at AS createdAt,
               u.mobile_number AS requesterMobile, u.email AS requesterEmail
        FROM support_tickets st
        JOIN users u ON u.id = st.user_id
        WHERE st.public_id = ?
      `)
      .get(ticketPublicId) as Record<string, unknown> | undefined;
    if (!ticket) throw new ApiError(404, 'TICKET_NOT_FOUND', 'Ticket not found');

    const messages = this.db
      .prepare(`
        SELECT sm.message_body AS messageBody, sm.is_internal_note AS isInternalNote,
               sm.created_at AS createdAt, u.user_type AS senderType,
               COALESCE(au.employee_code, u.mobile_number) AS senderLabel
        FROM support_messages sm
        JOIN users u ON u.id = sm.sender_user_id
        LEFT JOIN admin_users au ON au.user_id = u.id
        WHERE sm.ticket_id = ?
        ORDER BY sm.id ASC
      `)
      .all(Number(ticket.id));

    const { id: _id, ...publicTicket } = ticket;
    return { ticket: publicTicket, messages };
  }

  listSavedFilters(adminUserId: number, module?: string) {
    if (module) {
      return this.db
        .prepare('SELECT public_id AS publicId, module, filter_name AS filterName, filter_json AS filterJson, created_at AS createdAt FROM saved_filters WHERE admin_user_id = ? AND module = ? ORDER BY id DESC')
        .all(adminUserId, module);
    }
    return this.db
      .prepare('SELECT public_id AS publicId, module, filter_name AS filterName, filter_json AS filterJson, created_at AS createdAt FROM saved_filters WHERE admin_user_id = ? ORDER BY id DESC')
      .all(adminUserId);
  }

  createSavedFilter(adminUserId: number, module: string, filterName: string, filterObj: Record<string, unknown>) {
    const publicId = generatePublicId('flt');
    this.db
      .prepare('INSERT INTO saved_filters (public_id, admin_user_id, module, filter_name, filter_json) VALUES (?, ?, ?, ?, ?)')
      .run(publicId, adminUserId, module, filterName, JSON.stringify(filterObj));
    return { publicId, module, filterName, filterObj };
  }

  deleteSavedFilter(adminUserId: number, filterPublicId: string) {
    this.db.prepare('DELETE FROM saved_filters WHERE public_id = ? AND admin_user_id = ?').run(filterPublicId, adminUserId);
    return { deleted: true };
  }

  exportDatasetCsv(dataset: 'sellers' | 'orders' | 'purchases' | 'payments' | 'inventory'): { filename: string; csv: string } {
    const escapeCsv = (val: unknown) => {
      const s = val === null || val === undefined ? '' : String(val);
      if (s.includes(',') || s.includes('"') || s.includes('\n')) {
        return `"${s.replaceAll('"', '""')}"`;
      }
      return s;
    };

    const toCsv = (headers: string[], rows: Array<Record<string, unknown>>) => {
      const lines = [headers.join(',')];
      for (const r of rows) {
        lines.push(headers.map((h) => escapeCsv(r[h])).join(','));
      }
      return '\uFEFF' + lines.join('\n');
    };

    if (dataset === 'sellers') {
      const { items } = this.listSellersDirectory({ limit: 1000, offset: 0 }, {});
      return {
        filename: 'sellers-export.csv',
        csv: toCsv(
          ['publicId', 'fullName', 'businessName', 'sellerCategory', 'mobileNumber', 'city', 'kycStatus', 'accountStatus', 'totalDevicesSold', 'totalPurchasePaise', 'registrationDate'],
          items as Array<Record<string, unknown>>
        ),
      };
    }
    if (dataset === 'orders') {
      const { items } = this.listOrdersAdmin({ limit: 1000, offset: 0 }, {});
      return {
        filename: 'sell-orders-export.csv',
        csv: toCsv(
          ['publicId', 'orderNumber', 'sellerName', 'sellerCategory', 'totalDeclaredDevices', 'expectedTotalPaise', 'location', 'status', 'priority', 'createdAt'],
          items as Array<Record<string, unknown>>
        ),
      };
    }
    if (dataset === 'purchases') {
      const { items } = this.listPurchasesAdmin({ limit: 1000, offset: 0 });
      return {
        filename: 'purchases-export.csv',
        csv: toCsv(
          ['publicId', 'purchaseNumber', 'orderNumber', 'sellerName', 'totalItems', 'totalAmountPaise', 'status', 'approvedAt'],
          items as Array<Record<string, unknown>>
        ),
      };
    }
    if (dataset === 'payments') {
      const { items } = this.listPaymentsAdmin({ limit: 1000, offset: 0 });
      return {
        filename: 'payments-export.csv',
        csv: toCsv(
          ['publicId', 'paymentReference', 'purchaseNumber', 'sellerName', 'paymentMode', 'amountPaise', 'status', 'utrNumber', 'paidAt'],
          items as Array<Record<string, unknown>>
        ),
      };
    }
    const { items } = this.listInventory({ limit: 1000, offset: 0 });
    return {
      filename: 'inventory-export.csv',
      csv: toCsv(
        ['devicePublicId', 'brandName', 'modelName', 'ramGb', 'storageGb', 'imei1', 'status', 'purchaseNumber', 'costPaise', 'inspectedGrade', 'checkpointLocation'],
        items as Array<Record<string, unknown>>
      ),
    };
  }
}
