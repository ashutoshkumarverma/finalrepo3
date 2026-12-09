import { useCallback, useEffect, useState } from 'react';
import {
  Bell,
  Check,
  Download,
  Plus,
  Printer,
  RefreshCw,
  Shield,
} from 'lucide-react';
import {
  apiRequest,
  downloadAuthorizedCsv,
  formatDateTime,
  formatInrFromPaise,
} from '../lib/api.ts';
import { useAuth } from '../context/AuthContext.tsx';
import {
  Button,
  Card,
  ColumnDef,
  DataTable,
  Drawer,
  Input,
  Modal,
  Pagination,
  Select,
  StatusBadge,
  Tabs,
  Textarea,
  useToast,
} from '../components/ui.tsx';

interface StaffRow {
  adminPublicId: string;
  employeeCode: string;
  department: string;
  designation: string;
  isSuperAdmin: boolean;
  isActive: boolean;
  mobileNumber: string;
  email: string;
  accountStatus: string;
  roles: Array<{ code: string; name: string }>;
}

interface RoleRow {
  code: string;
  name: string;
  description: string;
  isSystem: boolean;
  permissions: string[];
}

interface PermissionCatalogRow {
  code: string;
  module: string;
  description: string;
}

interface SupportTicketRow {
  publicId: string;
  ticketNumber: string;
  subject: string;
  category: string;
  priority: string;
  status: string;
  createdAt: string;
  updatedAt: string;
}

interface NotificationRow {
  publicId: string;
  channel: string;
  category: string;
  title: string;
  body: string;
  isRead: number;
  createdAt: string;
}

interface SettingRow {
  settingKey: string;
  value: unknown;
  description: string | null;
  isPublic: boolean;
  updatedAt: string;
}

interface AuditLogRow {
  publicId: string;
  actorType: string;
  action: string;
  entityType: string;
  entityId: string;
  createdAt: string;
}

export function GovernancePage({
  section,
}: {
  section: 'reports' | 'notifications' | 'support' | 'staff' | 'settings';
}) {
  const { hasPermission } = useAuth();
  const { toast } = useToast();
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);

  // Reports State
  const [reportSummary, setReportSummary] = useState<{
    kpis: Record<string, number>;
    charts: { topSellingModels: Array<{ brandName: string; modelName: string; count: number; valuePaise: number }> };
  } | null>(null);

  // Notifications State
  const [notifications, setNotifications] = useState<NotificationRow[]>([]);

  // Support State
  const [tickets, setTickets] = useState<SupportTicketRow[]>([]);
  const [ticketDetail, setTicketDetail] = useState<{
    ticket: SupportTicketRow & { requesterMobile: string; requesterEmail: string | null };
    messages: Array<{ messageBody: string; isInternalNote: number; createdAt: string; senderType: string; senderLabel: string }>;
  } | null>(null);
  const [replyBody, setReplyBody] = useState('');
  const [replyInternal, setReplyInternal] = useState(false);
  const [replyStatus, setReplyStatus] = useState('IN_PROGRESS');

  // Staff & Roles State
  const [staffTab, setStaffTab] = useState<'users' | 'matrix' | 'audit'>('users');
  const [staff, setStaff] = useState<StaffRow[]>([]);
  const [roles, setRoles] = useState<RoleRow[]>([]);
  const [permCatalog, setPermCatalog] = useState<PermissionCatalogRow[]>([]);
  const [selectedRoleCode, setSelectedRoleCode] = useState('INSPECTOR');
  const [rolePermsDraft, setRolePermsDraft] = useState<Set<string>>(new Set());
  const [auditLogs, setAuditLogs] = useState<AuditLogRow[]>([]);
  const [auditPage, setAuditPage] = useState(1);
  const [auditTotal, setAuditTotal] = useState(0);
  const [auditTotalPages, setAuditTotalPages] = useState(1);

  const [createStaffModal, setCreateStaffModal] = useState(false);
  const [staffForm, setStaffForm] = useState({
    mobileNumber: '',
    email: '',
    password: '',
    employeeCode: '',
    department: 'Operations',
    designation: 'Specialist',
    roleCode: 'INSPECTOR',
  });
  const [assignRoleModal, setAssignRoleModal] = useState<StaffRow | null>(null);
  const [assignRoleCode, setAssignRoleCode] = useState('KYC_OFFICER');

  // Settings State
  const [settingsList, setSettingsList] = useState<SettingRow[]>([]);
  const [editSetting, setEditSetting] = useState<SettingRow | null>(null);
  const [settingValStr, setSettingValStr] = useState('');
  const [settingDesc, setSettingDesc] = useState('');

  const loadReports = useCallback(async () => {
    setLoading(true);
    try {
      const res = await apiRequest<typeof reportSummary>('/api/v1/admin/ops/dashboard');
      setReportSummary(res.data);
    } catch {
      // ignore
    } finally {
      setLoading(false);
    }
  }, []);

  const loadNotifications = useCallback(async () => {
    setLoading(true);
    try {
      const res = await apiRequest<NotificationRow[]>('/api/v1/notifications?page=1&limit=50');
      setNotifications(res.data);
    } finally {
      setLoading(false);
    }
  }, []);

  const loadTickets = useCallback(async () => {
    setLoading(true);
    try {
      const res = await apiRequest<SupportTicketRow[]>('/api/v1/support/tickets?page=1&limit=50');
      setTickets(res.data);
    } finally {
      setLoading(false);
    }
  }, []);

  const loadStaffAndRoles = useCallback(async () => {
    setLoading(true);
    try {
      const [sRes, rRes, pRes] = await Promise.all([
        apiRequest<StaffRow[]>('/api/v1/admin/ops/staff'),
        apiRequest<RoleRow[]>('/api/v1/admin/roles'),
        apiRequest<PermissionCatalogRow[]>('/api/v1/admin/ops/permissions'),
      ]);
      setStaff(sRes.data);
      setRoles(rRes.data);
      setPermCatalog(pRes.data);
      const current = rRes.data.find((r) => r.code === selectedRoleCode);
      if (current) {
        setRolePermsDraft(new Set(current.permissions));
      }
    } finally {
      setLoading(false);
    }
  }, [selectedRoleCode]);

  const loadAuditLogs = useCallback(async () => {
    if (!hasPermission('admin:audit')) return;
    try {
      const res = await apiRequest<AuditLogRow[]>(`/api/v1/admin/audit-logs?page=${auditPage}&limit=25`);
      setAuditLogs(res.data);
      const meta = res.meta as { total?: number; totalPages?: number } | undefined;
      setAuditTotal(meta?.total ?? res.data.length);
      setAuditTotalPages(meta?.totalPages ?? 1);
    } catch {
      // ignore
    }
  }, [auditPage, hasPermission]);

  const loadSettings = useCallback(async () => {
    setLoading(true);
    try {
      const res = await apiRequest<SettingRow[]>('/api/v1/admin/settings');
      setSettingsList(res.data);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (section === 'reports') loadReports();
    if (section === 'notifications') loadNotifications();
    if (section === 'support') loadTickets();
    if (section === 'staff') {
      loadStaffAndRoles();
      loadAuditLogs();
    }
    if (section === 'settings') loadSettings();
  }, [section, loadReports, loadNotifications, loadTickets, loadStaffAndRoles, loadAuditLogs, loadSettings]);

  // REPORTS SECTION
  if (section === 'reports') {
    const datasets: Array<{ key: 'orders' | 'sellers' | 'purchases' | 'payments' | 'inventory'; title: string; desc: string }> = [
      { key: 'orders', title: 'Sell Orders Report', desc: 'All submitted sell orders, statuses, values, and priorities' },
      { key: 'sellers', title: 'Sellers Directory Report', desc: 'Registered individual, shop, and bulk sellers with KYC & volume' },
      { key: 'purchases', title: 'Approved Purchases Register', desc: 'Purchase numbers, item counts, and procurement spend' },
      { key: 'payments', title: 'Payments & UTR Ledger', desc: 'Bank transfer modes, payment references, UTR numbers, and statuses' },
      { key: 'inventory', title: 'Procured Device Inventory', desc: 'Acquired devices, IMEIs, QC grades, and checkpoint stock' },
    ];

    return (
      <div className="space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-xl font-semibold text-slate-900">Procurement Reports & Exports</h1>
            <p className="text-xs text-slate-500">Download Excel-compatible UTF-8 CSV exports or print PDF executive summaries</p>
          </div>
          <Button variant="secondary" size="sm" onClick={() => window.print()}>
            <Printer className="h-3.5 w-3.5" />
            Print / Export PDF Summary
          </Button>
        </div>

        {reportSummary && (
          <Card title="Live Executive Procurement Snapshot">
            <div className="grid grid-cols-2 gap-4 sm:grid-cols-4 text-xs">
              <div className="rounded border border-slate-200 p-3">
                <p className="text-slate-500">Total Sellers</p>
                <p className="mt-1 font-mono text-lg font-semibold text-slate-900">{reportSummary.kpis.totalSellers}</p>
              </div>
              <div className="rounded border border-slate-200 p-3">
                <p className="text-slate-500">Completed Purchases</p>
                <p className="mt-1 font-mono text-lg font-semibold text-slate-900">{reportSummary.kpis.completedPurchases}</p>
              </div>
              <div className="rounded border border-slate-200 p-3">
                <p className="text-slate-500">Pending Payouts</p>
                <p className="mt-1 font-mono text-lg font-semibold text-slate-900">{reportSummary.kpis.pendingPayments}</p>
              </div>
              <div className="rounded border border-slate-200 p-3">
                <p className="text-slate-500">Total Spend</p>
                <p className="mt-1 font-mono text-lg font-semibold text-slate-900">
                  {formatInrFromPaise(reportSummary.kpis.totalPurchaseValuePaise)}
                </p>
              </div>
            </div>
          </Card>
        )}

        <div className="grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3 no-print">
          {datasets.map((ds) => (
            <Card key={ds.key} title={ds.title}>
              <p className="mb-4 text-xs text-slate-500">{ds.desc}</p>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => downloadAuthorizedCsv(`/api/v1/admin/ops/reports/export?dataset=${ds.key}`, `${ds.key}-export.csv`)}
              >
                <Download className="h-3.5 w-3.5" />
                Download CSV (Excel)
              </Button>
            </Card>
          ))}
        </div>
      </div>
    );
  }

  // NOTIFICATIONS SECTION
  if (section === 'notifications') {
    const handleMarkRead = async (id: string) => {
      await apiRequest(`/api/v1/notifications/${id}/read`, { method: 'POST' });
      loadNotifications();
    };

    return (
      <div className="space-y-5">
        <div className="flex items-center justify-between">
          <div>
            <h1 className="text-xl font-semibold text-slate-900">Notifications Center</h1>
            <p className="text-xs text-slate-500">Operational alerts and workflow events assigned to your admin account</p>
          </div>
          <Button variant="secondary" size="sm" onClick={loadNotifications} loading={loading}>
            <RefreshCw className="h-3.5 w-3.5" />
            Refresh
          </Button>
        </div>

        <Card>
          {notifications.length === 0 ? (
            <div className="py-10 text-center text-xs text-slate-500">No notifications recorded.</div>
          ) : (
            <div className="divide-y divide-slate-100 text-xs">
              {notifications.map((n) => (
                <div key={n.publicId} className="flex flex-wrap items-center justify-between gap-3 py-3">
                  <div>
                    <div className="flex items-center gap-2">
                      <Bell className="h-3.5 w-3.5 text-slate-400" />
                      <span className="font-semibold text-slate-900">{n.title}</span>
                      {n.isRead === 0 && <StatusBadge status="NEW" />}
                    </div>
                    <p className="mt-1 text-slate-600">{n.body}</p>
                    <p className="mt-0.5 text-slate-400">
                      {n.category} · {formatDateTime(n.createdAt)}
                    </p>
                  </div>
                  {n.isRead === 0 && (
                    <Button variant="secondary" size="sm" onClick={() => handleMarkRead(n.publicId)}>
                      <Check className="h-3.5 w-3.5" />
                      Mark Read
                    </Button>
                  )}
                </div>
              ))}
            </div>
          )}
        </Card>
      </div>
    );
  }

  // SUPPORT SECTION
  if (section === 'support') {
    const openTicket = async (tktPublicId: string) => {
      const res = await apiRequest<typeof ticketDetail>(`/api/v1/admin/ops/support/${tktPublicId}`);
      setTicketDetail(res.data);
      setReplyStatus(res.data?.ticket.status || 'IN_PROGRESS');
    };

    const handleReply = async () => {
      if (!ticketDetail || !replyBody.trim()) return;
      setSaving(true);
      try {
        await apiRequest(`/api/v1/admin/ops/support/${ticketDetail.ticket.publicId}/reply`, {
          method: 'POST',
          body: JSON.stringify({
            messageBody: replyBody.trim(),
            isInternalNote: replyInternal,
            nextStatus: replyStatus,
          }),
        });
        toast({ type: 'success', title: 'Support response recorded' });
        setReplyBody('');
        openTicket(ticketDetail.ticket.publicId);
        loadTickets();
      } catch (err) {
        toast({ type: 'error', title: 'Failed to reply', description: err instanceof Error ? err.message : 'Error' });
      } finally {
        setSaving(false);
      }
    };

    const tktCols: ColumnDef<SupportTicketRow>[] = [
      { key: 'num', header: 'Ticket #', render: (r) => <span className="font-mono text-xs font-semibold">{r.ticketNumber}</span> },
      { key: 'subj', header: 'Subject', render: (r) => <span className="font-medium text-slate-900">{r.subject}</span> },
      { key: 'cat', header: 'Category', render: (r) => <span className="text-xs">{r.category}</span> },
      { key: 'prio', header: 'Priority', render: (r) => <StatusBadge status={r.priority} /> },
      { key: 'status', header: 'Status', render: (r) => <StatusBadge status={r.status} /> },
      { key: 'upd', header: 'Updated', render: (r) => <span className="text-xs text-slate-500">{formatDateTime(r.updatedAt)}</span> },
    ];

    return (
      <div className="space-y-5">
        <div className="flex items-center justify-between">
          <div>
            <h1 className="text-xl font-semibold text-slate-900">Seller Support Desk</h1>
            <p className="text-xs text-slate-500">Resolve order, inspection, KYC, and payout support tickets</p>
          </div>
          <Button variant="secondary" size="sm" onClick={loadTickets} loading={loading}>
            <RefreshCw className="h-3.5 w-3.5" />
            Refresh
          </Button>
        </div>

        <Card className="overflow-hidden p-0!">
          <DataTable
            columns={tktCols}
            data={tickets}
            loading={loading}
            rowKey={(r) => r.publicId}
            onRowClick={(r) => openTicket(r.publicId)}
            emptyTitle="No support tickets open"
            emptyDescription="Seller inquiries will appear here."
          />
        </Card>

        <Drawer
          open={Boolean(ticketDetail)}
          onClose={() => setTicketDetail(null)}
          title={ticketDetail ? `${ticketDetail.ticket.ticketNumber}: ${ticketDetail.ticket.subject}` : 'Ticket'}
          subtitle={ticketDetail ? `${ticketDetail.ticket.requesterMobile} · ${ticketDetail.ticket.category}` : undefined}
        >
          {ticketDetail && (
            <div className="space-y-5 text-xs">
              <div className="flex items-center gap-2">
                <StatusBadge status={ticketDetail.ticket.status} />
                <StatusBadge status={ticketDetail.ticket.priority} />
              </div>

              <div className="space-y-2.5">
                {ticketDetail.messages.map((m, idx) => (
                  <div
                    key={idx}
                    className={`rounded border p-3 ${
                      m.isInternalNote ? 'border-amber-200 bg-amber-50' : 'border-slate-200 bg-white'
                    }`}
                  >
                    <div className="flex items-center justify-between text-slate-500">
                      <span className="font-semibold text-slate-800">
                        {m.senderLabel} ({m.senderType}) {m.isInternalNote ? '· INTERNAL NOTE' : ''}
                      </span>
                      <span>{formatDateTime(m.createdAt)}</span>
                    </div>
                    <p className="mt-1 text-slate-700">{m.messageBody}</p>
                  </div>
                ))}
              </div>

              {hasPermission('support:manage') && (
                <div className="space-y-3 border-t border-slate-200 pt-4">
                  <Textarea label="Reply / Internal Note" rows={3} value={replyBody} onChange={(e) => setReplyBody(e.target.value)} />
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <Select
                      label="Update Ticket Status"
                      value={replyStatus}
                      onChange={(e) => setReplyStatus(e.target.value)}
                      options={[
                        { value: 'OPEN', label: 'OPEN' },
                        { value: 'IN_PROGRESS', label: 'IN PROGRESS' },
                        { value: 'WAITING_SELLER', label: 'WAITING SELLER' },
                        { value: 'RESOLVED', label: 'RESOLVED' },
                        { value: 'CLOSED', label: 'CLOSED' },
                      ]}
                    />
                    <div className="flex items-end pb-2">
                      <label className="flex items-center gap-2 font-medium text-slate-700 cursor-pointer">
                        <input type="checkbox" checked={replyInternal} onChange={(e) => setReplyInternal(e.target.checked)} />
                        Internal Staff Note Only
                      </label>
                    </div>
                  </div>
                  <Button onClick={handleReply} loading={saving}>Send Response</Button>
                </div>
              )}
            </div>
          )}
        </Drawer>
      </div>
    );
  }

  // STAFF & PERMISSIONS SECTION
  if (section === 'staff') {
    const handleCreateStaff = async () => {
      setSaving(true);
      try {
        await apiRequest('/api/v1/admin/users', {
          method: 'POST',
          body: JSON.stringify({
            mobileNumber: staffForm.mobileNumber,
            email: staffForm.email,
            password: staffForm.password,
            employeeCode: staffForm.employeeCode,
            department: staffForm.department,
            designation: staffForm.designation,
            roleCodes: [staffForm.roleCode],
          }),
        });
        toast({ type: 'success', title: 'Admin staff member created' });
        setCreateStaffModal(false);
        setStaffForm({ mobileNumber: '', email: '', password: '', employeeCode: '', department: 'Operations', designation: 'Specialist', roleCode: 'INSPECTOR' });
        loadStaffAndRoles();
      } catch (err) {
        toast({ type: 'error', title: 'Failed to create staff', description: err instanceof Error ? err.message : 'Error' });
      } finally {
        setSaving(false);
      }
    };

    const handleAssignRole = async () => {
      if (!assignRoleModal) return;
      setSaving(true);
      try {
        await apiRequest(`/api/v1/admin/users/${assignRoleModal.adminPublicId}/roles/${assignRoleCode}`, {
          method: 'POST',
        });
        toast({ type: 'success', title: `Assigned ${assignRoleCode} role` });
        setAssignRoleModal(null);
        loadStaffAndRoles();
      } catch (err) {
        toast({ type: 'error', title: 'Assignment failed', description: err instanceof Error ? err.message : 'Error' });
      } finally {
        setSaving(false);
      }
    };

    const handleSaveRoleMatrix = async () => {
      setSaving(true);
      try {
        await apiRequest(`/api/v1/admin/ops/roles/${selectedRoleCode}/permissions`, {
          method: 'PUT',
          body: JSON.stringify({ permissionCodes: Array.from(rolePermsDraft) }),
        });
        toast({ type: 'success', title: `Permissions updated for ${selectedRoleCode}` });
        loadStaffAndRoles();
      } catch (err) {
        toast({ type: 'error', title: 'Matrix update failed', description: err instanceof Error ? err.message : 'Error' });
      } finally {
        setSaving(false);
      }
    };

    const staffCols: ColumnDef<StaffRow>[] = [
      { key: 'code', header: 'Employee Code', render: (r) => <span className="font-mono text-xs font-semibold">{r.employeeCode}</span> },
      { key: 'email', header: 'Email & Mobile', render: (r) => <div className="text-xs"><p className="font-medium text-slate-900">{r.email}</p><p className="font-mono text-slate-500">{r.mobileNumber}</p></div> },
      { key: 'dept', header: 'Department', render: (r) => <span className="text-xs">{r.department} · {r.designation}</span> },
      { key: 'roles', header: 'Assigned Roles', render: (r) => <div className="flex flex-wrap gap-1">{r.roles.map((rl) => <StatusBadge key={rl.code} status={rl.code} />)}</div> },
      { key: 'status', header: 'Status', render: (r) => <StatusBadge status={r.accountStatus} /> },
      {
        key: 'actions',
        header: 'Actions',
        render: (r) => (
          <Button variant="secondary" size="sm" onClick={() => setAssignRoleModal(r)}>
            Assign Role
          </Button>
        ),
      },
    ];

    const auditCols: ColumnDef<AuditLogRow>[] = [
      { key: 'action', header: 'Action', render: (r) => <span className="font-mono text-xs font-semibold">{r.action}</span> },
      { key: 'actor', header: 'Actor Type', render: (r) => <StatusBadge status={r.actorType} /> },
      { key: 'entity', header: 'Entity', render: (r) => <span className="font-mono text-xs">{r.entityType} · {r.entityId}</span> },
      { key: 'time', header: 'Timestamp', render: (r) => <span className="text-xs text-slate-500">{formatDateTime(r.createdAt)}</span> },
    ];

    return (
      <div className="space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-xl font-semibold text-slate-900">Staff, Roles & RBAC Governance</h1>
            <p className="text-xs text-slate-500">Provision internal operators, enforce least-privilege RBAC matrices, and inspect audit trails</p>
          </div>
          <Button size="sm" onClick={() => setCreateStaffModal(true)}>
            <Plus className="h-3.5 w-3.5" />
            Create Staff User
          </Button>
        </div>

        <Tabs
          active={staffTab}
          onChange={(t) => setStaffTab(t as typeof staffTab)}
          tabs={[
            { id: 'users', label: 'Admin Staff Users', count: staff.length },
            { id: 'matrix', label: 'Role Permissions Matrix', count: roles.length },
            ...(hasPermission('admin:audit') ? [{ id: 'audit', label: 'Immutable Audit Logs', count: auditTotal }] : []),
          ]}
        />

        {staffTab === 'users' && (
          <Card className="overflow-hidden p-0!">
            <DataTable columns={staffCols} data={staff} loading={loading} rowKey={(r) => r.adminPublicId} />
          </Card>
        )}

        {staffTab === 'matrix' && (
          <Card
            title="Role Permissions Matrix"
            subtitle="Select a role to view and configure granular backend permission enforcement"
            actions={
              <div className="flex items-center gap-2">
                <select
                  value={selectedRoleCode}
                  onChange={(e) => {
                    const code = e.target.value;
                    setSelectedRoleCode(code);
                    const found = roles.find((r) => r.code === code);
                    setRolePermsDraft(new Set(found?.permissions || []));
                  }}
                  className="rounded-md border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium"
                >
                  {roles.map((r) => (
                    <option key={r.code} value={r.code}>{r.name} ({r.code})</option>
                  ))}
                </select>
                {selectedRoleCode !== 'SUPER_ADMIN' && (
                  <Button size="sm" onClick={handleSaveRoleMatrix} loading={saving}>
                    <Shield className="h-3.5 w-3.5" />
                    Save Role Matrix
                  </Button>
                )}
              </div>
            }
          >
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3 text-xs">
              {permCatalog.map((p) => {
                const checked = selectedRoleCode === 'SUPER_ADMIN' || rolePermsDraft.has(p.code);
                return (
                  <label
                    key={p.code}
                    className={`flex items-start gap-2.5 rounded border p-3 cursor-pointer ${
                      checked ? 'border-blue-200 bg-blue-50/40' : 'border-slate-200 bg-white'
                    }`}
                  >
                    <input
                      type="checkbox"
                      disabled={selectedRoleCode === 'SUPER_ADMIN'}
                      checked={checked}
                      onChange={() =>
                        setRolePermsDraft((prev) => {
                          const next = new Set(prev);
                          if (next.has(p.code)) next.delete(p.code);
                          else next.add(p.code);
                          return next;
                        })
                      }
                      className="mt-0.5 h-4 w-4 rounded border-slate-300 text-blue-700"
                    />
                    <div>
                      <p className="font-mono font-semibold text-slate-900">{p.code}</p>
                      <p className="text-slate-500">{p.description}</p>
                    </div>
                  </label>
                );
              })}
            </div>
          </Card>
        )}

        {staffTab === 'audit' && (
          <Card className="overflow-hidden p-0!">
            <DataTable columns={auditCols} data={auditLogs} rowKey={(r) => r.publicId} />
            <Pagination page={auditPage} totalPages={auditTotalPages} total={auditTotal} limit={25} onPageChange={setAuditPage} />
          </Card>
        )}

        <Modal open={createStaffModal} onClose={() => setCreateStaffModal(false)} title="Provision Admin Staff Account">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Input label="Employee Code" placeholder="EMP-FIN-02" value={staffForm.employeeCode} onChange={(e) => setStaffForm((f) => ({ ...f, employeeCode: e.target.value }))} />
            <Input label="Mobile Number" placeholder="+919800001111" value={staffForm.mobileNumber} onChange={(e) => setStaffForm((f) => ({ ...f, mobileNumber: e.target.value }))} />
            <Input label="Email" type="email" value={staffForm.email} onChange={(e) => setStaffForm((f) => ({ ...f, email: e.target.value }))} />
            <Input label="Password (min 10 chars)" type="password" value={staffForm.password} onChange={(e) => setStaffForm((f) => ({ ...f, password: e.target.value }))} />
            <Input label="Department" value={staffForm.department} onChange={(e) => setStaffForm((f) => ({ ...f, department: e.target.value }))} />
            <Input label="Designation" value={staffForm.designation} onChange={(e) => setStaffForm((f) => ({ ...f, designation: e.target.value }))} />
            <div className="sm:col-span-2">
              <Select
                label="Initial Role"
                value={staffForm.roleCode}
                onChange={(e) => setStaffForm((f) => ({ ...f, roleCode: e.target.value }))}
                options={roles.map((r) => ({ value: r.code, label: `${r.name} (${r.code})` }))}
              />
            </div>
          </div>
          <div className="mt-4 flex justify-end gap-2">
            <Button variant="secondary" onClick={() => setCreateStaffModal(false)}>Cancel</Button>
            <Button onClick={handleCreateStaff} loading={saving}>Create Staff Account</Button>
          </div>
        </Modal>

        <Modal open={Boolean(assignRoleModal)} onClose={() => setAssignRoleModal(null)} title="Assign Role to Staff" subtitle={assignRoleModal?.employeeCode}>
          <div className="space-y-3">
            <Select
              label="Role"
              value={assignRoleCode}
              onChange={(e) => setAssignRoleCode(e.target.value)}
              options={roles.map((r) => ({ value: r.code, label: `${r.name} (${r.code})` }))}
            />
            <div className="flex justify-end gap-2">
              <Button variant="secondary" onClick={() => setAssignRoleModal(null)}>Cancel</Button>
              <Button onClick={handleAssignRole} loading={saving}>Assign Role</Button>
            </div>
          </div>
        </Modal>
      </div>
    );
  }

  // SYSTEM SETTINGS SECTION
  const handleSaveSetting = async () => {
    if (!editSetting) return;
    setSaving(true);
    try {
      let parsed: unknown = settingValStr;
      try {
        parsed = JSON.parse(settingValStr);
      } catch {
        parsed = settingValStr;
      }
      await apiRequest(`/api/v1/admin/settings/${encodeURIComponent(editSetting.settingKey)}`, {
        method: 'PUT',
        body: JSON.stringify({ value: parsed, description: settingDesc || undefined }),
      });
      toast({ type: 'success', title: `Setting ${editSetting.settingKey} saved` });
      setEditSetting(null);
      loadSettings();
    } catch (err) {
      toast({ type: 'error', title: 'Update failed', description: err instanceof Error ? err.message : 'Error' });
    } finally {
      setSaving(false);
    }
  };

  const settingCols: ColumnDef<SettingRow>[] = [
    { key: 'key', header: 'Setting Key', render: (r) => <span className="font-mono text-xs font-semibold">{r.settingKey}</span> },
    { key: 'val', header: 'Configured Value', render: (r) => <code className="rounded bg-slate-100 px-2 py-0.5 font-mono text-xs">{JSON.stringify(r.value)}</code> },
    { key: 'desc', header: 'Description', render: (r) => <span className="text-xs text-slate-600">{r.description || '—'}</span> },
    { key: 'upd', header: 'Updated', render: (r) => <span className="text-xs text-slate-500">{formatDateTime(r.updatedAt)}</span> },
    {
      key: 'actions',
      header: 'Actions',
      render: (r) => (
        <Button
          variant="secondary"
          size="sm"
          onClick={() => {
            setEditSetting(r);
            setSettingValStr(JSON.stringify(r.value));
            setSettingDesc(r.description || '');
          }}
        >
          Configure
        </Button>
      ),
    },
  ];

  return (
    <div className="space-y-5">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-xl font-semibold text-slate-900">Configurable Business Rules & Settings</h1>
          <p className="text-xs text-slate-500">Adjust mandatory QC checks, bulk order thresholds, KYC gates, and quote expiry windows</p>
        </div>
        <Button variant="secondary" size="sm" onClick={loadSettings} loading={loading}>
          <RefreshCw className="h-3.5 w-3.5" />
          Refresh
        </Button>
      </div>

      <Card className="overflow-hidden p-0!">
        <DataTable columns={settingCols} data={settingsList} loading={loading} rowKey={(r) => r.settingKey} />
      </Card>

      <Modal open={Boolean(editSetting)} onClose={() => setEditSetting(null)} title="Update System Setting" subtitle={editSetting?.settingKey}>
        <div className="space-y-3">
          <Input label="JSON / Primitive Value" value={settingValStr} onChange={(e) => setSettingValStr(e.target.value)} hint='Examples: true, false, 72, "INR"' />
          <Input label="Description" value={settingDesc} onChange={(e) => setSettingDesc(e.target.value)} />
          <div className="flex justify-end gap-2">
            <Button variant="secondary" onClick={() => setEditSetting(null)}>Cancel</Button>
            <Button onClick={handleSaveSetting} loading={saving}>Save Rule</Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
