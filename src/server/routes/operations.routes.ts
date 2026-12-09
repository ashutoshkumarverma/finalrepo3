import { Router } from 'express';
import { z } from 'zod';
import type { LogisticsService } from '../services/logistics.service.ts';
import type { InspectionService } from '../services/inspection.service.ts';
import type { ProcurementService } from '../services/procurement.service.ts';
import type { CommunicationService } from '../services/communication.service.ts';
import type { AdminService } from '../services/admin.service.ts';
import type { SettingsService } from '../services/settings.service.ts';
import type { createAuthMiddleware } from '../middleware/auth.ts';
import { asyncHandler, parsePagination, sendCreated, sendOk, sendPaginated, validateBody } from '../utils/http.ts';

const createShipmentSchema = z.object({
  orderPublicId: z.string().min(5),
  itemPublicIds: z.array(z.string().min(5)).min(1),
  shipmentMode: z.enum(['CHECKPOINT_DROP', 'COURIER_PICKUP', 'SELLER_SELF_SHIP']),
  checkpointPublicId: z.string().min(5).optional(),
  courierPartnerPublicId: z.string().min(5).optional(),
  awbNumber: z.string().max(80).optional(),
});

const receivingSchema = z.object({
  checkpointPublicId: z.string().min(5),
  items: z
    .array(
      z.object({
        itemPublicId: z.string().min(5),
        packageSealIntact: z.boolean(),
        physicalMatch: z.boolean(),
        notes: z.string().max(500).optional(),
      })
    )
    .min(1),
});

const inspectionSchema = z.object({
  itemPublicId: z.string().min(5),
  checkpointPublicId: z.string().min(5).optional(),
  inspectionStage: z.enum(['INITIAL', 'CHECKPOINT_PHYSICAL', 'FINAL_QC']),
  physicalGrade: z.enum(['A_MINT', 'B_GOOD', 'C_FAIR', 'D_DAMAGED', 'FAILED']),
  functionalChecklist: z.record(z.string(), z.union([z.boolean(), z.string()])),
  componentResults: z.record(z.string(), z.string()).optional(),
  verifiedImei1: z.string().max(20).optional(),
  verifiedImei2: z.string().max(20).optional(),
  imeiMatched: z.boolean(),
  lockCheckPassed: z.boolean(),
  recommendedPricePaise: z.number().int().min(0),
  status: z.enum(['PASSED', 'FAILED', 'REVISED_OFFER_NEEDED']),
  notes: z.string().max(1000).optional(),
  inspectionPhotoFileIds: z.array(z.string()).optional(),
});

const purchaseApproveSchema = z.object({
  orderPublicId: z.string().min(5),
  itemPublicIds: z.array(z.string().min(5)).optional(),
  expectedVersion: z.number().int().positive().optional(),
});

const completeOrderSchema = z.object({
  targetStatus: z.enum(['CLOSED', 'PURCHASE_COMPLETED']).optional(),
  notes: z.string().max(1000).optional(),
  expectedVersion: z.number().int().positive().optional(),
});

const paymentSchema = z.object({
  purchasePublicId: z.string().min(5),
  bankAccountPublicId: z.string().min(5).optional(),
  paymentMode: z.enum(['IMPS', 'NEFT', 'RTGS', 'UPI', 'CASH_AT_CHECKPOINT']),
  amountPaise: z.number().int().positive(),
  utrNumber: z.string().max(64).optional(),
  providerName: z.string().max(80).optional(),
  markCompleted: z.boolean().default(true),
});

const generateDocSchema = z.object({
  templateCode: z.string().min(3),
  sellerPublicId: z.string().min(5),
  orderPublicId: z.string().min(5).optional(),
  purchasePublicId: z.string().min(5).optional(),
  fields: z.record(z.string(), z.string()),
});

const signDocSchema = z.object({
  signatureMethod: z.enum(['OTP_E_SIGN', 'DRAWN_SIGNATURE', 'AADHAAR_ESIGN_REF', 'ADMIN_DIGITAL_SIGN']),
  signatureReference: z.string().min(4).max(160),
  consentText: z.string().min(10).max(1000),
});

const supportTicketSchema = z.object({
  subject: z.string().min(4).max(160),
  category: z.enum(['ORDER', 'INSPECTION', 'PAYMENT', 'KYC', 'LOGISTICS', 'ACCOUNT', 'OTHER']),
  priority: z.enum(['LOW', 'MEDIUM', 'HIGH', 'URGENT']).optional(),
  orderPublicId: z.string().min(5).optional(),
  message: z.string().min(5).max(2000),
});

const createAdminSchema = z.object({
  mobileNumber: z.string().regex(/^(\+91)?[6-9]\d{9}$/),
  email: z.string().email(),
  password: z.string().min(10).max(128),
  employeeCode: z.string().min(3).max(40),
  department: z.string().min(2).max(80),
  designation: z.string().min(2).max(80),
  roleCodes: z.array(z.string().min(2)).min(1),
});

const settingSchema = z.object({
  value: z.unknown(),
  description: z.string().max(300).optional(),
  isPublic: z.boolean().optional(),
});

const sellerSupportReplySchema = z.object({
  messageBody: z.string().min(2).max(2000),
});

export function createOperationsRoutes(deps: {
  logistics: LogisticsService;
  inspection: InspectionService;
  procurement: ProcurementService;
  communication: CommunicationService;
  admin: AdminService;
  settings: SettingsService;
  sellerPortal?: import('../services/seller-portal.service.ts').SellerPortalService;
  authMw: ReturnType<typeof createAuthMiddleware>;
}) {
  const { logistics, inspection, procurement, communication, admin, settings, sellerPortal, authMw } = deps;

  // Checkpoints & Logistics
  const checkpointsRouter = Router();
  checkpointsRouter.get(
    '/',
    asyncHandler((req, res) => {
      const pincode = typeof req.query.pincode === 'string' ? req.query.pincode : undefined;
      return sendOk(res, logistics.listCheckpoints(pincode));
    })
  );
  checkpointsRouter.get(
    '/couriers',
    asyncHandler((_req, res) => {
      return sendOk(res, logistics.listCouriers());
    })
  );

  const shipmentsRouter = Router();
  shipmentsRouter.get(
    '/me',
    authMw.authenticate,
    authMw.requireSeller,
    asyncHandler((req, res) => {
      if (!sellerPortal) throw new Error('SellerPortalService not initialized');
      const pagination = parsePagination(req.query);
      const { items, total } = sellerPortal.listSellerShipments(req.auth!.sellerId!, pagination);
      return sendPaginated(res, items, total, pagination);
    })
  );

  shipmentsRouter.post(
    '/',
    authMw.authenticate,
    validateBody(createShipmentSchema),
    asyncHandler((req, res) => {
      const isSeller = req.auth!.userType === 'SELLER';
      if (!isSeller && !req.auth!.isSuperAdmin && !req.auth!.permissions.includes('shipments:manage')) {
        return res.status(403).json({
          success: false,
          error: { code: 'PERMISSION_DENIED', message: 'Missing shipments:manage permission' },
        });
      }
      return sendCreated(
        res,
        logistics.createShipment(
          req.auth!.userId,
          req.auth!.userType,
          isSeller ? req.auth!.sellerId : undefined,
          req.body
        )
      );
    })
  );

  shipmentsRouter.post(
    '/:shipmentPublicId/receive',
    authMw.authenticate,
    authMw.requirePermission('shipments:manage'),
    validateBody(receivingSchema),
    asyncHandler((req, res) => {
      return sendCreated(
        res,
        logistics.recordDeviceReceiving(req.auth!.userId, String(req.params.shipmentPublicId), req.body)
      );
    })
  );

  // Inspections
  const inspectionsRouter = Router();
  inspectionsRouter.post(
    '/',
    authMw.authenticate,
    authMw.requirePermission('inspections:write'),
    validateBody(inspectionSchema),
    asyncHandler((req, res) => {
      return sendCreated(res, inspection.recordInspection(req.auth!.userId, req.body));
    })
  );

  // Purchases
  const purchasesRouter = Router();
  purchasesRouter.post(
    '/approve',
    authMw.authenticate,
    authMw.requirePermission('purchases:approve'),
    validateBody(purchaseApproveSchema),
    asyncHandler((req, res) => {
      return sendCreated(
        res,
        procurement.approvePurchaseOrder(
          req.auth!.userId,
          req.body.orderPublicId,
          req.body.itemPublicIds,
          req.body.expectedVersion
        )
      );
    })
  );

  purchasesRouter.post(
    '/orders/:orderPublicId/complete',
    authMw.authenticate,
    authMw.requirePermission('purchases:approve'),
    validateBody(completeOrderSchema),
    asyncHandler((req, res) => {
      return sendOk(
        res,
        procurement.completeOrder(req.auth!.userId, String(req.params.orderPublicId), req.body)
      );
    })
  );

  // Payments
  const paymentsRouter = Router();
  paymentsRouter.get(
    '/me',
    authMw.authenticate,
    authMw.requireSeller,
    asyncHandler((req, res) => {
      if (!sellerPortal) throw new Error('SellerPortalService not initialized');
      const pagination = parsePagination(req.query);
      const status = typeof req.query.status === 'string' ? req.query.status : undefined;
      const { items, total, summary } = sellerPortal.listSellerPayments(req.auth!.sellerId!, pagination, status);
      return sendOk(res, items, {
        page: pagination.page,
        limit: pagination.limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / pagination.limit)),
        summary,
      });
    })
  );

  paymentsRouter.post(
    '/',
    authMw.authenticate,
    authMw.requirePermission('payments:manage'),
    validateBody(paymentSchema),
    asyncHandler((req, res) => {
      return sendCreated(res, procurement.recordPayment(req.auth!.userId, req.body));
    })
  );

  // Documents
  const documentsRouter = Router();
  documentsRouter.get(
    '/me',
    authMw.authenticate,
    authMw.requireSeller,
    asyncHandler((req, res) => {
      if (!sellerPortal) throw new Error('SellerPortalService not initialized');
      return sendOk(
        res,
        sellerPortal.listSellerDocuments(req.auth!.sellerId!, {
          orderPublicId: typeof req.query.orderPublicId === 'string' ? req.query.orderPublicId : undefined,
          documentType: typeof req.query.documentType === 'string' ? req.query.documentType : undefined,
        })
      );
    })
  );

  documentsRouter.get(
    '/:documentPublicId/content',
    authMw.authenticate,
    asyncHandler((req, res) => {
      if (!sellerPortal) throw new Error('SellerPortalService not initialized');
      return sendOk(
        res,
        sellerPortal.getDocumentRenderData(String(req.params.documentPublicId), req.auth!)
      );
    })
  );

  documentsRouter.get(
    '/:documentPublicId/pdf',
    authMw.authenticate,
    asyncHandler((req, res) => {
      if (!sellerPortal) throw new Error('SellerPortalService not initialized');
      const { filename, buffer } = sellerPortal.buildDocumentPdfBuffer(
        String(req.params.documentPublicId),
        req.auth!
      );
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).send(buffer);
    })
  );

  documentsRouter.post(
    '/generate',
    authMw.authenticate,
    authMw.requirePermission('documents:generate'),
    validateBody(generateDocSchema),
    asyncHandler((req, res) => {
      return sendCreated(res, procurement.generateDocument(req.auth!.userId, req.body));
    })
  );
  documentsRouter.post(
    '/:documentPublicId/sign',
    authMw.authenticate,
    validateBody(signDocSchema),
    asyncHandler((req, res) => {
      const isSeller = req.auth!.userType === 'SELLER';
      return sendOk(
        res,
        procurement.signDocument(
          req.auth!.userId,
          isSeller ? 'SELLER' : 'ADMIN',
          String(req.params.documentPublicId),
          req.body,
          {
            ipAddress: req.ip,
            userAgent: req.get('user-agent'),
            sellerIdFilter: isSeller ? req.auth!.sellerId : undefined,
          }
        )
      );
    })
  );

  // Notifications
  const notificationsRouter = Router();
  notificationsRouter.get(
    '/',
    authMw.authenticate,
    asyncHandler((req, res) => {
      const pagination = parsePagination(req.query);
      const { items, total } = communication.listNotifications(req.auth!.userId, pagination);
      return sendPaginated(res, items, total, pagination);
    })
  );
  notificationsRouter.post(
    '/:notificationPublicId/read',
    authMw.authenticate,
    asyncHandler((req, res) => {
      return sendOk(
        res,
        communication.markNotificationRead(req.auth!.userId, String(req.params.notificationPublicId))
      );
    })
  );

  // Support
  const supportRouter = Router();
  supportRouter.post(
    '/tickets',
    authMw.authenticate,
    validateBody(supportTicketSchema),
    asyncHandler((req, res) => {
      return sendCreated(
        res,
        communication.createSupportTicket(req.auth!.userId, req.auth!.sellerId, req.body)
      );
    })
  );
  supportRouter.get(
    '/tickets',
    authMw.authenticate,
    asyncHandler((req, res) => {
      const pagination = parsePagination(req.query);
      const isSeller = req.auth!.userType === 'SELLER';
      if (!isSeller && !req.auth!.isSuperAdmin && !req.auth!.permissions.includes('support:read')) {
        return res.status(403).json({
          success: false,
          error: { code: 'PERMISSION_DENIED', message: 'Missing support:read permission' },
        });
      }
      const { items, total } = communication.listSupportTickets(
        isSeller ? req.auth!.userId : undefined,
        pagination
      );
      return sendPaginated(res, items, total, pagination);
    })
  );
  supportRouter.get(
    '/tickets/:ticketPublicId',
    authMw.authenticate,
    asyncHandler((req, res) => {
      if (!sellerPortal) throw new Error('SellerPortalService not initialized');
      return sendOk(
        res,
        sellerPortal.getSellerSupportTicket(req.auth!.userId, String(req.params.ticketPublicId))
      );
    })
  );
  supportRouter.post(
    '/tickets/:ticketPublicId/reply',
    authMw.authenticate,
    validateBody(sellerSupportReplySchema),
    asyncHandler((req, res) => {
      if (!sellerPortal) throw new Error('SellerPortalService not initialized');
      return sendCreated(
        res,
        sellerPortal.replySellerSupportTicket(
          req.auth!.userId,
          String(req.params.ticketPublicId),
          req.body.messageBody
        )
      );
    })
  );

  // Admin Governance
  const adminRouter = Router();
  adminRouter.get(
    '/roles',
    authMw.authenticate,
    authMw.requirePermission('admin:roles'),
    asyncHandler((_req, res) => {
      return sendOk(res, admin.listRoles());
    })
  );
  adminRouter.post(
    '/users',
    authMw.authenticate,
    authMw.requirePermission('admin:roles'),
    validateBody(createAdminSchema),
    asyncHandler((req, res) => {
      return sendCreated(res, admin.createAdminStaff(req.auth!.userId, req.body));
    })
  );
  adminRouter.post(
    '/users/:adminPublicId/roles/:roleCode',
    authMw.authenticate,
    authMw.requirePermission('admin:roles'),
    asyncHandler((req, res) => {
      return sendOk(
        res,
        admin.assignRoleToAdmin(
          req.auth!.userId,
          String(req.params.adminPublicId),
          String(req.params.roleCode)
        )
      );
    })
  );
  adminRouter.get(
    '/audit-logs',
    authMw.authenticate,
    authMw.requirePermission('admin:audit'),
    asyncHandler((req, res) => {
      const pagination = parsePagination(req.query);
      const entityType = typeof req.query.entityType === 'string' ? req.query.entityType : undefined;
      const { items, total } = admin.listAuditLogs(pagination, entityType);
      return sendPaginated(res, items, total, pagination);
    })
  );
  adminRouter.get(
    '/settings',
    authMw.authenticate,
    authMw.requirePermission('admin:settings'),
    asyncHandler((_req, res) => {
      return sendOk(res, settings.listAll(false));
    })
  );
  adminRouter.put(
    '/settings/:key',
    authMw.authenticate,
    authMw.requirePermission('admin:settings'),
    validateBody(settingSchema),
    asyncHandler((req, res) => {
      settings.upsert(
        String(req.params.key),
        req.body.value,
        req.auth!.userId,
        req.body.description,
        req.body.isPublic
      );
      return sendOk(res, { key: req.params.key, updated: true });
    })
  );

  return {
    checkpointsRouter,
    shipmentsRouter,
    inspectionsRouter,
    purchasesRouter,
    paymentsRouter,
    documentsRouter,
    notificationsRouter,
    supportRouter,
    adminRouter,
  };
}
