import type { AppDatabase } from '../db/database.ts';
import { generatePublicId } from '../utils/crypto.ts';
import { ApiError } from '../utils/http.ts';
import { buildLegalDocumentPdf } from '../utils/pdf.ts';
import { AuditService } from './audit.service.ts';
import { computeKycProgressTracker } from './kyc-tracker.ts';

export class SellerPortalService {
  private readonly db: AppDatabase;
  private readonly audit: AuditService;

  constructor(db: AppDatabase) {
    this.db = db;
    this.audit = new AuditService(db);
  }

  getDashboard(userId: number, sellerId: number) {
    const seller = this.db
      .prepare(`
        SELECT sp.public_id AS publicId, sp.full_name AS fullName, sp.display_name AS displayName,
               sp.seller_category AS sellerCategory, sp.kyc_status AS kycStatus,
               sp.onboarding_status AS onboardingStatus, u.mobile_number AS mobileNumber,
               u.account_status AS accountStatus
        FROM seller_profiles sp
        JOIN users u ON u.id = sp.user_id
        WHERE sp.id = ? AND sp.deleted_at IS NULL
      `)
      .get(sellerId) as Record<string, unknown> | undefined;

    if (!seller) {
      throw new ApiError(404, 'SELLER_NOT_FOUND', 'Seller profile not found');
    }

    const kycProgress = computeKycProgressTracker(this.db, sellerId);

    const devicesRow = this.db
      .prepare('SELECT COUNT(*) AS cnt FROM devices WHERE seller_id = ? AND deleted_at IS NULL')
      .get(sellerId) as { cnt: number };

    const activeOrdersRow = this.db
      .prepare(`
        SELECT COUNT(*) AS cnt
        FROM sell_orders
        WHERE seller_id = ? AND deleted_at IS NULL
          AND status NOT IN ('COMPLETED', 'CANCELLED', 'REJECTED')
      `)
      .get(sellerId) as { cnt: number };

    const completedPurchasesRow = this.db
      .prepare("SELECT COUNT(*) AS cnt, COALESCE(SUM(total_amount_paise), 0) AS totalPaise FROM purchase_records WHERE seller_id = ? AND status = 'PAID'")
      .get(sellerId) as { cnt: number; totalPaise: number };

    const pendingPayRow = this.db
      .prepare(`
        SELECT COUNT(*) AS cnt, COALESCE(SUM(pr.total_amount_paise), 0) AS totalPaise
        FROM purchase_records pr
        WHERE pr.seller_id = ? AND pr.status IN ('PENDING_APPROVAL', 'APPROVED', 'PAYMENT_INITIATED')
      `)
      .get(sellerId) as { cnt: number; totalPaise: number };

    const pendingOffersRow = this.db
      .prepare(`
        SELECT COUNT(*) AS cnt
        FROM price_offers po
        JOIN sell_orders so ON so.id = po.sell_order_id
        WHERE so.seller_id = ? AND po.status = 'PENDING'
      `)
      .get(sellerId) as { cnt: number };

    const pendingSignaturesRow = this.db
      .prepare(`
        SELECT COUNT(*) AS cnt
        FROM documents
        WHERE seller_id = ? AND status = 'PENDING_SIGNATURE'
      `)
      .get(sellerId) as { cnt: number };

    const unreadNotifRow = this.db
      .prepare('SELECT COUNT(*) AS cnt FROM notifications WHERE user_id = ? AND is_read = 0')
      .get(userId) as { cnt: number };

    const openTicketsRow = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM support_tickets WHERE user_id = ? AND status IN ('OPEN', 'IN_PROGRESS', 'WAITING_SELLER')")
      .get(userId) as { cnt: number };

    const recentOrders = this.db
      .prepare(`
        SELECT public_id AS publicId, order_number AS orderNumber, order_type AS orderType,
               fulfillment_mode AS fulfillmentMode, status,
               total_declared_devices AS totalDeclaredDevices,
               expected_total_paise AS expectedTotalPaise,
               final_approved_total_paise AS finalApprovedTotalPaise,
               submitted_at AS submittedAt, updated_at AS updatedAt
        FROM sell_orders
        WHERE seller_id = ? AND deleted_at IS NULL
        ORDER BY id DESC
        LIMIT 5
      `)
      .all(sellerId);

    return {
      seller: {
        ...seller,
        kycProgressStage: kycProgress.currentStage,
        kycStageLabel: kycProgress.stageLabel,
        kycActionInstructions: kycProgress.actionInstructions,
      },
      stats: {
        totalPhonesSubmitted: devicesRow.cnt,
        ordersInProgress: activeOrdersRow.cnt,
        completedPurchases: completedPurchasesRow.cnt,
        totalEarnedPaise: completedPurchasesRow.totalPaise,
        pendingPaymentsCount: pendingPayRow.cnt,
        pendingPaymentsTotalPaise: pendingPayRow.totalPaise,
        pendingOffersCount: pendingOffersRow.cnt,
        pendingSignaturesCount: pendingSignaturesRow.cnt,
        unreadNotificationsCount: unreadNotifRow.cnt,
        openSupportTicketsCount: openTicketsRow.cnt,
      },
      recentOrders,
    };
  }

  getSellerKycDetails(sellerId: number) {
    const profile = this.db
      .prepare(`
        SELECT kyc_status AS kycStatus, onboarding_status AS onboardingStatus,
               seller_category AS sellerCategory, pan_masked AS panMasked,
               date_of_birth AS dateOfBirth, declarations_accepted_at AS declarationsAcceptedAt
        FROM seller_profiles WHERE id = ?
      `)
      .get(sellerId) as
      | {
          kycStatus: string;
          onboardingStatus: string;
          sellerCategory: string;
          panMasked: string | null;
          dateOfBirth: string | null;
          declarationsAcceptedAt: string | null;
        }
      | undefined;

    if (!profile) {
      throw new ApiError(404, 'SELLER_NOT_FOUND', 'Seller profile not found');
    }

    const biz = this.db
      .prepare(`
        SELECT business_name AS businessName, gst_applicable AS gstApplicable, gstin
        FROM seller_businesses WHERE seller_id = ? AND deleted_at IS NULL
      `)
      .get(sellerId) as { businessName: string; gstApplicable: number; gstin: string | null } | undefined;

    const latestKyc = this.db
      .prepare(`
        SELECT id, public_id AS publicId, kyc_method AS kycMethod,
               verification_reference AS verificationReference,
               aadhaar_last4_masked AS aadhaarLast4Masked,
               pan_number_masked AS panNumberMasked,
               gstin_verified AS gstinVerified,
               status, provider_name AS providerName,
               provider_status AS providerStatus,
               provider_failure_reason AS providerFailureReason,
               manual_fallback_used AS manualFallbackUsed,
               provider_response_summary_json AS providerResponseSummaryJson,
               rejection_reason AS rejectionReason,
               additional_info_message AS additionalInfoMessage,
               verified_at AS verifiedAt, created_at AS createdAt, updated_at AS updatedAt
        FROM seller_kyc
        WHERE seller_id = ? AND deleted_at IS NULL
        ORDER BY id DESC
        LIMIT 1
      `)
      .get(sellerId) as Record<string, unknown> | undefined;

    const documents = this.db
      .prepare(`
        SELECT sd.public_id AS publicId, sd.document_type AS documentType,
               sd.verification_status AS verificationStatus, sd.remarks,
               sd.verified_at AS verifiedAt, sd.created_at AS createdAt,
               sf.public_id AS filePublicId, sf.original_filename AS originalFilename,
               sf.detected_mime_type AS mimeType, sf.file_size_bytes AS fileSizeBytes
        FROM seller_documents sd
        JOIN stored_files sf ON sf.id = sd.storage_file_id
        WHERE sd.seller_id = ? AND sd.deleted_at IS NULL
        ORDER BY sd.id DESC
      `)
      .all(sellerId);

    let history: unknown[] = [];
    if (latestKyc) {
      history = this.db
        .prepare(`
          SELECT public_id AS publicId, action, previous_status AS previousStatus,
                 new_status AS newStatus, remarks, created_at AS createdAt
          FROM kyc_review_history
          WHERE seller_kyc_id = ?
          ORDER BY id DESC
        `)
        .all(latestKyc.id);
    }

    let cleanedKyc: Record<string, unknown> | null = null;
    if (latestKyc) {
      const { id: _id, manualFallbackUsed, ...rest } = latestKyc;
      cleanedKyc = {
        ...rest,
        manualFallbackUsed: Number(manualFallbackUsed) === 1,
      };
    }

    const progressTracker = computeKycProgressTracker(this.db, sellerId);

    return {
      kycStatus: profile.kycStatus,
      onboardingStatus: profile.onboardingStatus,
      sellerCategory: profile.sellerCategory,
      panMasked: profile.panMasked,
      dateOfBirth: profile.dateOfBirth,
      declarationsAccepted: Boolean(profile.declarationsAcceptedAt),
      gstApplicable: biz ? biz.gstApplicable === 1 : false,
      gstinOnProfile: biz?.gstin ?? null,
      kycProgressStage: progressTracker.currentStage,
      progressTracker,
      latestSubmission: cleanedKyc,
      documents,
      history,
    };
  }

  attachSellerDocument(
    userId: number,
    sellerId: number,
    input: {
      documentType: 'PAN_CARD' | 'GST_CERTIFICATE' | 'SHOP_LICENSE' | 'CANCELLED_CHEQUE' | 'ADDRESS_PROOF' | 'AUTHORIZED_KYC_EXTRACT';
      filePublicId: string;
    }
  ) {
    const file = this.db
      .prepare('SELECT id, owner_user_id, original_filename FROM stored_files WHERE public_id = ? AND deleted_at IS NULL')
      .get(input.filePublicId) as { id: number; owner_user_id: number; original_filename: string } | undefined;

    if (!file || file.owner_user_id !== userId) {
      throw new ApiError(404, 'FILE_NOT_FOUND', 'Uploaded file not found for this seller');
    }

    const docPublicId = generatePublicId('sdoc');
    this.db
      .prepare(`
        INSERT INTO seller_documents (
          public_id, seller_id, document_type, storage_file_id, verification_status, created_by, updated_by
        ) VALUES (?, ?, ?, ?, 'PENDING', ?, ?)
      `)
      .run(docPublicId, sellerId, input.documentType, file.id, userId, userId);

    this.audit.record({
      actorUserId: userId,
      actorType: 'SELLER',
      action: 'SELLER_DOCUMENT_ATTACHED',
      entityType: 'seller_documents',
      entityId: docPublicId,
      after: { documentType: input.documentType, filePublicId: input.filePublicId },
    });

    return {
      publicId: docPublicId,
      documentType: input.documentType,
      filePublicId: input.filePublicId,
      originalFilename: file.original_filename,
      verificationStatus: 'PENDING',
    };
  }

  getNotificationPreferences(userId: number) {
    const row = this.db
      .prepare(`
        SELECT sms_enabled AS smsEnabled, email_enabled AS emailEnabled,
               push_enabled AS pushEnabled, whatsapp_enabled AS whatsappEnabled,
               updated_at AS updatedAt
        FROM notification_preferences
        WHERE user_id = ?
      `)
      .get(userId) as
      | { smsEnabled: number; emailEnabled: number; pushEnabled: number; whatsappEnabled: number; updatedAt: string }
      | undefined;

    if (!row) {
      return { smsEnabled: true, emailEnabled: true, pushEnabled: true, whatsappEnabled: false };
    }
    return {
      smsEnabled: row.smsEnabled === 1,
      emailEnabled: row.emailEnabled === 1,
      pushEnabled: row.pushEnabled === 1,
      whatsappEnabled: row.whatsappEnabled === 1,
      updatedAt: row.updatedAt,
    };
  }

  updateNotificationPreferences(
    userId: number,
    input: { smsEnabled: boolean; emailEnabled: boolean; pushEnabled: boolean; whatsappEnabled: boolean }
  ) {
    this.db
      .prepare(`
        INSERT INTO notification_preferences (user_id, sms_enabled, email_enabled, push_enabled, whatsapp_enabled, updated_at)
        VALUES (?, ?, ?, ?, ?, datetime('now'))
        ON CONFLICT(user_id) DO UPDATE SET
          sms_enabled = excluded.sms_enabled,
          email_enabled = excluded.email_enabled,
          push_enabled = excluded.push_enabled,
          whatsapp_enabled = excluded.whatsapp_enabled,
          updated_at = datetime('now')
      `)
      .run(
        userId,
        input.smsEnabled ? 1 : 0,
        input.emailEnabled ? 1 : 0,
        input.pushEnabled ? 1 : 0,
        input.whatsappEnabled ? 1 : 0
      );

    return this.getNotificationPreferences(userId);
  }

  estimateQuote(input: {
    variantPublicId: string;
    declaredConditionGrade: 'A_MINT' | 'B_GOOD' | 'C_FAIR' | 'D_DAMAGED';
    screenCondition?: 'FLAWLESS' | 'MINOR_SCRATCHES' | 'CRACKED' | 'DEAD_DISPLAY';
    bodyCondition?: 'FLAWLESS' | 'MINOR_DENTS' | 'HEAVY_WEAR' | 'BENT_BROKEN';
    batteryHealthPct?: number;
    powerOn?: boolean;
    icloudFrpClear?: boolean;
    functionalIssues?: string[];
  }) {
    const variant = this.db
      .prepare(`
        SELECT dv.public_id AS variantPublicId, dv.ram_gb AS ramGb, dv.storage_gb AS storageGb,
               dv.color, dv.base_procurement_price_paise AS basePricePaise,
               dm.model_name AS modelName, b.name AS brandName
        FROM device_variants dv
        JOIN device_models dm ON dm.id = dv.model_id
        JOIN brands b ON b.id = dm.brand_id
        WHERE dv.public_id = ? AND dv.is_active = 1
      `)
      .get(input.variantPublicId) as
      | {
          variantPublicId: string;
          ramGb: number;
          storageGb: number;
          color: string | null;
          basePricePaise: number;
          modelName: string;
          brandName: string;
        }
      | undefined;

    if (!variant) {
      throw new ApiError(404, 'VARIANT_NOT_FOUND', 'Device variant not found');
    }

    const rules = this.db
      .prepare('SELECT rule_key AS ruleKey, label, deduction_type AS deductionType, deduction_value AS deductionValue FROM pricing_rules WHERE is_active = 1')
      .all() as Array<{ ruleKey: string; label: string; deductionType: 'PERCENT' | 'FLAT_PAISE'; deductionValue: number }>;

    const ruleMap = new Map(rules.map((r) => [r.ruleKey, r]));
    const appliedRules: Array<{ ruleKey: string; label: string; deductionPaise: number }> = [];

    const gradeRuleKey = `GRADE_${input.declaredConditionGrade}`;
    const gradeRule = ruleMap.get(gradeRuleKey);
    const defaultGradePercent: Record<string, number> = { A_MINT: 8, B_GOOD: 22, C_FAIR: 40, D_DAMAGED: 65 };
    const gradePct = gradeRule && gradeRule.deductionType === 'PERCENT' ? gradeRule.deductionValue : (defaultGradePercent[input.declaredConditionGrade] ?? 30);
    const gradeDeductionPaise = Math.round((variant.basePricePaise * gradePct) / 100);
    appliedRules.push({
      ruleKey: gradeRuleKey,
      label: gradeRule?.label || `Condition Grade (${input.declaredConditionGrade})`,
      deductionPaise: gradeDeductionPaise,
    });

    let repairDeductionPaise = 0;
    if (input.screenCondition === 'CRACKED' || input.screenCondition === 'DEAD_DISPLAY') {
      const r = ruleMap.get('CRACKED_DISPLAY');
      const val = r?.deductionValue ?? 450000;
      repairDeductionPaise += val;
      appliedRules.push({ ruleKey: 'CRACKED_DISPLAY', label: r?.label || 'Display Damage', deductionPaise: val });
    }

    const issues = input.functionalIssues || [];
    if (issues.includes('CAMERA')) {
      const r = ruleMap.get('CAMERA_MODULE_FAULT');
      const val = r?.deductionValue ?? 280000;
      repairDeductionPaise += val;
      appliedRules.push({ ruleKey: 'CAMERA_MODULE_FAULT', label: r?.label || 'Camera Fault', deductionPaise: val });
    }
    if (issues.includes('NETWORK') || issues.includes('SIM')) {
      const r = ruleMap.get('NETWORK_BASEBAND_FAULT');
      const val = r?.deductionValue ?? 320000;
      repairDeductionPaise += val;
      appliedRules.push({ ruleKey: 'NETWORK_BASEBAND_FAULT', label: r?.label || 'Network / SIM Fault', deductionPaise: val });
    }

    let batteryDeductionPaise = 0;
    if (typeof input.batteryHealthPct === 'number') {
      if (input.batteryHealthPct < 80) {
        const r = ruleMap.get('BATTERY_BELOW_80');
        const val = r?.deductionValue ?? 180000;
        batteryDeductionPaise += val;
        appliedRules.push({ ruleKey: 'BATTERY_BELOW_80', label: r?.label || 'Battery Below 80%', deductionPaise: val });
      } else if (input.batteryHealthPct <= 85) {
        const r = ruleMap.get('BATTERY_80_TO_85');
        const val = r?.deductionValue ?? 90000;
        batteryDeductionPaise += val;
        appliedRules.push({ ruleKey: 'BATTERY_80_TO_85', label: r?.label || 'Battery 80-85%', deductionPaise: val });
      }
    }

    const totalDeductions = gradeDeductionPaise + repairDeductionPaise + batteryDeductionPaise;
    const minFloor = Math.round(variant.basePricePaise * 0.15);
    const estimatedPricePaise = Math.max(minFloor, variant.basePricePaise - totalDeductions);

    return {
      variantPublicId: variant.variantPublicId,
      deviceLabel: `${variant.brandName} ${variant.modelName} (${variant.ramGb}GB/${variant.storageGb}GB)`,
      basePricePaise: variant.basePricePaise,
      gradeDeductionPaise,
      repairDeductionPaise,
      batteryDeductionPaise,
      estimatedPricePaise,
      appliedRules,
    };
  }

  listSellerPayments(sellerId: number, pagination: { limit: number; offset: number }, statusFilter?: string) {
    const conditions = ['pr.seller_id = ?'];
    const params: unknown[] = [sellerId];
    if (statusFilter && statusFilter !== 'ALL') {
      conditions.push('pay.status = ?');
      params.push(statusFilter);
    }

    const where = conditions.join(' AND ');
    const countRow = this.db
      .prepare(`
        SELECT COUNT(*) AS cnt
        FROM payment_records pay
        JOIN purchase_records pr ON pr.id = pay.purchase_record_id
        WHERE ${where}
      `)
      .get(...params) as { cnt: number };

    const items = this.db
      .prepare(`
        SELECT pay.public_id AS publicId, pay.payment_reference AS paymentReference,
               pay.payment_mode AS paymentMode, pay.amount_paise AS amountPaise,
               pay.status, pay.failure_reason AS failureReason,
               pay.paid_at AS paidAt, pay.created_at AS createdAt,
               pr.public_id AS purchasePublicId, pr.purchase_number AS purchaseNumber,
               so.public_id AS orderPublicId, so.order_number AS orderNumber,
               sba.bank_name AS bankName, sba.account_number_masked AS bankAccountMasked,
               sba.ifsc_code AS ifscCode,
               pref.utr_number AS utrNumber, pref.provider_name AS providerName
        FROM payment_records pay
        JOIN purchase_records pr ON pr.id = pay.purchase_record_id
        JOIN sell_orders so ON so.id = pr.sell_order_id
        LEFT JOIN seller_bank_accounts sba ON sba.id = pay.bank_account_id
        LEFT JOIN payment_references pref ON pref.payment_record_id = pay.id
        WHERE ${where}
        ORDER BY pay.id DESC
        LIMIT ? OFFSET ?
      `)
      .all(...params, pagination.limit, pagination.offset);

    const summary = this.db
      .prepare(`
        SELECT
          COALESCE(SUM(CASE WHEN pay.status = 'COMPLETED' THEN pay.amount_paise ELSE 0 END), 0) AS completedTotalPaise,
          COALESCE(SUM(CASE WHEN pay.status IN ('PENDING', 'INITIATED', 'PROCESSING') THEN pay.amount_paise ELSE 0 END), 0) AS pendingTotalPaise,
          SUM(CASE WHEN pay.status = 'FAILED' THEN 1 ELSE 0 END) AS failedCount,
          COUNT(*) AS totalCount
        FROM payment_records pay
        WHERE pay.seller_id = ?
      `)
      .get(sellerId) as {
      completedTotalPaise: number;
      pendingTotalPaise: number;
      failedCount: number;
      totalCount: number;
    };

    return { items, total: countRow.cnt, summary };
  }

  listSellerDocuments(sellerId: number, filters?: { orderPublicId?: string; documentType?: string }) {
    const conditions = ['d.seller_id = ?'];
    const params: unknown[] = [sellerId];

    if (filters?.orderPublicId) {
      conditions.push('so.public_id = ?');
      params.push(filters.orderPublicId);
    }
    if (filters?.documentType && filters.documentType !== 'ALL') {
      conditions.push('d.document_type = ?');
      params.push(filters.documentType);
    }

    const rows = this.db
      .prepare(`
        SELECT d.id, d.public_id AS publicId, d.document_number AS documentNumber,
               d.document_type AS documentType, d.status, d.content_hash AS contentHash,
               d.generated_at AS generatedAt, d.created_at AS createdAt,
               dt.title AS templateTitle, dt.template_code AS templateCode,
               so.public_id AS orderPublicId, so.order_number AS orderNumber,
               pr.public_id AS purchasePublicId, pr.purchase_number AS purchaseNumber
        FROM documents d
        JOIN document_templates dt ON dt.id = d.template_id
        LEFT JOIN sell_orders so ON so.id = d.sell_order_id
        LEFT JOIN purchase_records pr ON pr.id = d.purchase_record_id
        WHERE ${conditions.join(' AND ')}
        ORDER BY d.id DESC
      `)
      .all(...params) as Array<Record<string, unknown>>;

    const getSigs = this.db.prepare(`
      SELECT public_id AS publicId, signer_role AS signerRole,
             signature_method AS signatureMethod, signature_reference AS signatureReference,
             signed_at AS signedAt
      FROM document_signatures
      WHERE document_id = ?
      ORDER BY id ASC
    `);

    return rows.map((row) => {
      const signatures = getSigs.all(row.id);
      const { id: _internalId, ...rest } = row;
      return { ...rest, signatures };
    });
  }

  getDocumentRenderData(
    documentPublicId: string,
    actor: { userId: number; userType: 'SELLER' | 'ADMIN'; sellerId?: number; permissions: string[]; isSuperAdmin?: boolean }
  ) {
    const doc = this.db
      .prepare(`
        SELECT d.id, d.public_id AS publicId, d.document_number AS documentNumber,
               d.seller_id AS sellerId, d.document_type AS documentType,
               d.status, d.content_hash AS contentHash, d.generated_at AS generatedAt,
               dt.title AS templateTitle, dt.body_template AS bodyTemplate,
               so.public_id AS orderPublicId, so.order_number AS orderNumber,
               sp.full_name AS sellerName, sp.seller_category AS sellerCategory
        FROM documents d
        JOIN document_templates dt ON dt.id = d.template_id
        JOIN seller_profiles sp ON sp.id = d.seller_id
        LEFT JOIN sell_orders so ON so.id = d.sell_order_id
        WHERE d.public_id = ?
      `)
      .get(documentPublicId) as
      | {
          id: number;
          publicId: string;
          documentNumber: string;
          sellerId: number;
          documentType: string;
          status: string;
          contentHash: string;
          generatedAt: string;
          templateTitle: string;
          bodyTemplate: string;
          orderPublicId: string | null;
          orderNumber: string | null;
          sellerName: string;
          sellerCategory: string;
        }
      | undefined;

    if (!doc) {
      throw new ApiError(404, 'DOCUMENT_NOT_FOUND', 'Document not found');
    }

    if (actor.userType === 'SELLER') {
      if (doc.sellerId !== actor.sellerId) {
        throw new ApiError(403, 'FORBIDDEN', 'You do not have access to this document');
      }
    } else if (!actor.isSuperAdmin && !actor.permissions.includes('documents:read')) {
      throw new ApiError(403, 'PERMISSION_DENIED', 'Missing documents:read permission');
    }

    const fields = this.db
      .prepare('SELECT field_key AS fieldKey, field_value AS fieldValue FROM document_fields WHERE document_id = ?')
      .all(doc.id) as Array<{ fieldKey: string; fieldValue: string }>;

    let rendered = doc.bodyTemplate;
    for (const f of fields) {
      rendered = rendered.replaceAll(`{{${f.fieldKey}}}`, f.fieldValue);
    }

    const signatures = this.db
      .prepare(`
        SELECT public_id AS publicId, signer_role AS signerRole,
               signature_method AS signatureMethod, signature_reference AS signatureReference,
               signed_at AS signedAt
        FROM document_signatures
        WHERE document_id = ?
        ORDER BY id ASC
      `)
      .all(doc.id) as Array<{
      publicId: string;
      signerRole: string;
      signatureMethod: string;
      signatureReference: string;
      signedAt: string;
    }>;

    return {
      publicId: doc.publicId,
      documentNumber: doc.documentNumber,
      templateTitle: doc.templateTitle,
      documentType: doc.documentType,
      status: doc.status,
      contentHash: doc.contentHash,
      generatedAt: doc.generatedAt,
      orderPublicId: doc.orderPublicId,
      orderNumber: doc.orderNumber,
      sellerName: doc.sellerName,
      renderedBody: rendered,
      signatures,
    };
  }

  buildDocumentPdfBuffer(
    documentPublicId: string,
    actor: { userId: number; userType: 'SELLER' | 'ADMIN'; sellerId?: number; permissions: string[]; isSuperAdmin?: boolean }
  ) {
    const data = this.getDocumentRenderData(documentPublicId, actor);
    const bodyLines = [
      `Document Type: ${data.documentType}`,
      `Status: ${data.status}`,
      `Order Reference: ${data.orderNumber || 'N/A'}`,
      `Seller: ${data.sellerName}`,
      `Generated At: ${data.generatedAt}`,
      '------------------------------------------------------------------------',
      ...data.renderedBody.split('\n'),
      '',
      '------------------------------------------------------------------------',
      'DIGITAL SIGNATURES & VERIFICATION:',
    ];

    if (data.signatures.length === 0) {
      bodyLines.push('  No signatures recorded yet.');
    } else {
      for (const sig of data.signatures) {
        bodyLines.push(`  [${sig.signerRole}] Method: ${sig.signatureMethod} | Ref: ${sig.signatureReference} | Signed: ${sig.signedAt}`);
      }
    }
    bodyLines.push(`Integrity SHA-256: ${data.contentHash}`);

    const buffer = buildLegalDocumentPdf({
      title: data.templateTitle,
      documentNumber: data.documentNumber,
      subtitle: data.orderNumber ? `Order ${data.orderNumber}` : data.documentType,
      bodyLines,
      footerNote: `SHA-256: ${data.contentHash.slice(0, 16)}...`,
    });

    return {
      filename: `${data.documentNumber}.pdf`,
      buffer,
    };
  }

  listSellerShipments(sellerId: number, pagination: { limit: number; offset: number }) {
    const countRow = this.db
      .prepare('SELECT COUNT(*) AS cnt FROM shipments WHERE seller_id = ?')
      .get(sellerId) as { cnt: number };

    const items = this.db
      .prepare(`
        SELECT s.id, s.public_id AS publicId, s.shipment_number AS shipmentNumber,
               s.shipment_mode AS shipmentMode, s.awb_number AS awbNumber,
               s.tracking_url AS trackingUrl, s.status,
               s.dispatched_at AS dispatchedAt, s.delivered_at AS deliveredAt,
               s.created_at AS createdAt,
               so.public_id AS orderPublicId, so.order_number AS orderNumber,
               cp.public_id AS checkpointPublicId, cp.name AS checkpointName,
               cp.address_line1 AS checkpointAddress, cp.city AS checkpointCity,
               cp.state AS checkpointState, cp.pincode AS checkpointPincode,
               cp.phone AS checkpointPhone,
               cur.name AS courierName, cur.code AS courierCode,
               (SELECT COUNT(*) FROM shipment_items si WHERE si.shipment_id = s.id) AS itemCount
        FROM shipments s
        JOIN sell_orders so ON so.id = s.sell_order_id
        LEFT JOIN checkpoints cp ON cp.id = s.checkpoint_id
        LEFT JOIN courier_partners cur ON cur.id = s.courier_partner_id
        WHERE s.seller_id = ?
        ORDER BY s.id DESC
        LIMIT ? OFFSET ?
      `)
      .all(sellerId, pagination.limit, pagination.offset) as Array<Record<string, unknown>>;

    const getEvents = this.db.prepare(`
      SELECT event_code AS eventCode, event_description AS eventDescription,
             location, occurred_at AS occurredAt
      FROM shipment_tracking_events
      WHERE shipment_id = ?
      ORDER BY id DESC
    `);

    const formatted = items.map((row) => {
      const trackingEvents = getEvents.all(row.id);
      const { id: _id, ...rest } = row;
      return { ...rest, trackingEvents };
    });

    return { items: formatted, total: countRow.cnt };
  }

  getSellerSupportTicket(userId: number, ticketPublicId: string) {
    const ticket = this.db
      .prepare(`
        SELECT st.id, st.public_id AS publicId, st.ticket_number AS ticketNumber,
               st.user_id AS userId, st.subject, st.category, st.priority,
               st.status, st.created_at AS createdAt, st.updated_at AS updatedAt,
               so.public_id AS orderPublicId, so.order_number AS orderNumber
        FROM support_tickets st
        LEFT JOIN sell_orders so ON so.id = st.sell_order_id
        WHERE st.public_id = ?
      `)
      .get(ticketPublicId) as Record<string, unknown> | undefined;

    if (!ticket) {
      throw new ApiError(404, 'TICKET_NOT_FOUND', 'Support ticket not found');
    }
    if (ticket.userId !== userId) {
      throw new ApiError(403, 'FORBIDDEN', 'You do not have access to this support ticket');
    }

    const messages = this.db
      .prepare(`
        SELECT sm.message_body AS messageBody, sm.created_at AS createdAt,
               u.user_type AS senderType,
               CASE WHEN u.user_type = 'ADMIN' THEN COALESCE(au.designation, 'Support Team') ELSE 'You' END AS senderLabel
        FROM support_messages sm
        JOIN users u ON u.id = sm.sender_user_id
        LEFT JOIN admin_users au ON au.user_id = u.id
        WHERE sm.ticket_id = ? AND sm.is_internal_note = 0
        ORDER BY sm.id ASC
      `)
      .all(ticket.id);

    const { id: _id, userId: _uid, ...rest } = ticket;
    return { ...rest, messages };
  }

  replySellerSupportTicket(userId: number, ticketPublicId: string, messageBody: string) {
    const ticket = this.db
      .prepare('SELECT id, user_id AS userId, status FROM support_tickets WHERE public_id = ?')
      .get(ticketPublicId) as { id: number; userId: number; status: string } | undefined;

    if (!ticket) {
      throw new ApiError(404, 'TICKET_NOT_FOUND', 'Support ticket not found');
    }
    if (ticket.userId !== userId) {
      throw new ApiError(403, 'FORBIDDEN', 'You do not have access to this support ticket');
    }
    if (ticket.status === 'CLOSED') {
      throw new ApiError(400, 'TICKET_CLOSED', 'Cannot reply to a closed support ticket');
    }

    this.db.transaction(() => {
      this.db
        .prepare('INSERT INTO support_messages (ticket_id, sender_user_id, message_body, is_internal_note) VALUES (?, ?, ?, 0)')
        .run(ticket.id, userId, messageBody);

      const nextStatus = ticket.status === 'WAITING_SELLER' || ticket.status === 'RESOLVED' ? 'OPEN' : ticket.status;
      this.db
        .prepare("UPDATE support_tickets SET status = ?, updated_at = datetime('now') WHERE id = ?")
        .run(nextStatus, ticket.id);
    })();

    return this.getSellerSupportTicket(userId, ticketPublicId);
  }
}
