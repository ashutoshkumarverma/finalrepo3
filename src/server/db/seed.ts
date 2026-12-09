import type { AppDatabase } from './database.ts';
import { PERMISSION_CODES } from '../models/types.ts';
import { generatePublicId } from '../utils/crypto.ts';

export function seedDatabase(db: AppDatabase): void {
  const runSeed = db.transaction(() => {
    // 1. Permissions
    const insertPerm = db.prepare(`
      INSERT OR IGNORE INTO permissions (code, module, description)
      VALUES (?, ?, ?)
    `);
    for (const code of PERMISSION_CODES) {
      const [moduleName] = code.split(':');
      insertPerm.run(code, moduleName, `Permission to ${code.replace(':', ' ')}`);
    }

    // 2. Roles
    const rolesData = [
      { code: 'SUPER_ADMIN', name: 'Super Administrator', description: 'Full system access' },
      { code: 'PROCUREMENT_MANAGER', name: 'Procurement Manager', description: 'Orders, offers, and purchase approvals' },
      { code: 'KYC_OFFICER', name: 'KYC & Onboarding Officer', description: 'Seller onboarding, KYC and category review' },
      { code: 'INSPECTOR', name: 'Device QC Inspector', description: 'Device receiving, physical QC, and IMEI verification' },
      { code: 'LOGISTICS_COORDINATOR', name: 'Logistics Coordinator', description: 'Checkpoints and shipment management' },
      { code: 'FINANCE_OFFICER', name: 'Finance & Payout Officer', description: 'Payments, purchase registers, and invoices' },
      { code: 'SUPPORT_AGENT', name: 'Seller Support Agent', description: 'Support tickets and seller communication' },
    ];

    const insertRole = db.prepare(`
      INSERT OR IGNORE INTO roles (code, name, description, is_system)
      VALUES (?, ?, ?, 1)
    `);
    for (const r of rolesData) {
      insertRole.run(r.code, r.name, r.description);
    }

    const rolePermMap: Record<string, readonly string[]> = {
      SUPER_ADMIN: PERMISSION_CODES,
      PROCUREMENT_MANAGER: [
        'sellers:read', 'devices:read', 'orders:read', 'orders:manage',
        'offers:create', 'inspections:read', 'purchases:read', 'purchases:approve',
        'documents:read', 'documents:generate', 'checkpoints:read', 'shipments:read',
        'pricing:read', 'pricing:manage', 'inventory:read', 'reports:read', 'catalog:manage',
      ],
      KYC_OFFICER: [
        'sellers:read', 'sellers:manage', 'sellers:approve_category',
        'kyc:read', 'kyc:review', 'documents:read', 'files:read_any',
      ],
      INSPECTOR: [
        'devices:read', 'devices:verify_imei', 'orders:read', 'inspections:read',
        'inspections:write', 'shipments:read', 'shipments:manage', 'checkpoints:read',
        'files:read_any', 'inventory:read',
      ],
      LOGISTICS_COORDINATOR: [
        'orders:read', 'checkpoints:read', 'checkpoints:manage',
        'shipments:read', 'shipments:manage', 'devices:read', 'inventory:read',
      ],
      FINANCE_OFFICER: [
        'sellers:read', 'purchases:read', 'payments:read', 'payments:manage',
        'documents:read', 'documents:generate', 'files:read_any', 'reports:read', 'pricing:read',
      ],
      SUPPORT_AGENT: [
        'sellers:read', 'orders:read', 'shipments:read', 'support:read', 'support:manage',
      ],
    };

    const getRole = db.prepare('SELECT id FROM roles WHERE code = ?');
    const getPerm = db.prepare('SELECT id FROM permissions WHERE code = ?');
    const insertRolePerm = db.prepare(`
      INSERT OR IGNORE INTO role_permissions (role_id, permission_id) VALUES (?, ?)
    `);

    for (const [roleCode, perms] of Object.entries(rolePermMap)) {
      const roleRow = getRole.get(roleCode) as { id: number } | undefined;
      if (!roleRow) continue;
      for (const permCode of perms) {
        const permRow = getPerm.get(permCode) as { id: number } | undefined;
        if (permRow) {
          insertRolePerm.run(roleRow.id, permRow.id);
        }
      }
    }

    // 3. Configurable Business Rules & Security Settings
    const settings: Array<{ key: string; value: unknown; desc: string; isPublic: number }> = [
      { key: 'auth.otp_expiry_seconds', value: 300, desc: 'OTP validity window in seconds', isPublic: 0 },
      { key: 'auth.otp_max_attempts', value: 5, desc: 'Max verification attempts per OTP', isPublic: 0 },
      { key: 'auth.otp_resend_cooldown_seconds', value: 60, desc: 'Minimum seconds between OTP resends', isPublic: 0 },
      { key: 'auth.otp_hourly_limit', value: 10, desc: 'Max OTP requests per mobile per hour', isPublic: 0 },
      { key: 'auth.max_failed_login_attempts', value: 5, desc: 'Lock account after consecutive failed password logins', isPublic: 0 },
      { key: 'auth.lockout_duration_minutes', value: 30, desc: 'Lockout duration in minutes', isPublic: 0 },
      { key: 'orders.offer_validity_hours', value: 72, desc: 'Default validity window for price offers', isPublic: 1 },
      { key: 'orders.bulk_min_devices', value: 5, desc: 'Minimum devices to classify as bulk order', isPublic: 1 },
      { key: 'orders.require_kyc_for_purchase', value: true, desc: 'Enforce verified KYC before purchase approval', isPublic: 1 },
      { key: 'orders.require_inspection_for_purchase', value: true, desc: 'Require checkpoint physical inspection before purchase approval', isPublic: 1 },
      { key: 'orders.require_final_offer_seller_approval', value: true, desc: 'Require explicit seller acceptance on post-inspection/revised final offers before purchase confirmation', isPublic: 1 },
      { key: 'orders.require_signed_docs_for_completion', value: true, desc: 'Require signed seller agreement/ownership documentation before order closure/completion', isPublic: 1 },
      {
        key: 'orders.lifecycle_states',
        value: [
          'DRAFT', 'SUBMITTED', 'KYC_PENDING', 'UNDER_INITIAL_REVIEW', 'ADDITIONAL_INFO_REQUIRED',
          'INITIAL_OFFER_GENERATED', 'AWAITING_SELLER_ACCEPTANCE', 'SELLER_ACCEPTED', 'SELLER_REJECTED',
          'DISPATCH_AUTHORIZED', 'IN_TRANSIT', 'RECEIVED', 'UNDER_INSPECTION',
          'FINAL_OFFER_GENERATED', 'AWAITING_FINAL_SELLER_APPROVAL',
          'PURCHASE_APPROVED', 'PURCHASE_COMPLETED', 'PAYMENT_PENDING', 'PAID',
          'CLOSED', 'CANCELLED', 'REJECTED', 'DISPUTED',
        ],
        desc: 'Configurable procurement order lifecycle state definitions',
        isPublic: 1,
      },
      { key: 'inspections.require_mandatory_qc_fields', value: true, desc: 'Require display, camera, network, and battery QC fields on inspection', isPublic: 1 },
      { key: 'devices.required_photo_categories', value: ['FRONT', 'BACK', 'LEFT_SIDE', 'RIGHT_SIDE', 'SCREEN_CONDITION', 'IMEI'], desc: 'Configurable required photograph categories per submitted device', isPublic: 1 },
      { key: 'devices.optional_photo_categories', value: ['BOX_LABEL', 'OTHER_DEFECTS'], desc: 'Optional photograph categories per submitted device', isPublic: 1 },
      { key: 'devices.enforce_required_photos_on_submit', value: false, desc: 'Require all configured device photo categories before order submission', isPublic: 1 },
      { key: 'retention.audit_logs_days', value: 2555, desc: '7-year statutory retention for audit logs', isPublic: 0 },
      { key: 'retention.otp_records_days', value: 30, desc: 'Retention days for expired OTP records', isPublic: 0 },
    ];

    const insertSetting = db.prepare(`
      INSERT OR IGNORE INTO system_settings (setting_key, setting_value_json, description, is_public)
      VALUES (?, ?, ?, ?)
    `);
    for (const s of settings) {
      insertSetting.run(s.key, JSON.stringify(s.value), s.desc, s.isPublic);
    }

    // 4. Device Catalog (Brands, Models, Variants)
    const catalog = [
      {
        brand: 'Apple',
        slug: 'apple',
        sort: 1,
        models: [
          {
            name: 'iPhone 15 Pro',
            code: 'A2848',
            year: 2023,
            variants: [
              { ram: 8, storage: 128, color: 'Natural Titanium', price: 6800000 },
              { ram: 8, storage: 256, color: 'Natural Titanium', price: 7400000 },
            ],
          },
          {
            name: 'iPhone 14',
            code: 'A2882',
            year: 2022,
            variants: [
              { ram: 6, storage: 128, color: 'Midnight', price: 3600000 },
              { ram: 6, storage: 256, color: 'Starlight', price: 4100000 },
            ],
          },
        ],
      },
      {
        brand: 'Samsung',
        slug: 'samsung',
        sort: 2,
        models: [
          {
            name: 'Galaxy S24 Ultra',
            code: 'SM-S928B',
            year: 2024,
            variants: [
              { ram: 12, storage: 256, color: 'Titanium Gray', price: 6400000 },
              { ram: 12, storage: 512, color: 'Titanium Black', price: 7100000 },
            ],
          },
          {
            name: 'Galaxy A55 5G',
            code: 'SM-A556E',
            year: 2024,
            variants: [
              { ram: 8, storage: 128, color: 'Awesome Navy', price: 1950000 },
              { ram: 8, storage: 256, color: 'Awesome Iceblue', price: 2250000 },
            ],
          },
        ],
      },
      {
        brand: 'OnePlus',
        slug: 'oneplus',
        sort: 3,
        models: [
          {
            name: 'OnePlus 12',
            code: 'CPH2573',
            year: 2024,
            variants: [
              { ram: 12, storage: 256, color: 'Silky Black', price: 3700000 },
              { ram: 16, storage: 512, color: 'Flowy Emerald', price: 4200000 },
            ],
          },
        ],
      },
      {
        brand: 'Xiaomi',
        slug: 'xiaomi',
        sort: 4,
        models: [
          {
            name: 'Redmi Note 13 Pro 5G',
            code: '2312DRA50I',
            year: 2024,
            variants: [
              { ram: 8, storage: 128, color: 'Midnight Black', price: 1350000 },
              { ram: 8, storage: 256, color: 'Arctic White', price: 1500000 },
            ],
          },
        ],
      },
    ];

    const insertBrand = db.prepare(`
      INSERT OR IGNORE INTO brands (public_id, name, slug, sort_order)
      VALUES (?, ?, ?, ?)
    `);
    const getBrand = db.prepare('SELECT id FROM brands WHERE slug = ?');
    const insertModel = db.prepare(`
      INSERT OR IGNORE INTO device_models (public_id, brand_id, model_name, model_code, release_year)
      VALUES (?, ?, ?, ?, ?)
    `);
    const getModel = db.prepare('SELECT id FROM device_models WHERE brand_id = ? AND model_name = ?');
    const insertVariant = db.prepare(`
      INSERT OR IGNORE INTO device_variants (public_id, model_id, ram_gb, storage_gb, color, base_procurement_price_paise)
      VALUES (?, ?, ?, ?, ?, ?)
    `);

    for (const b of catalog) {
      insertBrand.run(generatePublicId('brd'), b.brand, b.slug, b.sort);
      const brandRow = getBrand.get(b.slug) as { id: number };
      for (const m of b.models) {
        insertModel.run(generatePublicId('mdl'), brandRow.id, m.name, m.code, m.year);
        const modelRow = getModel.get(brandRow.id, m.name) as { id: number };
        for (const v of m.variants) {
          insertVariant.run(generatePublicId('var'), modelRow.id, v.ram, v.storage, v.color, v.price);
        }
      }
    }

    // 5. Initial Checkpoints & Serviceability & Courier Partners
    const checkpointsData = [
      {
        code: 'BLR-HUB-01',
        name: 'Bengaluru Koramangala QC Hub',
        line1: '80 Feet Road, 4th Block Koramangala',
        city: 'Bengaluru',
        state: 'Karnataka',
        pincode: '560034',
        phone: '+918041234567',
        servicePincodes: ['560034', '560001', '560038', '560102'],
      },
      {
        code: 'DEL-HUB-01',
        name: 'Delhi NCR Nehru Place Hub',
        line1: 'Plot 14, Nehru Place Commercial Complex',
        city: 'New Delhi',
        state: 'Delhi',
        pincode: '110019',
        phone: '+911141234567',
        servicePincodes: ['110019', '110001', '122002', '201301'],
      },
      {
        code: 'BOM-HUB-01',
        name: 'Mumbai Andheri East QC Hub',
        line1: 'MIDC Central Road, Andheri East',
        city: 'Mumbai',
        state: 'Maharashtra',
        pincode: '400093',
        phone: '+912241234567',
        servicePincodes: ['400093', '400001', '400053', '400072'],
      },
    ];

    const insertCheckpoint = db.prepare(`
      INSERT OR IGNORE INTO checkpoints (public_id, code, name, address_line1, city, state, pincode, phone)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const getCheckpoint = db.prepare('SELECT id FROM checkpoints WHERE code = ?');
    const insertServiceability = db.prepare(`
      INSERT OR IGNORE INTO checkpoint_serviceability (checkpoint_id, pincode, city, state, pickup_supported, drop_supported, sla_days)
      VALUES (?, ?, ?, ?, 1, 1, 2)
    `);

    for (const cp of checkpointsData) {
      insertCheckpoint.run(
        generatePublicId('chk'),
        cp.code,
        cp.name,
        cp.line1,
        cp.city,
        cp.state,
        cp.pincode,
        cp.phone
      );
      const cpRow = getCheckpoint.get(cp.code) as { id: number };
      for (const pin of cp.servicePincodes) {
        insertServiceability.run(cpRow.id, pin, cp.city, cp.state);
      }
    }

    const couriers = [
      { name: 'BlueDart Express', code: 'BLUEDART', template: 'https://www.bluedart.com/track/{awb}' },
      { name: 'Delhivery Surface & Air', code: 'DELHIVERY', template: 'https://www.delhivery.com/track/package/{awb}' },
      { name: 'Shadowfax Reverse Logistics', code: 'SHADOWFAX', template: 'https://tracker.shadowfax.in/#/track/{awb}' },
    ];
    const insertCourier = db.prepare(`
      INSERT OR IGNORE INTO courier_partners (public_id, name, code, api_provider, tracking_url_template)
      VALUES (?, ?, ?, 'WEBHOOK_CONFIGURABLE', ?)
    `);
    for (const c of couriers) {
      insertCourier.run(generatePublicId('cur'), c.name, c.code, c.template);
    }

    // 6. Document Templates
    const templates = [
      {
        code: 'SELLER_AGREEMENT_V1',
        title: 'Used Mobile Device Sale & Procurement Agreement',
        category: 'SELLER_AGREEMENT',
        body: 'SELLER AGREEMENT\nDocument No: {{documentNumber}}\nOrder Ref: {{orderNumber}}\nSeller: {{sellerName}} ({{sellerCategory}})\nDate: {{generatedAt}}\nTotal Devices: {{totalItems}}\nAgreed Amount (INR): {{totalAmountInr}}\n\nSeller warrants lawful ownership and clean IMEI provenance.',
      },
      {
        code: 'DEVICE_OWNERSHIP_DECL_V1',
        title: 'Device Ownership & Non-Encumbrance Declaration',
        category: 'DEVICE_OWNERSHIP_DECLARATION',
        body: 'OWNERSHIP DECLARATION\nDocument No: {{documentNumber}}\nOrder Ref: {{orderNumber}}\nSeller: {{sellerName}}\nDevices & IMEIs: {{deviceSummary}}\n\nI declare that all submitted devices are legally owned and free of theft/lien.',
      },
      {
        code: 'PURCHASE_RECEIPT_V1',
        title: 'Official Procurement Purchase Receipt',
        category: 'PURCHASE_RECEIPT',
        body: 'PURCHASE RECEIPT\nReceipt No: {{documentNumber}}\nPurchase Ref: {{purchaseNumber}}\nSeller: {{sellerName}}\nApproved Items: {{totalItems}}\nNet Payable (INR): {{totalAmountInr}}\nApproved At: {{approvedAt}}',
      },
      {
        code: 'KYC_CONSENT_V1',
        title: 'Authorized Identity Verification Consent Record',
        category: 'KYC_CONSENT',
        body: 'KYC CONSENT RECORD\nDocument No: {{documentNumber}}\nSeller: {{sellerName}}\nVerification Method: {{kycMethod}}\nConsent Timestamp: {{generatedAt}}',
      },
    ];

    const insertTemplate = db.prepare(`
      INSERT OR IGNORE INTO document_templates (public_id, template_code, title, document_category, version, body_template)
      VALUES (?, ?, ?, ?, 1, ?)
    `);
    for (const t of templates) {
      insertTemplate.run(generatePublicId('tpl'), t.code, t.title, t.category, t.body);
    }

    // 7. Default Pricing Rules (Condition, Repair & Battery Deductions)
    const pricingRules = [
      { type: 'CONDITION_GRADE', key: 'GRADE_A_MINT', label: 'Grade A (Mint Condition)', dtype: 'PERCENT', val: 8 },
      { type: 'CONDITION_GRADE', key: 'GRADE_B_GOOD', label: 'Grade B (Good Condition)', dtype: 'PERCENT', val: 22 },
      { type: 'CONDITION_GRADE', key: 'GRADE_C_FAIR', label: 'Grade C (Fair Condition)', dtype: 'PERCENT', val: 40 },
      { type: 'CONDITION_GRADE', key: 'GRADE_D_DAMAGED', label: 'Grade D (Damaged Condition)', dtype: 'PERCENT', val: 65 },
      { type: 'REPAIR_DEDUCTION', key: 'CRACKED_DISPLAY', label: 'Cracked / Damaged OLED Display', dtype: 'FLAT_PAISE', val: 450000 },
      { type: 'REPAIR_DEDUCTION', key: 'CAMERA_MODULE_FAULT', label: 'Rear / Front Camera Fault', dtype: 'FLAT_PAISE', val: 280000 },
      { type: 'REPAIR_DEDUCTION', key: 'NETWORK_BASEBAND_FAULT', label: 'SIM / Baseband Network Issue', dtype: 'FLAT_PAISE', val: 320000 },
      { type: 'BATTERY_DEDUCTION', key: 'BATTERY_BELOW_80', label: 'Battery Health Below 80%', dtype: 'FLAT_PAISE', val: 180000 },
      { type: 'BATTERY_DEDUCTION', key: 'BATTERY_80_TO_85', label: 'Battery Health 80% - 85%', dtype: 'FLAT_PAISE', val: 90000 },
    ];
    const insertPricingRule = db.prepare(`
      INSERT OR IGNORE INTO pricing_rules (public_id, rule_type, rule_key, label, deduction_type, deduction_value)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    for (const pr of pricingRules) {
      insertPricingRule.run(generatePublicId('prl'), pr.type, pr.key, pr.label, pr.dtype, pr.val);
    }
  });

  runSeed();
}
