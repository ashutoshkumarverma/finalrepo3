import type { AppDatabase } from '../db/database.ts';
import { generateImmutableRef, generatePublicId } from '../utils/crypto.ts';
import { ApiError } from '../utils/http.ts';
import { AuditService } from './audit.service.ts';

export class LogisticsService {
  private readonly db: AppDatabase;
  private readonly audit: AuditService;

  constructor(db: AppDatabase) {
    this.db = db;
    this.audit = new AuditService(db);
  }

  listCheckpoints(pincode?: string) {
    if (pincode) {
      return this.db
        .prepare(`
          SELECT DISTINCT c.public_id AS publicId, c.code, c.name, c.address_line1 AS addressLine1,
                 c.address_line2 AS addressLine2, c.city, c.state, c.pincode, c.phone,
                 'Mon–Sat, 10:00 AM – 7:00 PM IST' AS operatingHours,
                 cs.pickup_supported AS pickupSupported, cs.drop_supported AS dropSupported, cs.sla_days AS slaDays
          FROM checkpoints c
          JOIN checkpoint_serviceability cs ON cs.checkpoint_id = c.id
          WHERE c.is_active = 1 AND cs.is_active = 1 AND cs.pincode = ?
        `)
        .all(pincode);
    }

    return this.db
      .prepare(`
        SELECT public_id AS publicId, code, name, address_line1 AS addressLine1,
               address_line2 AS addressLine2, city, state, pincode, phone,
               'Mon–Sat, 10:00 AM – 7:00 PM IST' AS operatingHours,
               capacity_per_day AS capacityPerDay
        FROM checkpoints WHERE is_active = 1 ORDER BY name ASC
      `)
      .all();
  }

  listCouriers() {
    return this.db
      .prepare('SELECT public_id AS publicId, name, code, tracking_url_template AS trackingUrlTemplate FROM courier_partners WHERE is_active = 1')
      .all();
  }

  createShipment(
    actorUserId: number,
    actorType: 'SELLER' | 'ADMIN',
    sellerIdFilter: number | undefined,
    input: {
      orderPublicId: string;
      itemPublicIds: string[];
      shipmentMode: 'CHECKPOINT_DROP' | 'COURIER_PICKUP' | 'SELLER_SELF_SHIP';
      checkpointPublicId?: string;
      courierPartnerPublicId?: string;
      awbNumber?: string;
    }
  ) {
    const order = this.db
      .prepare('SELECT id, seller_id, status, assigned_checkpoint_id FROM sell_orders WHERE public_id = ? AND deleted_at IS NULL')
      .get(input.orderPublicId) as
      | { id: number; seller_id: number; status: string; assigned_checkpoint_id: number | null }
      | undefined;

    if (!order) {
      throw new ApiError(404, 'ORDER_NOT_FOUND', 'Sell order not found');
    }
    if (sellerIdFilter !== undefined && order.seller_id !== sellerIdFilter) {
      throw new ApiError(403, 'FORBIDDEN', 'Order does not belong to this seller');
    }
    if (!['ACCEPTED', 'PARTIALLY_ACCEPTED', 'DISPATCHED', 'SELLER_ACCEPTED', 'DISPATCH_AUTHORIZED', 'IN_TRANSIT'].includes(order.status)) {
      throw new ApiError(
        400,
        'ORDER_NOT_READY_FOR_DISPATCH',
        `Order must be ACCEPTED, PARTIALLY_ACCEPTED, or DISPATCH_AUTHORIZED before creating a shipment (current: ${order.status})`
      );
    }

    let checkpointId: number | null = order.assigned_checkpoint_id;
    if (input.checkpointPublicId) {
      const cp = this.db
        .prepare('SELECT id FROM checkpoints WHERE public_id = ? AND is_active = 1')
        .get(input.checkpointPublicId) as { id: number } | undefined;
      if (!cp) throw new ApiError(404, 'CHECKPOINT_NOT_FOUND', 'Checkpoint not found');
      checkpointId = cp.id;
    }

    let courierId: number | null = null;
    let trackingUrl: string | null = null;
    if (input.courierPartnerPublicId) {
      const cur = this.db
        .prepare('SELECT id, tracking_url_template FROM courier_partners WHERE public_id = ? AND is_active = 1')
        .get(input.courierPartnerPublicId) as { id: number; tracking_url_template: string | null } | undefined;
      if (!cur) throw new ApiError(404, 'COURIER_NOT_FOUND', 'Courier partner not found');
      courierId = cur.id;
      if (input.awbNumber && cur.tracking_url_template) {
        trackingUrl = cur.tracking_url_template.replace('{awb}', encodeURIComponent(input.awbNumber));
      }
    }

    const shipmentPublicId = generatePublicId('shp');
    const shipmentNumber = generateImmutableRef('SHP');

    return this.db.transaction(() => {
      const shipRes = this.db
        .prepare(`
          INSERT INTO shipments (
            public_id, shipment_number, sell_order_id, seller_id, checkpoint_id,
            courier_partner_id, shipment_mode, awb_number, tracking_url,
            status, dispatched_at, created_by, updated_by
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'IN_TRANSIT', datetime('now'), ?, ?)
        `)
        .run(
          shipmentPublicId,
          shipmentNumber,
          order.id,
          order.seller_id,
          checkpointId,
          courierId,
          input.shipmentMode,
          input.awbNumber ?? null,
          trackingUrl,
          actorUserId,
          actorUserId
        );

      const shipmentId = Number(shipRes.lastInsertRowid);

      for (const itemPubId of input.itemPublicIds) {
        const item = this.db
          .prepare('SELECT id, device_id, item_status FROM sell_order_items WHERE public_id = ? AND sell_order_id = ?')
          .get(itemPubId, order.id) as { id: number; device_id: number; item_status: string } | undefined;

        if (!item) {
          throw new ApiError(404, 'ORDER_ITEM_NOT_FOUND', `Order item ${itemPubId} not found`);
        }
        if (!['SELLER_ACCEPTED', 'DISPATCH_AUTHORIZED', 'FINAL_APPROVED_BY_SELLER'].includes(item.item_status)) {
          throw new ApiError(
            400,
            'ITEM_NOT_ACCEPTED',
            `Item ${itemPubId} must be accepted by seller or authorized for dispatch (current: ${item.item_status})`
          );
        }

        this.db
          .prepare('INSERT INTO shipment_items (shipment_id, sell_order_item_id, device_id) VALUES (?, ?, ?)')
          .run(shipmentId, item.id, item.device_id);

        this.db
          .prepare("UPDATE sell_order_items SET item_status = 'IN_TRANSIT', version = version + 1, updated_by = ?, updated_at = datetime('now') WHERE id = ?")
          .run(actorUserId, item.id);

        this.db
          .prepare(`
            INSERT INTO item_status_history (sell_order_id, sell_order_item_id, from_status, to_status, changed_by, change_reason)
            VALUES (?, ?, ?, 'IN_TRANSIT', ?, ?)
          `)
          .run(order.id, item.id, item.item_status, actorUserId, `Dispatched via shipment ${shipmentNumber}`);
      }

      this.db
        .prepare(`
          INSERT INTO shipment_tracking_events (shipment_id, event_code, event_description, recorded_by)
          VALUES (?, 'DISPATCHED', 'Shipment created and marked in transit', ?)
        `)
        .run(shipmentId, actorUserId);

      if (order.status !== 'DISPATCHED') {
        this.db
          .prepare("UPDATE sell_orders SET status = 'DISPATCHED', version = version + 1, updated_by = ?, updated_at = datetime('now') WHERE id = ?")
          .run(actorUserId, order.id);

        this.db
          .prepare(`
            INSERT INTO order_status_history (sell_order_id, from_status, to_status, changed_by, change_reason)
            VALUES (?, ?, 'DISPATCHED', ?, ?)
          `)
          .run(order.id, order.status, actorUserId, `Shipment ${shipmentNumber} dispatched`);
      }

      this.audit.record({
        actorUserId,
        actorType,
        action: 'SHIPMENT_CREATED',
        entityType: 'shipments',
        entityId: shipmentPublicId,
        after: { shipmentNumber, awbNumber: input.awbNumber, itemCount: input.itemPublicIds.length },
      });

      return {
        publicId: shipmentPublicId,
        shipmentNumber,
        status: 'IN_TRANSIT',
        trackingUrl,
      };
    })();
  }

  recordDeviceReceiving(
    adminUserId: number,
    shipmentPublicId: string,
    input: {
      checkpointPublicId: string;
      items: Array<{
        itemPublicId: string;
        packageSealIntact: boolean;
        physicalMatch: boolean;
        notes?: string;
      }>;
    }
  ) {
    const shipment = this.db
      .prepare('SELECT id, sell_order_id, status FROM shipments WHERE public_id = ?')
      .get(shipmentPublicId) as { id: number; sell_order_id: number; status: string } | undefined;
    if (!shipment) {
      throw new ApiError(404, 'SHIPMENT_NOT_FOUND', 'Shipment not found');
    }

    const cp = this.db
      .prepare('SELECT id FROM checkpoints WHERE public_id = ?')
      .get(input.checkpointPublicId) as { id: number } | undefined;
    if (!cp) {
      throw new ApiError(404, 'CHECKPOINT_NOT_FOUND', 'Checkpoint not found');
    }

    return this.db.transaction(() => {
      const records: Array<{ receivingPublicId: string; itemPublicId: string }> = [];

      for (const entry of input.items) {
        const item = this.db
          .prepare(`
            SELECT soi.id, soi.device_id, soi.item_status
            FROM sell_order_items soi
            JOIN shipment_items si ON si.sell_order_item_id = soi.id
            WHERE soi.public_id = ? AND si.shipment_id = ?
          `)
          .get(entry.itemPublicId, shipment.id) as { id: number; device_id: number; item_status: string } | undefined;

        if (!item) {
          throw new ApiError(404, 'SHIPMENT_ITEM_NOT_FOUND', `Item ${entry.itemPublicId} not in shipment`);
        }

        const recPublicId = generatePublicId('rcv');
        this.db
          .prepare(`
            INSERT INTO device_receiving_records (
              public_id, shipment_id, sell_order_item_id, device_id,
              checkpoint_id, received_by, package_seal_intact, physical_match, notes
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          `)
          .run(
            recPublicId,
            shipment.id,
            item.id,
            item.device_id,
            cp.id,
            adminUserId,
            entry.packageSealIntact ? 1 : 0,
            entry.physicalMatch ? 1 : 0,
            entry.notes ?? null
          );

        this.db
          .prepare("UPDATE sell_order_items SET item_status = 'RECEIVED', version = version + 1, updated_by = ?, updated_at = datetime('now') WHERE id = ?")
          .run(adminUserId, item.id);

        this.db
          .prepare(`
            INSERT INTO item_status_history (sell_order_id, sell_order_item_id, from_status, to_status, changed_by, change_reason)
            VALUES (?, ?, ?, 'RECEIVED', ?, 'Received at QC checkpoint')
          `)
          .run(shipment.sell_order_id, item.id, item.item_status, adminUserId);

        records.push({ receivingPublicId: recPublicId, itemPublicId: entry.itemPublicId });
      }

      this.db
        .prepare("UPDATE shipments SET status = 'ARRIVED_AT_CHECKPOINT', delivered_at = datetime('now'), updated_by = ?, updated_at = datetime('now') WHERE id = ?")
        .run(adminUserId, shipment.id);

      this.db
        .prepare(`
          INSERT INTO shipment_tracking_events (shipment_id, event_code, event_description, recorded_by)
          VALUES (?, 'ARRIVED_AT_CHECKPOINT', 'Devices received and logged at checkpoint', ?)
        `)
        .run(shipment.id, adminUserId);

      const order = this.db
        .prepare('SELECT status FROM sell_orders WHERE id = ?')
        .get(shipment.sell_order_id) as { status: string };

      if (order.status !== 'RECEIVED_AT_CHECKPOINT') {
        this.db
          .prepare("UPDATE sell_orders SET status = 'RECEIVED_AT_CHECKPOINT', updated_by = ?, updated_at = datetime('now') WHERE id = ?")
          .run(adminUserId, shipment.sell_order_id);

        this.db
          .prepare(`
            INSERT INTO order_status_history (sell_order_id, from_status, to_status, changed_by, change_reason)
            VALUES (?, ?, 'RECEIVED_AT_CHECKPOINT', ?, 'Shipment received at QC checkpoint')
          `)
          .run(shipment.sell_order_id, order.status, adminUserId);
      }

      return { shipmentPublicId, receivedItems: records };
    })();
  }
}
