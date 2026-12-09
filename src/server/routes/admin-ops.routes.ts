import { Router } from 'express';
import { z } from 'zod';
import type { AdminOpsService } from '../services/admin-ops.service.ts';
import type { createAuthMiddleware } from '../middleware/auth.ts';
import { asyncHandler, parsePagination, sendCreated, sendOk, sendPaginated, validateBody } from '../utils/http.ts';

const sellerAdminUpdateSchema = z.object({
  fullName: z.string().min(2).max(120).optional(),
  displayName: z.string().min(2).max(120).optional(),
  alternatePhone: z.string().max(20).optional(),
  onboardingStatus: z.enum(['INCOMPLETE', 'PENDING_REVIEW', 'APPROVED', 'REJECTED', 'SUSPENDED']).optional(),
  accountStatus: z.enum(['ACTIVE', 'SUSPENDED', 'DEACTIVATED']).optional(),
  internalRemarks: z.string().max(1000).optional(),
});

const noteSchema = z.object({
  noteBody: z.string().min(2).max(2000),
  isPinned: z.boolean().optional(),
});

const kycReviewExtendedSchema = z.object({
  decision: z.enum(['VERIFIED', 'REJECTED', 'ADDITIONAL_INFO_REQUESTED']),
  reason: z.string().max(1000).optional(),
});

const kycDocumentReviewSchema = z.object({
  decision: z.enum(['VERIFIED', 'REJECTED']),
  remarks: z.string().max(500).optional(),
});

const orderAssignSchema = z.object({
  priority: z.enum(['LOW', 'NORMAL', 'HIGH', 'URGENT']).optional(),
  assignedStaffPublicId: z.string().nullable().optional(),
  assignmentRole: z
    .enum(['PRIMARY_HANDLER', 'VERIFICATION_STAFF', 'PURCHASE_EXECUTIVE', 'INSPECTION_STAFF', 'ACCOUNTS_STAFF'])
    .optional(),
  reason: z.string().max(500).optional(),
  expectedVersion: z.number().int().positive().optional(),
});

const orderTransitionSchema = z.object({
  toStatus: z.string().min(2).max(60),
  reason: z.string().min(3).max(500),
  expectedVersion: z.number().int().positive().optional(),
});

const authorizeDispatchSchema = z.object({
  checkpointPublicId: z.string().min(5).optional(),
  itemPublicIds: z.array(z.string().min(5)).optional(),
  notes: z.string().max(500).optional(),
  expectedVersion: z.number().int().positive().optional(),
});

const investigateItemSchema = z.object({
  reason: z.string().min(4).max(1000),
  expectedVersion: z.number().int().positive().optional(),
});

const resolveInvestigationSchema = z.object({
  outcome: z.enum(['APPROVE_FOR_PURCHASE_READY', 'REJECT']),
  notes: z.string().min(4).max(1000),
  returnRequired: z.boolean().optional(),
  evidenceFileIds: z.array(z.string()).optional(),
  expectedVersion: z.number().int().positive().optional(),
});

const rejectItemSchema = z.object({
  reason: z.string().min(4).max(1000),
  inspectionPublicId: z.string().min(5).optional(),
  evidenceFileIds: z.array(z.string()).optional(),
  returnRequired: z.boolean().default(true),
  returnCourierName: z.string().max(120).optional(),
  returnAwbNumber: z.string().max(120).optional(),
  returnTrackingUrl: z.string().max(500).optional(),
  expectedVersion: z.number().int().positive().optional(),
});

const returnTrackingSchema = z.object({
  returnStatus: z.enum(['NO_RETURN_REQUIRED', 'PENDING_RETURN', 'RETURN_DISPATCHED', 'RETURN_DELIVERED']),
  returnCourierName: z.string().max(120).optional(),
  returnAwbNumber: z.string().max(120).optional(),
  returnTrackingUrl: z.string().max(500).optional(),
  closureStatus: z.enum(['OPEN', 'CLOSED', 'DISPUTED']).optional(),
});

const resolveDisputeSchema = z.object({
  status: z.enum(['UNDER_REVIEW', 'RESOLVED', 'DISMISSED']),
  resolutionNotes: z.string().min(4).max(2000),
});

const orderBulkSchema = z.object({
  orderPublicIds: z.array(z.string().min(5)).min(1),
  action: z.enum(['SET_PRIORITY', 'ASSIGN_STAFF', 'CANCEL']),
  priority: z.enum(['LOW', 'NORMAL', 'HIGH', 'URGENT']).optional(),
  assignedStaffPublicId: z.string().optional(),
  reason: z.string().max(500).optional(),
});

const brandSchema = z.object({
  name: z.string().min(1).max(80),
  slug: z.string().min(1).max(80),
  sortOrder: z.number().int().optional(),
});

const modelSchema = z.object({
  brandPublicId: z.string().min(5),
  modelName: z.string().min(1).max(120),
  modelCode: z.string().max(60).optional(),
  releaseYear: z.number().int().min(2010).max(2035).optional(),
  is5g: z.boolean().optional(),
});

const variantSchema = z.object({
  modelPublicId: z.string().min(5),
  ramGb: z.number().int().min(1).max(64),
  storageGb: z.number().int().min(8).max(4096),
  color: z.string().min(1).max(60),
  baseProcurementPricePaise: z.number().int().min(0),
});

const brandUpdateSchema = z.object({
  name: z.string().min(1).max(80).optional(),
  slug: z.string().min(1).max(80).optional(),
  sortOrder: z.number().int().optional(),
  isActive: z.boolean().optional(),
  reason: z.string().max(500).optional(),
});

const modelUpdateSchema = z.object({
  modelName: z.string().min(1).max(120).optional(),
  modelCode: z.string().max(60).nullable().optional(),
  releaseYear: z.number().int().min(2010).max(2035).nullable().optional(),
  is5g: z.boolean().optional(),
  isActive: z.boolean().optional(),
  reason: z.string().max(500).optional(),
});

const variantUpdateSchema = z.object({
  ramGb: z.number().int().min(1).max(64).optional(),
  storageGb: z.number().int().min(8).max(4096).optional(),
  color: z.string().min(1).max(60).optional(),
  baseProcurementPricePaise: z.number().int().min(0).optional(),
  isActive: z.boolean().optional(),
  reason: z.string().max(500).optional(),
});

const deviceReviewSchema = z.object({
  action: z.enum(['APPROVE_INITIAL', 'FLAG_SUSPICIOUS', 'REQUEST_ADDITIONAL_INFO', 'REJECT']),
  reason: z.string().max(1000).optional(),
  remarks: z.string().max(1000).optional(),
});

const manualImeiCheckSchema = z.object({
  imeiSlot: z.union([z.literal(1), z.literal(2)]).optional(),
  checkType: z.enum(['ADMIN_VISUAL_MATCH', 'DUPLICATE_CHECK', 'BLACKLIST', 'STOLEN', 'CARRIER_LOCK', 'WARRANTY']),
  resultStatus: z.enum(['MATCHED', 'MISMATCHED', 'CLEAN', 'FLAGGED', 'UNAVAILABLE', 'CONFIRMED']),
  notes: z.string().max(1000).optional(),
});

const duplicateAlertResolveSchema = z.object({
  status: z.enum(['REVIEWED', 'DISMISSED']),
  notes: z.string().max(1000).optional(),
});

const extendedInspectionSchema = z.object({
  itemPublicId: z.string().min(5),
  checkpointPublicId: z.string().min(5).optional(),
  inspectionStage: z.enum(['INITIAL', 'CHECKPOINT_PHYSICAL', 'FINAL_QC']),
  physicalGrade: z.enum(['A_MINT', 'B_GOOD', 'C_FAIR', 'D_DAMAGED', 'FAILED']),
  displayStatus: z.string().min(1).max(80),
  cameraStatus: z.string().min(1).max(80),
  networkStatus: z.string().min(1).max(80),
  batteryHealthPct: z.number().int().min(0).max(100),
  repairHistoryNotes: z.string().max(1000).optional(),
  verifiedImei1: z.string().max(20).optional(),
  verifiedImei2: z.string().max(20).optional(),
  componentResults: z.record(z.string(), z.string()).optional(),
  isSuspicious: z.boolean().default(false),
  suspiciousReason: z.string().max(500).optional(),
  recommendedDeductionPaise: z.number().int().min(0).default(0),
  recommendedPricePaise: z.number().int().min(0),
  imeiMatched: z.boolean(),
  lockCheckPassed: z.boolean(),
  status: z.enum(['PASSED', 'FAILED', 'REVISED_OFFER_NEEDED']),
  notes: z.string().max(1000).optional(),
  inspectionPhotoFileIds: z.array(z.string()).optional(),
  expectedVersion: z.number().int().positive().optional(),
});

const priceUpdateSchema = z.object({
  newPricePaise: z.number().int().min(0),
  reason: z.string().min(4).max(500),
});

const ruleUpdateSchema = z.object({
  deductionValue: z.number().int().min(0),
  isActive: z.boolean(),
  reason: z.string().min(4).max(500),
});

const checkpointSchema = z.object({
  code: z.string().min(3).max(30),
  name: z.string().min(3).max(120),
  addressLine1: z.string().min(4).max(200),
  city: z.string().min(2).max(80),
  state: z.string().min(2).max(80),
  pincode: z.string().regex(/^\d{6}$/),
  phone: z.string().min(8).max(20),
  capacityPerDay: z.number().int().min(1).max(5000).optional(),
});

const serviceabilitySchema = z.object({
  pincode: z.string().regex(/^\d{6}$/),
  city: z.string().min(2).max(80),
  state: z.string().min(2).max(80),
  pickupSupported: z.boolean(),
  dropSupported: z.boolean(),
  slaDays: z.number().int().min(1).max(15),
});

const paymentStatusSchema = z.object({
  status: z.enum(['COMPLETED', 'FAILED']),
  utrNumber: z.string().max(64).optional(),
  failureReason: z.string().max(500).optional(),
});

const bulkPaymentSchema = z.object({
  purchasePublicIds: z.array(z.string().min(5)).min(1),
  paymentMode: z.enum(['IMPS', 'NEFT', 'RTGS', 'UPI']),
  batchReferencePrefix: z.string().min(3).max(40),
});

const rolePermsSchema = z.object({
  permissionCodes: z.array(z.string().min(3)),
});

const supportReplySchema = z.object({
  messageBody: z.string().min(2).max(2000),
  isInternalNote: z.boolean().default(false),
  nextStatus: z.enum(['OPEN', 'IN_PROGRESS', 'WAITING_SELLER', 'RESOLVED', 'CLOSED']).optional(),
});

const savedFilterSchema = z.object({
  module: z.string().min(2).max(50),
  filterName: z.string().min(2).max(80),
  filterObj: z.record(z.string(), z.unknown()),
});

export function createAdminOpsRoutes(
  ops: AdminOpsService,
  authMw: ReturnType<typeof createAuthMiddleware>
): Router {
  const router = Router();

  // All routes require an authenticated ADMIN account
  router.use(authMw.authenticate, authMw.requireAdmin);

  // Dashboard & Global Search
  router.get(
    '/dashboard',
    asyncHandler((req, res) => {
      const data = ops.getDashboardAnalytics({
        dateFrom: typeof req.query.dateFrom === 'string' ? req.query.dateFrom : undefined,
        dateTo: typeof req.query.dateTo === 'string' ? req.query.dateTo : undefined,
        state: typeof req.query.state === 'string' ? req.query.state : undefined,
        city: typeof req.query.city === 'string' ? req.query.city : undefined,
        sellerCategory: typeof req.query.sellerCategory === 'string' ? req.query.sellerCategory : undefined,
        orderStatus: typeof req.query.orderStatus === 'string' ? req.query.orderStatus : undefined,
      });
      return sendOk(res, data);
    })
  );

  router.get(
    '/search',
    asyncHandler((req, res) => {
      const q = typeof req.query.q === 'string' ? req.query.q : '';
      return sendOk(res, ops.globalSearch(q));
    })
  );

  // Seller Directory & 360 Detail
  router.get(
    '/sellers',
    authMw.requirePermission('sellers:read'),
    asyncHandler((req, res) => {
      const pagination = parsePagination(req.query);
      const { items, total } = ops.listSellersDirectory(pagination, {
        search: typeof req.query.search === 'string' ? req.query.search : undefined,
        category: typeof req.query.category === 'string' ? req.query.category : undefined,
        kycStatus: typeof req.query.kycStatus === 'string' ? req.query.kycStatus : undefined,
        accountStatus: typeof req.query.accountStatus === 'string' ? req.query.accountStatus : undefined,
        city: typeof req.query.city === 'string' ? req.query.city : undefined,
        sortBy: typeof req.query.sortBy === 'string' ? req.query.sortBy : undefined,
        sortDir: typeof req.query.sortDir === 'string' ? req.query.sortDir : undefined,
      });
      return sendPaginated(res, items, total, pagination);
    })
  );

  router.get(
    '/sellers/:sellerPublicId',
    authMw.requirePermission('sellers:read'),
    asyncHandler((req, res) => {
      return sendOk(res, ops.getSellerDetail360(String(req.params.sellerPublicId)));
    })
  );

  router.patch(
    '/sellers/:sellerPublicId',
    authMw.requirePermission('sellers:manage'),
    validateBody(sellerAdminUpdateSchema),
    asyncHandler((req, res) => {
      return sendOk(res, ops.updateSellerByAdmin(req.auth!.userId, String(req.params.sellerPublicId), req.body));
    })
  );

  router.post(
    '/sellers/:sellerPublicId/notes',
    authMw.requirePermission('sellers:read'),
    validateBody(noteSchema),
    asyncHandler((req, res) => {
      return sendCreated(
        res,
        ops.addInternalNote(req.auth!.userId, 'SELLER', String(req.params.sellerPublicId), req.body.noteBody, req.body.isPinned)
      );
    })
  );

  router.get(
    '/sellers/:sellerPublicId/bank-accounts/:bankPublicId/reveal',
    authMw.requirePermission('payments:manage'),
    asyncHandler((req, res) => {
      return sendOk(
        res,
        ops.revealBankAccount(
          req.auth!.userId,
          String(req.params.sellerPublicId),
          String(req.params.bankPublicId)
        )
      );
    })
  );

  // KYC Verification Workspace
  router.get(
    '/kyc',
    authMw.requirePermission('kyc:read'),
    asyncHandler((req, res) => {
      const pagination = parsePagination(req.query);
      const { items, total, statusCounts } = ops.listKycQueue(pagination, {
        status: typeof req.query.status === 'string' ? req.query.status : undefined,
        sellerCategory: typeof req.query.sellerCategory === 'string' ? req.query.sellerCategory : undefined,
        search: typeof req.query.search === 'string' ? req.query.search : undefined,
      });
      return sendOk(res, items, {
        page: pagination.page,
        limit: pagination.limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / pagination.limit)),
        statusCounts,
      });
    })
  );

  router.get(
    '/kyc/:kycPublicId',
    authMw.requirePermission('kyc:read'),
    asyncHandler((req, res) => {
      return sendOk(res, ops.getKycDetail(String(req.params.kycPublicId)));
    })
  );

  router.post(
    '/kyc/:kycPublicId/review',
    authMw.requirePermission('kyc:review'),
    validateBody(kycReviewExtendedSchema),
    asyncHandler((req, res) => {
      return sendOk(res, ops.reviewKycExtended(req.auth!.userId, String(req.params.kycPublicId), req.body));
    })
  );

  router.post(
    '/kyc/:kycPublicId/documents/:docPublicId/review',
    authMw.requirePermission('kyc:review'),
    validateBody(kycDocumentReviewSchema),
    asyncHandler((req, res) => {
      return sendOk(
        res,
        ops.reviewKycDocument(
          req.auth!.userId,
          String(req.params.kycPublicId),
          String(req.params.docPublicId),
          req.body
        )
      );
    })
  );

  router.post(
    '/kyc/:kycPublicId/notes',
    authMw.requirePermission('kyc:read'),
    validateBody(noteSchema),
    asyncHandler((req, res) => {
      return sendCreated(
        res,
        ops.addInternalNote(req.auth!.userId, 'KYC', String(req.params.kycPublicId), req.body.noteBody, req.body.isPinned)
      );
    })
  );

  // Orders Management
  router.get(
    '/orders',
    authMw.requirePermission('orders:read'),
    asyncHandler((req, res) => {
      const pagination = parsePagination(req.query);
      const { items, total } = ops.listOrdersAdmin(pagination, {
        search: typeof req.query.search === 'string' ? req.query.search : undefined,
        status: typeof req.query.status === 'string' ? req.query.status : undefined,
        sellerCategory: typeof req.query.sellerCategory === 'string' ? req.query.sellerCategory : undefined,
        city: typeof req.query.city === 'string' ? req.query.city : undefined,
        state: typeof req.query.state === 'string' ? req.query.state : undefined,
        brandPublicId: typeof req.query.brandPublicId === 'string' ? req.query.brandPublicId : undefined,
        modelPublicId: typeof req.query.modelPublicId === 'string' ? req.query.modelPublicId : undefined,
        minValuePaise: typeof req.query.minValuePaise === 'string' && req.query.minValuePaise !== '' ? Number(req.query.minValuePaise) : undefined,
        maxValuePaise: typeof req.query.maxValuePaise === 'string' && req.query.maxValuePaise !== '' ? Number(req.query.maxValuePaise) : undefined,
        assignedStaffPublicId: typeof req.query.assignedStaffPublicId === 'string' ? req.query.assignedStaffPublicId : undefined,
        dateFrom: typeof req.query.dateFrom === 'string' ? req.query.dateFrom : undefined,
        dateTo: typeof req.query.dateTo === 'string' ? req.query.dateTo : undefined,
        sortBy: typeof req.query.sortBy === 'string' ? req.query.sortBy : undefined,
        sortDir: typeof req.query.sortDir === 'string' ? req.query.sortDir : undefined,
      });
      return sendPaginated(res, items, total, pagination);
    })
  );

  router.get(
    '/orders/:orderPublicId',
    authMw.requirePermission('orders:read'),
    asyncHandler((req, res) => {
      return sendOk(res, ops.getOrderDetailFull(String(req.params.orderPublicId)));
    })
  );

  router.patch(
    '/orders/:orderPublicId',
    authMw.requirePermission('orders:manage'),
    validateBody(orderAssignSchema),
    asyncHandler((req, res) => {
      return sendOk(
        res,
        ops.assignOrderStaffAndPriority(req.auth!.userId, String(req.params.orderPublicId), req.body)
      );
    })
  );

  router.post(
    '/orders/:orderPublicId/transition',
    authMw.requirePermission('orders:manage'),
    validateBody(orderTransitionSchema),
    asyncHandler((req, res) => {
      return sendOk(
        res,
        ops.transitionOrderStatus(req.auth!.userId, String(req.params.orderPublicId), req.body)
      );
    })
  );

  router.post(
    '/orders/:orderPublicId/authorize-dispatch',
    authMw.requirePermission('orders:manage'),
    validateBody(authorizeDispatchSchema),
    asyncHandler((req, res) => {
      return sendOk(
        res,
        ops.authorizeDispatch(req.auth!.userId, String(req.params.orderPublicId), req.body)
      );
    })
  );

  router.post(
    '/orders/:orderPublicId/items/:itemPublicId/investigate',
    authMw.requirePermission('orders:manage'),
    validateBody(investigateItemSchema),
    asyncHandler((req, res) => {
      return sendOk(
        res,
        ops.holdItemUnderInvestigation(
          req.auth!.userId,
          String(req.params.orderPublicId),
          String(req.params.itemPublicId),
          req.body
        )
      );
    })
  );

  router.post(
    '/orders/:orderPublicId/items/:itemPublicId/resolve-investigation',
    authMw.requirePermission('orders:manage'),
    validateBody(resolveInvestigationSchema),
    asyncHandler((req, res) => {
      return sendOk(
        res,
        ops.resolveItemInvestigation(
          req.auth!.userId,
          String(req.params.orderPublicId),
          String(req.params.itemPublicId),
          req.body
        )
      );
    })
  );

  router.post(
    '/orders/:orderPublicId/items/:itemPublicId/reject',
    authMw.requirePermission('orders:manage'),
    validateBody(rejectItemSchema),
    asyncHandler((req, res) => {
      return sendOk(
        res,
        ops.rejectOrderItem(
          req.auth!.userId,
          String(req.params.orderPublicId),
          String(req.params.itemPublicId),
          req.body
        )
      );
    })
  );

  router.patch(
    '/rejections/:rejectionPublicId/return-tracking',
    asyncHandler((req, res) => {
      const hasAccess =
        req.auth!.isSuperAdmin ||
        req.auth!.permissions.includes('shipments:manage') ||
        req.auth!.permissions.includes('orders:manage');
      if (!hasAccess) {
        return res.status(403).json({
          success: false,
          error: { code: 'PERMISSION_DENIED', message: 'Missing shipments:manage or orders:manage permission' },
        });
      }
      return validateBody(returnTrackingSchema)(req, res, () => {
        return sendOk(
          res,
          ops.updateDeviceReturnTracking(req.auth!.userId, String(req.params.rejectionPublicId), req.body)
        );
      });
    })
  );

  router.post(
    '/orders/:orderPublicId/notes',
    authMw.requirePermission('orders:read'),
    validateBody(noteSchema),
    asyncHandler((req, res) => {
      return sendCreated(
        res,
        ops.addInternalNote(req.auth!.userId, 'ORDER', String(req.params.orderPublicId), req.body.noteBody, req.body.isPinned)
      );
    })
  );

  router.post(
    '/orders/bulk-action',
    authMw.requirePermission('orders:manage'),
    validateBody(orderBulkSchema),
    asyncHandler((req, res) => {
      return sendOk(res, ops.bulkUpdateOrders(req.auth!.userId, req.body));
    })
  );

  router.get(
    '/disputes',
    asyncHandler((req, res) => {
      const hasAccess =
        req.auth!.isSuperAdmin ||
        req.auth!.permissions.includes('orders:read') ||
        req.auth!.permissions.includes('support:read');
      if (!hasAccess) {
        return res.status(403).json({
          success: false,
          error: { code: 'PERMISSION_DENIED', message: 'Missing orders:read or support:read permission' },
        });
      }
      const pagination = parsePagination(req.query);
      const { items, total } = ops.listDisputes(
        pagination,
        typeof req.query.status === 'string' ? req.query.status : undefined
      );
      return sendPaginated(res, items, total, pagination);
    })
  );

  router.post(
    '/disputes/:disputePublicId/resolve',
    asyncHandler((req, res) => {
      const hasAccess =
        req.auth!.isSuperAdmin ||
        req.auth!.permissions.includes('orders:manage') ||
        req.auth!.permissions.includes('support:manage');
      if (!hasAccess) {
        return res.status(403).json({
          success: false,
          error: { code: 'PERMISSION_DENIED', message: 'Missing orders:manage or support:manage permission' },
        });
      }
      return validateBody(resolveDisputeSchema)(req, res, () => {
        return sendOk(res, ops.resolveDispute(req.auth!.userId, String(req.params.disputePublicId), req.body));
      });
    })
  );

  // Catalog, Devices, IMEI & Inventory
  router.get(
    '/catalog/all',
    authMw.requirePermission('catalog:manage'),
    asyncHandler((_req, res) => {
      return sendOk(res, ops.listCatalogAllAdmin());
    })
  );

  router.get(
    '/catalog/audit-history',
    authMw.requirePermission('catalog:manage'),
    asyncHandler((req, res) => {
      const limit = Math.min(200, Math.max(1, Number(req.query.limit || 60)));
      return sendOk(res, ops.listCatalogAuditHistory(limit));
    })
  );

  router.post(
    '/catalog/brands',
    authMw.requirePermission('catalog:manage'),
    validateBody(brandSchema),
    asyncHandler((req, res) => {
      return sendCreated(res, ops.createBrand(req.body.name, req.body.slug, req.body.sortOrder, req.auth!.userId));
    })
  );

  router.patch(
    '/catalog/brands/:brandPublicId',
    authMw.requirePermission('catalog:manage'),
    validateBody(brandUpdateSchema),
    asyncHandler((req, res) => {
      return sendOk(res, ops.updateBrand(req.auth!.userId, String(req.params.brandPublicId), req.body));
    })
  );

  router.post(
    '/catalog/models',
    authMw.requirePermission('catalog:manage'),
    validateBody(modelSchema),
    asyncHandler((req, res) => {
      return sendCreated(
        res,
        ops.createModel(
          req.body.brandPublicId,
          req.body.modelName,
          req.body.modelCode,
          req.body.releaseYear,
          req.body.is5g,
          req.auth!.userId
        )
      );
    })
  );

  router.patch(
    '/catalog/models/:modelPublicId',
    authMw.requirePermission('catalog:manage'),
    validateBody(modelUpdateSchema),
    asyncHandler((req, res) => {
      return sendOk(res, ops.updateModel(req.auth!.userId, String(req.params.modelPublicId), req.body));
    })
  );

  router.post(
    '/catalog/variants',
    authMw.requirePermission('catalog:manage'),
    validateBody(variantSchema),
    asyncHandler((req, res) => {
      return sendCreated(
        res,
        ops.createVariant(
          req.auth!.userId,
          req.body.modelPublicId,
          req.body.ramGb,
          req.body.storageGb,
          req.body.color,
          req.body.baseProcurementPricePaise
        )
      );
    })
  );

  router.patch(
    '/catalog/variants/:variantPublicId',
    authMw.requirePermission('catalog:manage'),
    validateBody(variantUpdateSchema),
    asyncHandler((req, res) => {
      return sendOk(res, ops.updateVariant(req.auth!.userId, String(req.params.variantPublicId), req.body));
    })
  );

  router.get(
    '/devices',
    authMw.requirePermission('devices:read'),
    asyncHandler((req, res) => {
      const pagination = parsePagination(req.query);
      const { items, total } = ops.listDevicesAdmin(pagination, {
        search: typeof req.query.search === 'string' ? req.query.search : undefined,
        status: typeof req.query.status === 'string' ? req.query.status : undefined,
        reviewStatus: typeof req.query.reviewStatus === 'string' ? req.query.reviewStatus : undefined,
        brandPublicId: typeof req.query.brandPublicId === 'string' ? req.query.brandPublicId : undefined,
        onlySuspicious: req.query.onlySuspicious === 'true',
      });
      return sendPaginated(res, items, total, pagination);
    })
  );

  router.get(
    '/devices/imei-lookup',
    authMw.requirePermission('devices:read'),
    asyncHandler((req, res) => {
      const imei = typeof req.query.imei === 'string' ? req.query.imei : '';
      return sendOk(res, ops.lookupImei(imei));
    })
  );

  router.get(
    '/devices/duplicate-alerts',
    authMw.requirePermission('devices:read'),
    asyncHandler((req, res) => {
      const status = typeof req.query.status === 'string' && req.query.status !== '' ? req.query.status : undefined;
      return sendOk(res, ops.listDuplicateImeiAlerts(status));
    })
  );

  router.post(
    '/devices/duplicate-alerts/:alertPublicId/resolve',
    authMw.requirePermission('devices:verify_imei'),
    validateBody(duplicateAlertResolveSchema),
    asyncHandler((req, res) => {
      return sendOk(
        res,
        ops.resolveDuplicateImeiAlert(req.auth!.userId, String(req.params.alertPublicId), req.body)
      );
    })
  );

  router.get(
    '/devices/:devicePublicId',
    authMw.requirePermission('devices:read'),
    asyncHandler((req, res) => {
      return sendOk(res, ops.getDeviceDetailAdmin(String(req.params.devicePublicId)));
    })
  );

  router.post(
    '/devices/:devicePublicId/review',
    asyncHandler((req, res) => {
      const hasAccess =
        req.auth!.isSuperAdmin ||
        req.auth!.permissions.includes('devices:verify_imei') ||
        req.auth!.permissions.includes('orders:manage');
      if (!hasAccess) {
        return res.status(403).json({
          success: false,
          error: { code: 'PERMISSION_DENIED', message: 'Missing devices:verify_imei or orders:manage permission' },
        });
      }
      return validateBody(deviceReviewSchema)(req, res, () => {
        return sendOk(
          res,
          ops.reviewDeviceAdmin(req.auth!.userId, String(req.params.devicePublicId), req.body)
        );
      });
    })
  );

  router.post(
    '/devices/:devicePublicId/imei-verifications',
    authMw.requirePermission('devices:verify_imei'),
    validateBody(manualImeiCheckSchema),
    asyncHandler((req, res) => {
      return sendCreated(
        res,
        ops.recordManualImeiCheck(req.auth!.userId, String(req.params.devicePublicId), req.body)
      );
    })
  );

  router.get(
    '/inventory',
    authMw.requirePermission('inventory:read'),
    asyncHandler((req, res) => {
      const pagination = parsePagination(req.query);
      const { items, total } = ops.listInventory(
        pagination,
        typeof req.query.search === 'string' ? req.query.search : undefined
      );
      return sendPaginated(res, items, total, pagination);
    })
  );

  // Extended Inspections Workspace
  router.get(
    '/inspections',
    authMw.requirePermission('inspections:read'),
    asyncHandler((req, res) => {
      const pagination = parsePagination(req.query);
      const { items, total } = ops.listInspectionsWorkspace(
        pagination,
        typeof req.query.status === 'string' ? req.query.status : undefined
      );
      return sendPaginated(res, items, total, pagination);
    })
  );

  router.post(
    '/inspections',
    authMw.requirePermission('inspections:write'),
    validateBody(extendedInspectionSchema),
    asyncHandler((req, res) => {
      return sendCreated(res, ops.recordExtendedInspection(req.auth!.userId, req.body));
    })
  );

  // Price Management
  router.get(
    '/pricing',
    authMw.requirePermission('pricing:read'),
    asyncHandler((_req, res) => {
      return sendOk(res, ops.getPricingOverview());
    })
  );

  router.put(
    '/pricing/variants/:variantPublicId',
    authMw.requirePermission('pricing:manage'),
    validateBody(priceUpdateSchema),
    asyncHandler((req, res) => {
      return sendOk(
        res,
        ops.updateVariantPrice(
          req.auth!.userId,
          String(req.params.variantPublicId),
          req.body.newPricePaise,
          req.body.reason
        )
      );
    })
  );

  router.put(
    '/pricing/rules/:rulePublicId',
    authMw.requirePermission('pricing:manage'),
    validateBody(ruleUpdateSchema),
    asyncHandler((req, res) => {
      return sendOk(
        res,
        ops.updatePricingRule(
          req.auth!.userId,
          String(req.params.rulePublicId),
          req.body.deductionValue,
          req.body.isActive,
          req.body.reason
        )
      );
    })
  );

  router.post(
    '/pricing/items/:itemPublicId/override',
    authMw.requirePermission('pricing:manage'),
    validateBody(priceUpdateSchema),
    asyncHandler((req, res) => {
      return sendOk(
        res,
        ops.manualOverrideItemPrice(
          req.auth!.userId,
          String(req.params.itemPublicId),
          req.body.newPricePaise,
          req.body.reason
        )
      );
    })
  );

  // Checkpoints & Shipments
  router.post(
    '/checkpoints',
    authMw.requirePermission('checkpoints:manage'),
    validateBody(checkpointSchema),
    asyncHandler((req, res) => {
      return sendCreated(res, ops.createCheckpoint(req.auth!.userId, req.body));
    })
  );

  router.post(
    '/checkpoints/:checkpointPublicId/serviceability',
    authMw.requirePermission('checkpoints:manage'),
    validateBody(serviceabilitySchema),
    asyncHandler((req, res) => {
      return sendCreated(
        res,
        ops.addCheckpointServiceability(String(req.params.checkpointPublicId), req.body)
      );
    })
  );

  router.get(
    '/shipments',
    authMw.requirePermission('shipments:read'),
    asyncHandler((req, res) => {
      const pagination = parsePagination(req.query);
      const { items, total } = ops.listShipmentsAdmin(
        pagination,
        typeof req.query.status === 'string' ? req.query.status : undefined
      );
      return sendPaginated(res, items, total, pagination);
    })
  );

  // Purchases, Payments & Documents
  router.get(
    '/purchases',
    authMw.requirePermission('purchases:read'),
    asyncHandler((req, res) => {
      const pagination = parsePagination(req.query);
      const { items, total, readyForApproval } = ops.listPurchasesAdmin(
        pagination,
        typeof req.query.filter === 'string' ? req.query.filter : undefined
      );
      return sendOk(res, items, {
        page: pagination.page,
        limit: pagination.limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / pagination.limit)),
        readyForApproval,
      });
    })
  );

  router.get(
    '/payments',
    authMw.requirePermission('payments:read'),
    asyncHandler((req, res) => {
      const pagination = parsePagination(req.query);
      const { items, total, paymentQueue } = ops.listPaymentsAdmin(
        pagination,
        typeof req.query.status === 'string' ? req.query.status : undefined
      );
      return sendOk(res, items, {
        page: pagination.page,
        limit: pagination.limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / pagination.limit)),
        paymentQueue,
      });
    })
  );

  router.post(
    '/payments/bulk',
    authMw.requirePermission('payments:manage'),
    validateBody(bulkPaymentSchema),
    asyncHandler((req, res) => {
      return sendCreated(res, ops.processBulkPayments(req.auth!.userId, req.body));
    })
  );

  router.post(
    '/payments/:paymentPublicId/status',
    authMw.requirePermission('payments:manage'),
    validateBody(paymentStatusSchema),
    asyncHandler((req, res) => {
      return sendOk(res, ops.updatePaymentStatus(req.auth!.userId, String(req.params.paymentPublicId), req.body));
    })
  );

  router.get(
    '/documents',
    authMw.requirePermission('documents:read'),
    asyncHandler((req, res) => {
      const pagination = parsePagination(req.query);
      const { items, total, templates } = ops.listDocumentsAdmin(pagination);
      return sendOk(res, items, {
        page: pagination.page,
        limit: pagination.limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / pagination.limit)),
        templates,
      });
    })
  );

  // Staff, Permissions, Support, Reports, Saved Filters
  router.get(
    '/staff',
    authMw.requirePermission('admin:roles'),
    asyncHandler((_req, res) => {
      return sendOk(res, ops.listStaffUsers());
    })
  );

  router.get(
    '/permissions',
    authMw.requirePermission('admin:roles'),
    asyncHandler((_req, res) => {
      return sendOk(res, ops.listPermissionsCatalog());
    })
  );

  router.put(
    '/roles/:roleCode/permissions',
    authMw.requirePermission('admin:roles'),
    validateBody(rolePermsSchema),
    asyncHandler((req, res) => {
      return sendOk(
        res,
        ops.updateRolePermissions(req.auth!.userId, String(req.params.roleCode), req.body.permissionCodes)
      );
    })
  );

  router.get(
    '/support/:ticketPublicId',
    authMw.requirePermission('support:read'),
    asyncHandler((req, res) => {
      return sendOk(res, ops.getTicketMessages(String(req.params.ticketPublicId)));
    })
  );

  router.post(
    '/support/:ticketPublicId/reply',
    authMw.requirePermission('support:manage'),
    validateBody(supportReplySchema),
    asyncHandler((req, res) => {
      return sendCreated(
        res,
        ops.replySupportTicket(
          req.auth!.userId,
          String(req.params.ticketPublicId),
          req.body.messageBody,
          req.body.isInternalNote,
          req.body.nextStatus
        )
      );
    })
  );

  router.get(
    '/saved-filters',
    asyncHandler((req, res) => {
      const mod = typeof req.query.module === 'string' ? req.query.module : undefined;
      return sendOk(res, ops.listSavedFilters(req.auth!.adminUserId!, mod));
    })
  );

  router.post(
    '/saved-filters',
    validateBody(savedFilterSchema),
    asyncHandler((req, res) => {
      return sendCreated(
        res,
        ops.createSavedFilter(req.auth!.adminUserId!, req.body.module, req.body.filterName, req.body.filterObj)
      );
    })
  );

  router.delete(
    '/saved-filters/:filterPublicId',
    asyncHandler((req, res) => {
      return sendOk(res, ops.deleteSavedFilter(req.auth!.adminUserId!, String(req.params.filterPublicId)));
    })
  );

  router.get(
    '/reports/export',
    authMw.requirePermission('reports:read'),
    asyncHandler((req, res) => {
      const ds = String(req.query.dataset || 'orders') as 'sellers' | 'orders' | 'purchases' | 'payments' | 'inventory';
      const { filename, csv } = ops.exportDatasetCsv(ds);
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      return res.status(200).send(csv);
    })
  );

  return router;
}
