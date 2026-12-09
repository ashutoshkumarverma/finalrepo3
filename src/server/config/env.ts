import crypto from 'node:crypto';
import path from 'node:path';

const runtimeFallbackAuthSecret = crypto.randomBytes(32).toString('hex');
const runtimeFallbackFileSecret = crypto.randomBytes(32).toString('hex');
const runtimeFallbackEncKey = crypto.randomBytes(32).toString('hex');

export interface AppConfig {
  nodeEnv: string;
  port: number;
  databasePath: string;
  storageRoot: string;
  authTokenSecret: string;
  fileUrlSecret: string;
  dataEncryptionKey: string;
  accessTokenTtlSeconds: number;
  refreshTokenTtlSeconds: number;
  otpProvider: 'console' | 'webhook';
  otpProviderUrl: string;
  otpProviderApiKey: string;
  adminBootstrapSecret: string;
  kycGatewayUrl: string;
  kycGatewayApiKey: string;
  imeiCheckApiUrl: string;
  imeiCheckApiKey: string;
  payoutGatewayUrl: string;
  payoutGatewayApiKey: string;
  maxUploadBytes: number;
  appUrl: string;
}

export function getConfig(): AppConfig {
  const rootDir = process.cwd();
  return {
    nodeEnv: process.env.NODE_ENV || 'development',
    port: Number(process.env.PORT || 3000),
    databasePath: process.env.DATABASE_PATH
      ? path.resolve(rootDir, process.env.DATABASE_PATH)
      : path.resolve(rootDir, 'data', 'procurement.db'),
    storageRoot: process.env.STORAGE_ROOT
      ? path.resolve(rootDir, process.env.STORAGE_ROOT)
      : path.resolve(rootDir, 'storage', 'private'),
    authTokenSecret: process.env.AUTH_TOKEN_SECRET || runtimeFallbackAuthSecret,
    fileUrlSecret: process.env.FILE_URL_SECRET || runtimeFallbackFileSecret,
    dataEncryptionKey: process.env.DATA_ENCRYPTION_KEY || runtimeFallbackEncKey,
    accessTokenTtlSeconds: Number(process.env.ACCESS_TOKEN_TTL_SECONDS || 900),
    refreshTokenTtlSeconds: Number(process.env.REFRESH_TOKEN_TTL_SECONDS || 60 * 60 * 24 * 30),
    otpProvider: (process.env.OTP_PROVIDER === 'webhook' ? 'webhook' : 'console'),
    otpProviderUrl: process.env.OTP_PROVIDER_URL || '',
    otpProviderApiKey: process.env.OTP_PROVIDER_API_KEY || '',
    adminBootstrapSecret: process.env.ADMIN_BOOTSTRAP_SECRET || '',
    kycGatewayUrl: process.env.KYC_GATEWAY_URL || '',
    kycGatewayApiKey: process.env.KYC_GATEWAY_API_KEY || '',
    imeiCheckApiUrl: process.env.IMEI_CHECK_API_URL || '',
    imeiCheckApiKey: process.env.IMEI_CHECK_API_KEY || '',
    payoutGatewayUrl: process.env.PAYOUT_GATEWAY_URL || '',
    payoutGatewayApiKey: process.env.PAYOUT_GATEWAY_API_KEY || '',
    maxUploadBytes: Number(process.env.MAX_UPLOAD_BYTES || 10 * 1024 * 1024),
    appUrl: process.env.APP_URL || 'http://localhost:3000',
  };
}
