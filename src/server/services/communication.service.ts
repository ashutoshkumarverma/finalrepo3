import type { AppDatabase } from '../db/database.ts';
import { generateImmutableRef, generatePublicId } from '../utils/crypto.ts';
import { ApiError } from '../utils/http.ts';

export class CommunicationService {
  private readonly db: AppDatabase;

  constructor(db: AppDatabase) {
    this.db = db;
  }

  sendNotification(input: {
    userId: number;
    channel?: 'IN_APP' | 'SMS' | 'EMAIL' | 'PUSH';
    category: string;
    title: string;
    body: string;
    referenceType?: string;
    referenceId?: string;
  }) {
    const publicId = generatePublicId('ntf');
    this.db
      .prepare(`
        INSERT INTO notifications (
          public_id, user_id, channel, category, title, body, reference_type, reference_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        publicId,
        input.userId,
        input.channel || 'IN_APP',
        input.category,
        input.title,
        input.body,
        input.referenceType ?? null,
        input.referenceId ?? null
      );
    return { publicId };
  }

  listNotifications(userId: number, pagination: { limit: number; offset: number }) {
    const countRow = this.db
      .prepare('SELECT COUNT(*) as cnt FROM notifications WHERE user_id = ?')
      .get(userId) as { cnt: number };

    const items = this.db
      .prepare(`
        SELECT public_id AS publicId, channel, category, title, body,
               reference_type AS referenceType, reference_id AS referenceId,
               is_read AS isRead, read_at AS readAt, created_at AS createdAt
        FROM notifications
        WHERE user_id = ?
        ORDER BY id DESC
        LIMIT ? OFFSET ?
      `)
      .all(userId, pagination.limit, pagination.offset);

    return { items, total: countRow.cnt };
  }

  markNotificationRead(userId: number, notificationPublicId: string) {
    const res = this.db
      .prepare("UPDATE notifications SET is_read = 1, read_at = datetime('now') WHERE public_id = ? AND user_id = ?")
      .run(notificationPublicId, userId);
    if (res.changes === 0) {
      throw new ApiError(404, 'NOTIFICATION_NOT_FOUND', 'Notification not found');
    }
    return { publicId: notificationPublicId, isRead: true };
  }

  createSupportTicket(
    userId: number,
    sellerId: number | undefined,
    input: {
      subject: string;
      category: 'ORDER' | 'INSPECTION' | 'PAYMENT' | 'KYC' | 'LOGISTICS' | 'ACCOUNT' | 'OTHER';
      priority?: 'LOW' | 'MEDIUM' | 'HIGH' | 'URGENT';
      orderPublicId?: string;
      message: string;
    }
  ) {
    let sellOrderId: number | null = null;
    if (input.orderPublicId) {
      const order = this.db
        .prepare('SELECT id FROM sell_orders WHERE public_id = ?')
        .get(input.orderPublicId) as { id: number } | undefined;
      if (!order) throw new ApiError(404, 'ORDER_NOT_FOUND', 'Order not found');
      sellOrderId = order.id;
    }

    const ticketPublicId = generatePublicId('tkt');
    const ticketNumber = generateImmutableRef('TKT');

    this.db.transaction(() => {
      const res = this.db
        .prepare(`
          INSERT INTO support_tickets (
            public_id, ticket_number, user_id, seller_id, sell_order_id,
            subject, category, priority, status
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'OPEN')
        `)
        .run(
          ticketPublicId,
          ticketNumber,
          userId,
          sellerId ?? null,
          sellOrderId,
          input.subject,
          input.category,
          input.priority || 'MEDIUM'
        );

      this.db
        .prepare(`
          INSERT INTO support_messages (ticket_id, sender_user_id, message_body, is_internal_note)
          VALUES (?, ?, ?, 0)
        `)
        .run(Number(res.lastInsertRowid), userId, input.message);
    })();

    return { publicId: ticketPublicId, ticketNumber, status: 'OPEN' };
  }

  listSupportTickets(userId: number | undefined, pagination: { limit: number; offset: number }) {
    const where = userId !== undefined ? 'WHERE user_id = ?' : '';
    const params = userId !== undefined ? [userId] : [];
    const countRow = this.db
      .prepare(`SELECT COUNT(*) as cnt FROM support_tickets ${where}`)
      .get(...params) as { cnt: number };

    const items = this.db
      .prepare(`
        SELECT public_id AS publicId, ticket_number AS ticketNumber, subject,
               category, priority, status, created_at AS createdAt, updated_at AS updatedAt
        FROM support_tickets
        ${where}
        ORDER BY id DESC
        LIMIT ? OFFSET ?
      `)
      .all(...params, pagination.limit, pagination.offset);

    return { items, total: countRow.cnt };
  }
}
