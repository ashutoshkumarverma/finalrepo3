export type UserType = 'SELLER' | 'ADMIN';
export type AccountStatus = 'PENDING_VERIFICATION' | 'ACTIVE' | 'SUSPENDED' | 'LOCKED' | 'DEACTIVATED';
export type SellerCategory = 'INDIVIDUAL' | 'SHOP' | 'BULK';
export type OtpPurpose = 'REGISTRATION' | 'LOGIN' | 'PASSWORD_RESET' | 'DOCUMENT_ESIGN' | 'BANK_UPDATE';

export type FileCategory =
  | 'KYC'
  | 'IMEI_PHOTO'
  | 'DEVICE_PHOTO'
  | 'INVOICE'
  | 'AGREEMENT'
  | 'GENERATED_PDF'
  | 'PAYMENT_EVIDENCE'
  | 'SUPPORT_ATTACHMENT';

export interface AuthenticatedContext {
  userId: number;
  userPublicId: string;
  userType: UserType;
  sessionId: string;
  sellerId?: number;
  sellerPublicId?: string;
  sellerCategory?: SellerCategory;
  adminUserId?: number;
  isSuperAdmin?: boolean;
  permissions: string[];
}

export const PERMISSION_CODES = [
  'sellers:read',
  'sellers:manage',
  'sellers:approve_category',
  'kyc:read',
  'kyc:review',
  'devices:read',
  'devices:verify_imei',
  'orders:read',
  'orders:manage',
  'offers:create',
  'inspections:read',
  'inspections:write',
  'checkpoints:read',
  'checkpoints:manage',
  'shipments:read',
  'shipments:manage',
  'purchases:read',
  'purchases:approve',
  'payments:read',
  'payments:manage',
  'documents:read',
  'documents:generate',
  'support:read',
  'support:manage',
  'admin:roles',
  'admin:audit',
  'admin:settings',
  'files:read_any',
  'catalog:manage',
  'pricing:read',
  'pricing:manage',
  'inventory:read',
  'reports:read',
] as const;

export type PermissionCode = (typeof PERMISSION_CODES)[number];
