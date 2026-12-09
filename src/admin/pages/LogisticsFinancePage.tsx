import { useCallback, useEffect, useState } from 'react';
import {
  BadgeIndianRupee,
  CheckCircle2,
  Download,
  FileText,
  MapPin,
  PackageCheck,
  Plus,
  RefreshCw,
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
  Input,
  Modal,
  Pagination,
  Select,
  StatusBadge,
  Tabs,
  Textarea,
  useToast,
} from '../components/ui.tsx';

interface CheckpointRow {
  publicId: string;
  code: string;
  name: string;
  addressLine1: string;
  city: string;
  state: string;
  pincode: string;
  phone: string;
  capacityPerDay: number;
}

interface ShipmentRow {
  publicId: string;
  shipmentNumber: string;
  orderPublicId: string;
  orderNumber: string;
  sellerName: string;
  shipmentMode: string;
  awbNumber: string | null;
  trackingUrl: string | null;
  status: string;
  checkpointPublicId: string | null;
  checkpointName: string | null;
  courierName: string | null;
  dispatchedAt: string | null;
  deliveredAt: string | null;
  itemPublicIdsCsv: string | null;
}

interface PurchaseRow {
  publicId: string;
  purchaseNumber: string;
  orderPublicId: string;
  orderNumber: string;
  orderDeclaredDevices: number;
  sellerPublicId: string;
  sellerName: string;
  totalItems: number;
  totalAmountPaise: number;
  status: string;
  approvedAt: string;
  completedAt: string | null;
}

interface ReadyPurchaseRow {
  orderPublicId: string;
  orderNumber: string;
  sellerPublicId: string;
  sellerName: string;
  sellerKycStatus: string;
  readyItemsCount: number;
  totalReadyAmountPaise: number;
}

interface PaymentRow {
  publicId: string;
  paymentReference: string;
  purchasePublicId: string;
  purchaseNumber: string;
  sellerPublicId: string;
  sellerName: string;
  paymentMode: string;
  amountPaise: number;
  status: string;
  failureReason: string | null;
  paidAt: string | null;
  createdAt: string;
  bankAccountMasked: string | null;
  ifscCode: string | null;
  utrNumber: string | null;
  allocationCount: number;
}

interface PaymentQueueRow {
  purchasePublicId: string;
  purchaseNumber: string;
  sellerPublicId: string;
  sellerName: string;
  totalItems: number;
  totalAmountPaise: number;
  paidSoFarPaise?: number;
  remainingBalancePaise?: number;
  purchaseStatus: string;
  primaryBankPublicId: string | null;
  primaryBankMasked: string | null;
}

interface DocumentRow {
  publicId: string;
  documentNumber: string;
  documentType: string;
  status: string;
  contentHash: string;
  generatedAt: string;
  sellerPublicId: string;
  sellerName: string;
  orderNumber: string | null;
  purchaseNumber: string | null;
  signatureCount: number;
}

interface TemplateRow {
  publicId: string;
  templateCode: string;
  title: string;
  category: string;
  version: number;
}

export function LogisticsFinancePage({
  section,
  onOpenOrder,
  onOpenSeller,
}: {
  section: 'checkpoints' | 'shipments' | 'purchases' | 'payments' | 'documents';
  onOpenOrder: (orderPublicId: string) => void;
  onOpenSeller: (sellerPublicId: string) => void;
}) {
  const { hasPermission } = useAuth();
  const { toast } = useToast();

  // Checkpoints State
  const [checkpoints, setCheckpoints] = useState<CheckpointRow[]>([]);
  const [couriers, setCouriers] = useState<Array<{ publicId: string; name: string; code: string }>>([]);
  const [pincodeFilter, setPincodeFilter] = useState('');
  const [cpModal, setCpModal] = useState(false);
  const [cpForm, setCpForm] = useState({
    code: '',
    name: '',
    addressLine1: '',
    city: '',
    state: '',
    pincode: '',
    phone: '',
    capacityPerDay: '100',
  });
  const [svcModal, setSvcModal] = useState<CheckpointRow | null>(null);
  const [svcForm, setSvcForm] = useState({
    pincode: '',
    city: '',
    state: '',
    pickupSupported: true,
    dropSupported: true,
    slaDays: '2',
  });

  // Shipments State
  const [shipments, setShipments] = useState<ShipmentRow[]>([]);
  const [shipStatus, setShipStatus] = useState('');
  const [shipPage, setShipPage] = useState(1);
  const [shipTotal, setShipTotal] = useState(0);
  const [shipTotalPages, setShipTotalPages] = useState(1);
  const [receiveModal, setReceiveModal] = useState<ShipmentRow | null>(null);
  const [receiveCpId, setReceiveCpId] = useState('');
  const [receiveNotes, setReceiveNotes] = useState('');

  // Purchases State
  const [purTab, setPurTab] = useState<'READY' | 'ALL' | 'PARTIAL' | 'PAID'>('READY');
  const [purchases, setPurchases] = useState<PurchaseRow[]>([]);
  const [readyPurchases, setReadyPurchases] = useState<ReadyPurchaseRow[]>([]);
  const [purPage, setPurPage] = useState(1);
  const [purTotal, setPurTotal] = useState(0);
  const [purTotalPages, setPurTotalPages] = useState(1);

  // Payments State
  const [payTab, setPayTab] = useState<'QUEUE' | 'ALL' | 'COMPLETED' | 'FAILED'>('QUEUE');
  const [payments, setPayments] = useState<PaymentRow[]>([]);
  const [paymentQueue, setPaymentQueue] = useState<PaymentQueueRow[]>([]);
  const [payPage, setPayPage] = useState(1);
  const [payTotal, setPayTotal] = useState(0);
  const [payTotalPages, setPayTotalPages] = useState(1);
  const [selectedQueueIds, setSelectedQueueIds] = useState<Set<string>>(new Set());
  const [bulkPayModal, setBulkPayModal] = useState(false);
  const [bulkPayMode, setBulkPayMode] = useState<'IMPS' | 'NEFT' | 'RTGS' | 'UPI'>('IMPS');
  const [bulkPrefix, setBulkPrefix] = useState(`BATCH-${new Date().toISOString().slice(0, 10)}`);
  const [singlePayModal, setSinglePayModal] = useState<PaymentQueueRow | null>(null);
  const [singlePayForm, setSinglePayForm] = useState({
    paymentMode: 'IMPS' as 'IMPS' | 'NEFT' | 'RTGS' | 'UPI' | 'CASH_AT_CHECKPOINT',
    utrNumber: '',
    markCompleted: true,
  });
  const [payStatusModal, setPayStatusModal] = useState<PaymentRow | null>(null);
  const [payStatusForm, setPayStatusForm] = useState({
    status: 'COMPLETED' as 'COMPLETED' | 'FAILED',
    utrNumber: '',
    failureReason: '',
  });

  // Documents State
  const [docs, setDocs] = useState<DocumentRow[]>([]);
  const [templates, setTemplates] = useState<TemplateRow[]>([]);
  const [docPage, setDocPage] = useState(1);
  const [docTotal, setDocTotal] = useState(0);
  const [docTotalPages, setDocTotalPages] = useState(1);
  const [genDocModal, setGenDocModal] = useState(false);
  const [genDocForm, setGenDocForm] = useState({
    templateCode: '',
    sellerPublicId: '',
    orderPublicId: '',
    purchasePublicId: '',
    amountInr: '',
    remarks: '',
  });
  const [generatedPreview, setGeneratedPreview] = useState<string | null>(null);
  const [signDocModal, setSignDocModal] = useState<DocumentRow | null>(null);
  const [signForm, setSignForm] = useState({
    signatureMethod: 'ADMIN_DIGITAL_SIGN' as 'ADMIN_DIGITAL_SIGN' | 'OTP_E_SIGN',
    signatureReference: `ADMIN-SIGN-${Date.now()}`,
    consentText: 'Authorized procurement officer digital execution and verification.',
  });

  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);

  const loadCheckpoints = useCallback(async () => {
    setLoading(true);
    try {
      const qs = pincodeFilter.trim() ? `?pincode=${encodeURIComponent(pincodeFilter.trim())}` : '';
      const [cpRes, curRes] = await Promise.all([
        apiRequest<CheckpointRow[]>(`/api/v1/checkpoints${qs}`),
        apiRequest<Array<{ publicId: string; name: string; code: string }>>('/api/v1/checkpoints/couriers'),
      ]);
      setCheckpoints(cpRes.data);
      setCouriers(curRes.data);
    } catch (err) {
      toast({ type: 'error', title: 'Failed to load checkpoints', description: err instanceof Error ? err.message : 'Error' });
    } finally {
      setLoading(false);
    }
  }, [pincodeFilter, toast]);

  const loadShipments = useCallback(async () => {
    setLoading(true);
    try {
      const qs = new URLSearchParams({ page: String(shipPage), limit: '20' });
      if (shipStatus) qs.set('status', shipStatus);
      const [shipRes, cpRes] = await Promise.all([
        apiRequest<ShipmentRow[]>(`/api/v1/admin/ops/shipments?${qs.toString()}`),
        apiRequest<CheckpointRow[]>('/api/v1/checkpoints'),
      ]);
      setShipments(shipRes.data);
      setCheckpoints(cpRes.data);
      const meta = shipRes.meta as { total?: number; totalPages?: number } | undefined;
      setShipTotal(meta?.total ?? shipRes.data.length);
      setShipTotalPages(meta?.totalPages ?? 1);
    } catch (err) {
      toast({ type: 'error', title: 'Failed to load shipments', description: err instanceof Error ? err.message : 'Error' });
    } finally {
      setLoading(false);
    }
  }, [shipPage, shipStatus, toast]);

  const loadPurchases = useCallback(async () => {
    setLoading(true);
    try {
      const filterParam = purTab === 'READY' ? 'ALL' : purTab;
      const qs = new URLSearchParams({ page: String(purPage), limit: '20', filter: filterParam });
      const res = await apiRequest<PurchaseRow[]>(`/api/v1/admin/ops/purchases?${qs.toString()}`);
      setPurchases(res.data);
      const meta = res.meta as {
        total?: number;
        totalPages?: number;
        readyForApproval?: ReadyPurchaseRow[];
      };
      setPurTotal(meta?.total ?? res.data.length);
      setPurTotalPages(meta?.totalPages ?? 1);
      setReadyPurchases(meta?.readyForApproval ?? []);
    } catch (err) {
      toast({ type: 'error', title: 'Failed to load purchases', description: err instanceof Error ? err.message : 'Error' });
    } finally {
      setLoading(false);
    }
  }, [purPage, purTab, toast]);

  const loadPayments = useCallback(async () => {
    setLoading(true);
    try {
      const statusParam = payTab === 'QUEUE' ? 'ALL' : payTab;
      const qs = new URLSearchParams({ page: String(payPage), limit: '20', status: statusParam });
      const res = await apiRequest<PaymentRow[]>(`/api/v1/admin/ops/payments?${qs.toString()}`);
      setPayments(res.data);
      const meta = res.meta as {
        total?: number;
        totalPages?: number;
        paymentQueue?: PaymentQueueRow[];
      };
      setPayTotal(meta?.total ?? res.data.length);
      setPayTotalPages(meta?.totalPages ?? 1);
      setPaymentQueue(meta?.paymentQueue ?? []);
    } catch (err) {
      toast({ type: 'error', title: 'Failed to load payments', description: err instanceof Error ? err.message : 'Error' });
    } finally {
      setLoading(false);
    }
  }, [payPage, payTab, toast]);

  const loadDocuments = useCallback(async () => {
    setLoading(true);
    try {
      const res = await apiRequest<DocumentRow[]>(`/api/v1/admin/ops/documents?page=${docPage}&limit=20`);
      setDocs(res.data);
      const meta = res.meta as { total?: number; totalPages?: number; templates?: TemplateRow[] };
      setDocTotal(meta?.total ?? res.data.length);
      setDocTotalPages(meta?.totalPages ?? 1);
      setTemplates(meta?.templates ?? []);
      if (meta?.templates?.[0] && !genDocForm.templateCode) {
        setGenDocForm((f) => ({ ...f, templateCode: meta.templates![0].templateCode }));
      }
    } catch (err) {
      toast({ type: 'error', title: 'Failed to load documents', description: err instanceof Error ? err.message : 'Error' });
    } finally {
      setLoading(false);
    }
  }, [docPage, genDocForm.templateCode, toast]);

  useEffect(() => {
    if (section === 'checkpoints') loadCheckpoints();
    if (section === 'shipments') loadShipments();
    if (section === 'purchases') loadPurchases();
    if (section === 'payments') loadPayments();
    if (section === 'documents') loadDocuments();
  }, [section, loadCheckpoints, loadShipments, loadPurchases, loadPayments, loadDocuments]);

  // Actions
  const handleCreateCheckpoint = async () => {
    setSaving(true);
    try {
      await apiRequest('/api/v1/admin/ops/checkpoints', {
        method: 'POST',
        body: JSON.stringify({ ...cpForm, capacityPerDay: Number(cpForm.capacityPerDay || 100) }),
      });
      toast({ type: 'success', title: 'Checkpoint hub created' });
      setCpModal(false);
      setCpForm({ code: '', name: '', addressLine1: '', city: '', state: '', pincode: '', phone: '', capacityPerDay: '100' });
      loadCheckpoints();
    } catch (err) {
      toast({ type: 'error', title: 'Failed to create checkpoint', description: err instanceof Error ? err.message : 'Error' });
    } finally {
      setSaving(false);
    }
  };

  const handleAddServiceability = async () => {
    if (!svcModal) return;
    setSaving(true);
    try {
      await apiRequest(`/api/v1/admin/ops/checkpoints/${svcModal.publicId}/serviceability`, {
        method: 'POST',
        body: JSON.stringify({ ...svcForm, slaDays: Number(svcForm.slaDays || 2) }),
      });
      toast({ type: 'success', title: `Pincode ${svcForm.pincode} mapped to ${svcModal.name}` });
      setSvcModal(null);
    } catch (err) {
      toast({ type: 'error', title: 'Failed to add serviceability', description: err instanceof Error ? err.message : 'Error' });
    } finally {
      setSaving(false);
    }
  };

  const handleReceiveShipment = async () => {
    if (!receiveModal) return;
    const itemIds = (receiveModal.itemPublicIdsCsv || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (!receiveCpId || itemIds.length === 0) {
      toast({ type: 'warning', title: 'Select checkpoint and verify shipment has items' });
      return;
    }
    setSaving(true);
    try {
      await apiRequest(`/api/v1/shipments/${receiveModal.publicId}/receive`, {
        method: 'POST',
        body: JSON.stringify({
          checkpointPublicId: receiveCpId,
          items: itemIds.map((id) => ({
            itemPublicId: id,
            packageSealIntact: true,
            physicalMatch: true,
            notes: receiveNotes.trim() || undefined,
          })),
        }),
      });
      toast({ type: 'success', title: 'Shipment received & logged at checkpoint' });
      setReceiveModal(null);
      setReceiveNotes('');
      loadShipments();
    } catch (err) {
      toast({ type: 'error', title: 'Receiving failed', description: err instanceof Error ? err.message : 'Error' });
    } finally {
      setSaving(false);
    }
  };

  const handleApprovePurchase = async (orderPublicId: string) => {
    try {
      await apiRequest('/api/v1/purchases/approve', {
        method: 'POST',
        body: JSON.stringify({ orderPublicId }),
      });
      toast({ type: 'success', title: 'Purchase approved & ready for payout' });
      loadPurchases();
    } catch (err) {
      toast({ type: 'error', title: 'Approval failed', description: err instanceof Error ? err.message : 'Precondition error' });
    }
  };

  const handleSinglePayment = async () => {
    if (!singlePayModal) return;
    setSaving(true);
    try {
      await apiRequest('/api/v1/payments', {
        method: 'POST',
        body: JSON.stringify({
          purchasePublicId: singlePayModal.purchasePublicId,
          bankAccountPublicId: singlePayModal.primaryBankPublicId || undefined,
          paymentMode: singlePayForm.paymentMode,
          amountPaise: singlePayModal.remainingBalancePaise ?? singlePayModal.totalAmountPaise,
          utrNumber: singlePayForm.utrNumber.trim() || undefined,
          markCompleted: singlePayForm.markCompleted,
        }),
      });
      toast({ type: 'success', title: 'Payment recorded & purchase ledger updated' });
      setSinglePayModal(null);
      loadPayments();
    } catch (err) {
      toast({ type: 'error', title: 'Payment failed', description: err instanceof Error ? err.message : 'Error' });
    } finally {
      setSaving(false);
    }
  };

  const handleBulkPayments = async () => {
    if (selectedQueueIds.size === 0) return;
    setSaving(true);
    try {
      const res = await apiRequest<{ processedCount: number }>('/api/v1/admin/ops/payments/bulk', {
        method: 'POST',
        body: JSON.stringify({
          purchasePublicIds: Array.from(selectedQueueIds),
          paymentMode: bulkPayMode,
          batchReferencePrefix: bulkPrefix.trim(),
        }),
      });
      toast({ type: 'success', title: `Processed ${res.data.processedCount} bulk payouts` });
      setSelectedQueueIds(new Set());
      setBulkPayModal(false);
      loadPayments();
    } catch (err) {
      toast({ type: 'error', title: 'Bulk payout failed', description: err instanceof Error ? err.message : 'Error' });
    } finally {
      setSaving(false);
    }
  };

  const handleUpdatePaymentStatus = async () => {
    if (!payStatusModal) return;
    setSaving(true);
    try {
      await apiRequest(`/api/v1/admin/ops/payments/${payStatusModal.publicId}/status`, {
        method: 'POST',
        body: JSON.stringify({
          status: payStatusForm.status,
          utrNumber: payStatusForm.utrNumber.trim() || undefined,
          failureReason: payStatusForm.failureReason.trim() || undefined,
        }),
      });
      toast({ type: 'success', title: `Payment marked ${payStatusForm.status}` });
      setPayStatusModal(null);
      loadPayments();
    } catch (err) {
      toast({ type: 'error', title: 'Update failed', description: err instanceof Error ? err.message : 'Error' });
    } finally {
      setSaving(false);
    }
  };

  const handleGenerateDocument = async () => {
    setSaving(true);
    try {
      const res = await apiRequest<{ documentNumber: string; renderedPreview: string }>('/api/v1/documents/generate', {
        method: 'POST',
        body: JSON.stringify({
          templateCode: genDocForm.templateCode,
          sellerPublicId: genDocForm.sellerPublicId.trim(),
          orderPublicId: genDocForm.orderPublicId.trim() || undefined,
          purchasePublicId: genDocForm.purchasePublicId.trim() || undefined,
          fields: {
            totalAmount: genDocForm.amountInr ? `INR ${genDocForm.amountInr}` : 'As per approved invoice',
            remarks: genDocForm.remarks || 'Standard procurement terms apply.',
          },
        }),
      });
      toast({ type: 'success', title: `Document ${res.data.documentNumber} generated` });
      setGeneratedPreview(res.data.renderedPreview);
      setGenDocModal(false);
      loadDocuments();
    } catch (err) {
      toast({ type: 'error', title: 'Document generation failed', description: err instanceof Error ? err.message : 'Error' });
    } finally {
      setSaving(false);
    }
  };

  const handleSignDocument = async () => {
    if (!signDocModal) return;
    setSaving(true);
    try {
      await apiRequest(`/api/v1/documents/${signDocModal.publicId}/sign`, {
        method: 'POST',
        body: JSON.stringify(signForm),
      });
      toast({ type: 'success', title: 'Document digitally signed' });
      setSignDocModal(null);
      loadDocuments();
    } catch (err) {
      toast({ type: 'error', title: 'Signing failed', description: err instanceof Error ? err.message : 'Error' });
    } finally {
      setSaving(false);
    }
  };

  // RENDER SECTIONS
  if (section === 'checkpoints') {
    const cpCols: ColumnDef<CheckpointRow>[] = [
      { key: 'code', header: 'Code', render: (r) => <span className="font-mono text-xs font-semibold">{r.code}</span> },
      { key: 'name', header: 'Hub Name', render: (r) => <span className="font-medium text-slate-900">{r.name}</span> },
      { key: 'city', header: 'City / State', render: (r) => <span>{r.city}, {r.state}</span> },
      { key: 'pincode', header: 'Pincode', render: (r) => <span className="font-mono text-xs">{r.pincode}</span> },
      { key: 'phone', header: 'Contact', render: (r) => <span className="font-mono text-xs">{r.phone}</span> },
      { key: 'cap', header: 'Daily Cap.', align: 'right', render: (r) => <span className="font-mono text-xs">{r.capacityPerDay}</span> },
      {
        key: 'actions',
        header: 'Actions',
        render: (r) =>
          hasPermission('checkpoints:manage') ? (
            <Button
              variant="secondary"
              size="sm"
              onClick={() => {
                setSvcModal(r);
                setSvcForm({ pincode: r.pincode, city: r.city, state: r.state, pickupSupported: true, dropSupported: true, slaDays: '2' });
              }}
            >
              Add Serviceable Pincode
            </Button>
          ) : null,
      },
    ];

    return (
      <div className="space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-xl font-semibold text-slate-900">Checkpoints & Pincode Serviceability</h1>
            <p className="text-xs text-slate-500">Physical QC inspection hubs, drop-off points, and active courier partners</p>
          </div>
          <div className="flex gap-2">
            {hasPermission('checkpoints:manage') && (
              <Button size="sm" onClick={() => setCpModal(true)}>
                <Plus className="h-3.5 w-3.5" />
                Add Checkpoint
              </Button>
            )}
          </div>
        </div>

        <Card>
          <div className="flex flex-wrap items-end gap-3">
            <div className="w-60">
              <Input
                label="Test Pincode Serviceability"
                placeholder="e.g. 560001"
                value={pincodeFilter}
                onChange={(e) => setPincodeFilter(e.target.value)}
              />
            </div>
            <Button variant="secondary" size="sm" onClick={loadCheckpoints} loading={loading}>
              <MapPin className="h-3.5 w-3.5" />
              Check Serviceability
            </Button>
          </div>
        </Card>

        <Card className="overflow-hidden p-0!">
          <DataTable columns={cpCols} data={checkpoints} loading={loading} rowKey={(r) => r.publicId} />
        </Card>

        <Card title="Configured Courier Partners">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3 text-xs">
            {couriers.map((c) => (
              <div key={c.publicId} className="rounded border border-slate-200 p-3">
                <p className="font-semibold text-slate-900">{c.name}</p>
                <p className="font-mono text-slate-500">{c.code}</p>
              </div>
            ))}
          </div>
        </Card>

        <Modal open={cpModal} onClose={() => setCpModal(false)} title="Create QC Checkpoint">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Input label="Code" placeholder="DEL-QC-01" value={cpForm.code} onChange={(e) => setCpForm((f) => ({ ...f, code: e.target.value }))} />
            <Input label="Hub Name" value={cpForm.name} onChange={(e) => setCpForm((f) => ({ ...f, name: e.target.value }))} />
            <div className="sm:col-span-2">
              <Input label="Address Line 1" value={cpForm.addressLine1} onChange={(e) => setCpForm((f) => ({ ...f, addressLine1: e.target.value }))} />
            </div>
            <Input label="City" value={cpForm.city} onChange={(e) => setCpForm((f) => ({ ...f, city: e.target.value }))} />
            <Input label="State" value={cpForm.state} onChange={(e) => setCpForm((f) => ({ ...f, state: e.target.value }))} />
            <Input label="Pincode" value={cpForm.pincode} onChange={(e) => setCpForm((f) => ({ ...f, pincode: e.target.value }))} />
            <Input label="Phone" value={cpForm.phone} onChange={(e) => setCpForm((f) => ({ ...f, phone: e.target.value }))} />
            <Input label="Daily Capacity" type="number" value={cpForm.capacityPerDay} onChange={(e) => setCpForm((f) => ({ ...f, capacityPerDay: e.target.value }))} />
          </div>
          <div className="mt-4 flex justify-end gap-2">
            <Button variant="secondary" onClick={() => setCpModal(false)}>Cancel</Button>
            <Button onClick={handleCreateCheckpoint} loading={saving}>Create Checkpoint</Button>
          </div>
        </Modal>

        <Modal open={Boolean(svcModal)} onClose={() => setSvcModal(null)} title={`Map Pincode to ${svcModal?.name}`}>
          <div className="space-y-3">
            <Input label="6-Digit Pincode" value={svcForm.pincode} onChange={(e) => setSvcForm((f) => ({ ...f, pincode: e.target.value }))} />
            <Input label="City" value={svcForm.city} onChange={(e) => setSvcForm((f) => ({ ...f, city: e.target.value }))} />
            <Input label="State" value={svcForm.state} onChange={(e) => setSvcForm((f) => ({ ...f, state: e.target.value }))} />
            <Input label="SLA Days" type="number" value={svcForm.slaDays} onChange={(e) => setSvcForm((f) => ({ ...f, slaDays: e.target.value }))} />
            <div className="flex justify-end gap-2">
              <Button variant="secondary" onClick={() => setSvcModal(null)}>Cancel</Button>
              <Button onClick={handleAddServiceability} loading={saving}>Save Mapping</Button>
            </div>
          </div>
        </Modal>
      </div>
    );
  }

  if (section === 'shipments') {
    const shipCols: ColumnDef<ShipmentRow>[] = [
      { key: 'num', header: 'Shipment #', render: (r) => <span className="font-mono text-xs font-semibold">{r.shipmentNumber}</span> },
      {
        key: 'order',
        header: 'Order',
        render: (r) => (
          <button type="button" onClick={() => onOpenOrder(r.orderPublicId)} className="font-mono text-xs text-blue-700 hover:underline cursor-pointer">
            {r.orderNumber}
          </button>
        ),
      },
      { key: 'seller', header: 'Seller', render: (r) => <span>{r.sellerName}</span> },
      { key: 'mode', header: 'Mode & AWB', render: (r) => <div className="text-xs"><p>{r.shipmentMode}</p><p className="font-mono text-slate-500">{r.awbNumber || 'Drop-off'}</p></div> },
      { key: 'cp', header: 'Destination Hub', render: (r) => <span className="text-xs">{r.checkpointName || '—'}</span> },
      { key: 'status', header: 'Status', render: (r) => <StatusBadge status={r.status} /> },
      { key: 'dispatched', header: 'Dispatched', render: (r) => <span className="text-xs text-slate-500">{formatDateTime(r.dispatchedAt)}</span> },
      {
        key: 'actions',
        header: 'Actions',
        render: (r) =>
          hasPermission('shipments:manage') && r.status !== 'ARRIVED_AT_CHECKPOINT' ? (
            <Button
              size="sm"
              onClick={() => {
                setReceiveModal(r);
                setReceiveCpId(r.checkpointPublicId || checkpoints[0]?.publicId || '');
              }}
            >
              <PackageCheck className="h-3.5 w-3.5" />
              Record Receiving
            </Button>
          ) : null,
      },
    ];

    return (
      <div className="space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-xl font-semibold text-slate-900">Shipments & Checkpoint Receiving</h1>
            <p className="text-xs text-slate-500">Monitor courier/drop shipments and log physical package intake at QC checkpoints</p>
          </div>
          <div className="flex items-center gap-2">
            <select
              value={shipStatus}
              onChange={(e) => {
                setShipPage(1);
                setShipStatus(e.target.value);
              }}
              className="rounded-md border border-slate-200 bg-white px-3 py-1.5 text-xs"
            >
              <option value="">All Statuses</option>
              <option value="IN_TRANSIT">In Transit</option>
              <option value="ARRIVED_AT_CHECKPOINT">Arrived at Checkpoint</option>
            </select>
            <Button variant="secondary" size="sm" onClick={loadShipments} loading={loading}>
              <RefreshCw className="h-3.5 w-3.5" />
              Refresh
            </Button>
          </div>
        </div>

        <Card className="overflow-hidden p-0!">
          <DataTable columns={shipCols} data={shipments} loading={loading} rowKey={(r) => r.publicId} />
          <Pagination page={shipPage} totalPages={shipTotalPages} total={shipTotal} limit={20} onPageChange={setShipPage} />
        </Card>

        <Modal open={Boolean(receiveModal)} onClose={() => setReceiveModal(null)} title="Record Shipment Receiving" subtitle={receiveModal?.shipmentNumber}>
          <div className="space-y-3">
            <Select
              label="Receiving Checkpoint *"
              value={receiveCpId}
              onChange={(e) => setReceiveCpId(e.target.value)}
              options={checkpoints.map((c) => ({ value: c.publicId, label: `${c.name} (${c.city})` }))}
            />
            <Textarea label="Receiving Notes" rows={3} placeholder="Seal intact, physical items verified..." value={receiveNotes} onChange={(e) => setReceiveNotes(e.target.value)} />
            <div className="flex justify-end gap-2">
              <Button variant="secondary" onClick={() => setReceiveModal(null)}>Cancel</Button>
              <Button onClick={handleReceiveShipment} loading={saving}>Confirm Checkpoint Receiving</Button>
            </div>
          </div>
        </Modal>
      </div>
    );
  }

  if (section === 'purchases') {
    const purCols: ColumnDef<PurchaseRow>[] = [
      { key: 'purNum', header: 'Purchase #', render: (r) => <span className="font-mono text-xs font-semibold">{r.purchaseNumber}</span> },
      {
        key: 'order',
        header: 'Order #',
        render: (r) => (
          <button type="button" onClick={() => onOpenOrder(r.orderPublicId)} className="font-mono text-xs text-blue-700 hover:underline cursor-pointer">
            {r.orderNumber}
          </button>
        ),
      },
      {
        key: 'seller',
        header: 'Seller',
        render: (r) => (
          <button type="button" onClick={() => onOpenSeller(r.sellerPublicId)} className="font-medium text-blue-700 hover:underline cursor-pointer">
            {r.sellerName}
          </button>
        ),
      },
      {
        key: 'items',
        header: 'Purchased / Order Qty',
        align: 'right',
        render: (r) => <span className="font-mono text-xs">{r.totalItems} / {r.orderDeclaredDevices}</span>,
      },
      { key: 'amount', header: 'Purchase Value', align: 'right', render: (r) => <span className="font-mono text-xs font-semibold">{formatInrFromPaise(r.totalAmountPaise)}</span> },
      { key: 'status', header: 'Status', render: (r) => <StatusBadge status={r.status} /> },
      { key: 'approved', header: 'Approved At', render: (r) => <span className="text-xs text-slate-500">{formatDateTime(r.approvedAt)}</span> },
    ];

    const readyCols: ColumnDef<ReadyPurchaseRow>[] = [
      {
        key: 'order',
        header: 'Sell Order',
        render: (r) => (
          <button type="button" onClick={() => onOpenOrder(r.orderPublicId)} className="font-mono text-xs font-semibold text-blue-700 hover:underline cursor-pointer">
            {r.orderNumber}
          </button>
        ),
      },
      { key: 'seller', header: 'Seller', render: (r) => <span>{r.sellerName}</span> },
      { key: 'kyc', header: 'KYC Status', render: (r) => <StatusBadge status={r.sellerKycStatus} /> },
      { key: 'count', header: 'Passed QC Items', align: 'right', render: (r) => <span className="font-mono text-xs">{r.readyItemsCount}</span> },
      { key: 'total', header: 'Payable Value', align: 'right', render: (r) => <span className="font-mono text-xs font-semibold">{formatInrFromPaise(r.totalReadyAmountPaise)}</span> },
      {
        key: 'actions',
        header: 'Approve',
        render: (r) =>
          hasPermission('purchases:approve') ? (
            <Button size="sm" onClick={() => handleApprovePurchase(r.orderPublicId)}>
              <CheckCircle2 className="h-3.5 w-3.5" />
              Approve Purchase
            </Button>
          ) : null,
      },
    ];

    return (
      <div className="space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-xl font-semibold text-slate-900">Purchase Approvals & Register</h1>
            <p className="text-xs text-slate-500">Approve QC-passed orders into the purchase ledger and monitor partial vs full acquisitions</p>
          </div>
          <div className="flex gap-2">
            {hasPermission('reports:read') && (
              <Button variant="secondary" size="sm" onClick={() => downloadAuthorizedCsv('/api/v1/admin/ops/reports/export?dataset=purchases', 'purchases.csv')}>
                <Download className="h-3.5 w-3.5" />
                Export CSV
              </Button>
            )}
            <Button variant="secondary" size="sm" onClick={loadPurchases} loading={loading}>
              <RefreshCw className="h-3.5 w-3.5" />
              Refresh
            </Button>
          </div>
        </div>

        <Tabs
          active={purTab}
          onChange={(t) => {
            setPurPage(1);
            setPurTab(t as typeof purTab);
          }}
          tabs={[
            { id: 'READY', label: 'Ready for Approval', count: readyPurchases.length },
            { id: 'PAID', label: 'Completed / Paid' },
            { id: 'PARTIAL', label: 'Partial Order Purchases' },
            { id: 'ALL', label: 'All Purchase Records' },
          ]}
        />

        <Card className="overflow-hidden p-0!">
          {purTab === 'READY' ? (
            <DataTable
              columns={readyCols}
              data={readyPurchases}
              loading={loading}
              rowKey={(r) => r.orderPublicId}
              emptyTitle="No orders awaiting purchase approval"
              emptyDescription="Orders with QC-passed items appear here automatically."
            />
          ) : (
            <>
              <DataTable columns={purCols} data={purchases} loading={loading} rowKey={(r) => r.publicId} />
              <Pagination page={purPage} totalPages={purTotalPages} total={purTotal} limit={20} onPageChange={setPurPage} />
            </>
          )}
        </Card>
      </div>
    );
  }

  if (section === 'payments') {
    const canManagePay = hasPermission('payments:manage');
    const queueCols: ColumnDef<PaymentQueueRow>[] = [
      { key: 'pur', header: 'Purchase #', render: (r) => <span className="font-mono text-xs font-semibold">{r.purchaseNumber}</span> },
      {
        key: 'seller',
        header: 'Seller',
        render: (r) => (
          <button type="button" onClick={() => onOpenSeller(r.sellerPublicId)} className="font-medium text-blue-700 hover:underline cursor-pointer">
            {r.sellerName}
          </button>
        ),
      },
      { key: 'bank', header: 'Primary Bank', render: (r) => <span className="font-mono text-xs">{r.primaryBankMasked || 'No bank on file'}</span> },
      { key: 'items', header: 'Items', align: 'right', render: (r) => <span className="font-mono text-xs">{r.totalItems}</span> },
      {
        key: 'amt',
        header: 'Remaining Payable',
        align: 'right',
        render: (r) => (
          <div className="font-mono text-xs text-right">
            <p className="font-semibold text-slate-900">{formatInrFromPaise(r.remainingBalancePaise ?? r.totalAmountPaise)}</p>
            {Boolean(r.paidSoFarPaise) && (
              <p className="text-[11px] text-slate-500">of {formatInrFromPaise(r.totalAmountPaise)}</p>
            )}
          </div>
        ),
      },
      { key: 'status', header: 'Purchase Status', render: (r) => <StatusBadge status={r.purchaseStatus} /> },
      {
        key: 'actions',
        header: 'Pay',
        render: (r) =>
          canManagePay ? (
            <Button size="sm" onClick={() => setSinglePayModal(r)}>
              <BadgeIndianRupee className="h-3.5 w-3.5" />
              Record Payout
            </Button>
          ) : null,
      },
    ];

    const payCols: ColumnDef<PaymentRow>[] = [
      { key: 'ref', header: 'Payment Ref', render: (r) => <span className="font-mono text-xs font-semibold">{r.paymentReference}</span> },
      { key: 'pur', header: 'Purchase #', render: (r) => <span className="font-mono text-xs">{r.purchaseNumber}</span> },
      { key: 'seller', header: 'Seller', render: (r) => <span>{r.sellerName}</span> },
      { key: 'mode', header: 'Mode & Bank', render: (r) => <div className="text-xs"><p>{r.paymentMode}</p><p className="font-mono text-slate-500">{r.bankAccountMasked || 'Cash'}</p></div> },
      { key: 'utr', header: 'UTR / Batch Ref', render: (r) => <span className="font-mono text-xs">{r.utrNumber || '—'}</span> },
      { key: 'amt', header: 'Amount', align: 'right', render: (r) => <span className="font-mono text-xs font-semibold">{formatInrFromPaise(r.amountPaise)}</span> },
      { key: 'status', header: 'Status', render: (r) => <StatusBadge status={r.status} /> },
      {
        key: 'actions',
        header: 'Actions',
        render: (r) =>
          canManagePay && r.status !== 'COMPLETED' ? (
            <Button
              variant="secondary"
              size="sm"
              onClick={() => {
                setPayStatusModal(r);
                setPayStatusForm({ status: 'COMPLETED', utrNumber: r.utrNumber || '', failureReason: '' });
              }}
            >
              Update Status
            </Button>
          ) : null,
      },
    ];

    return (
      <div className="space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-xl font-semibold text-slate-900">Payments & Seller Settlements</h1>
            <p className="text-xs text-slate-500">Manage single and bulk payouts, UTR references, payment allocations, and failed transfers</p>
          </div>
          <div className="flex gap-2">
            {canManagePay && selectedQueueIds.size > 0 && (
              <Button size="sm" onClick={() => setBulkPayModal(true)}>
                <BadgeIndianRupee className="h-3.5 w-3.5" />
                Process Bulk Payout ({selectedQueueIds.size})
              </Button>
            )}
            {hasPermission('reports:read') && (
              <Button variant="secondary" size="sm" onClick={() => downloadAuthorizedCsv('/api/v1/admin/ops/reports/export?dataset=payments', 'payments.csv')}>
                <Download className="h-3.5 w-3.5" />
                Export CSV
              </Button>
            )}
            <Button variant="secondary" size="sm" onClick={loadPayments} loading={loading}>
              <RefreshCw className="h-3.5 w-3.5" />
              Refresh
            </Button>
          </div>
        </div>

        <Tabs
          active={payTab}
          onChange={(t) => {
            setPayPage(1);
            setPayTab(t as typeof payTab);
          }}
          tabs={[
            { id: 'QUEUE', label: 'Payment Queue', count: paymentQueue.length },
            { id: 'COMPLETED', label: 'Completed Payments' },
            { id: 'FAILED', label: 'Failed Payments' },
            { id: 'ALL', label: 'All Transaction History' },
          ]}
        />

        <Card className="overflow-hidden p-0!">
          {payTab === 'QUEUE' ? (
            <DataTable
              columns={queueCols}
              data={paymentQueue}
              loading={loading}
              rowKey={(r) => r.purchasePublicId}
              selectedKeys={canManagePay ? selectedQueueIds : undefined}
              onToggleSelect={
                canManagePay
                  ? (k) =>
                      setSelectedQueueIds((prev) => {
                        const next = new Set(prev);
                        if (next.has(k)) next.delete(k);
                        else next.add(k);
                        return next;
                      })
                  : undefined
              }
              onToggleSelectAll={
                canManagePay
                  ? () => {
                      if (paymentQueue.length > 0 && paymentQueue.every((q) => selectedQueueIds.has(q.purchasePublicId))) {
                        setSelectedQueueIds(new Set());
                      } else {
                        setSelectedQueueIds(new Set(paymentQueue.map((q) => q.purchasePublicId)));
                      }
                    }
                  : undefined
              }
              emptyTitle="Payment queue is clear"
              emptyDescription="Approve QC-passed orders in Purchases to queue payouts."
            />
          ) : (
            <>
              <DataTable columns={payCols} data={payments} loading={loading} rowKey={(r) => r.publicId} />
              <Pagination page={payPage} totalPages={payTotalPages} total={payTotal} limit={20} onPageChange={setPayPage} />
            </>
          )}
        </Card>

        <Modal open={Boolean(singlePayModal)} onClose={() => setSinglePayModal(null)} title="Record Seller Payout" subtitle={singlePayModal ? `${singlePayModal.purchaseNumber} · ${formatInrFromPaise(singlePayModal.remainingBalancePaise ?? singlePayModal.totalAmountPaise)}` : undefined}>
          <div className="space-y-3">
            <Select
              label="Payment Mode"
              value={singlePayForm.paymentMode}
              onChange={(e) => setSinglePayForm((f) => ({ ...f, paymentMode: e.target.value as typeof f.paymentMode }))}
              options={[
                { value: 'IMPS', label: 'IMPS' },
                { value: 'NEFT', label: 'NEFT' },
                { value: 'RTGS', label: 'RTGS' },
                { value: 'UPI', label: 'UPI' },
                { value: 'CASH_AT_CHECKPOINT', label: 'Cash at Checkpoint' },
              ]}
            />
            <Input label="Bank UTR / Reference Number" value={singlePayForm.utrNumber} onChange={(e) => setSinglePayForm((f) => ({ ...f, utrNumber: e.target.value }))} />
            <label className="flex items-center gap-2 text-xs font-medium text-slate-700 cursor-pointer">
              <input type="checkbox" checked={singlePayForm.markCompleted} onChange={(e) => setSinglePayForm((f) => ({ ...f, markCompleted: e.target.checked }))} />
              Mark Payout Immediately Completed & Post Purchase Register
            </label>
            <div className="flex justify-end gap-2">
              <Button variant="secondary" onClick={() => setSinglePayModal(null)}>Cancel</Button>
              <Button onClick={handleSinglePayment} loading={saving}>Record Payment</Button>
            </div>
          </div>
        </Modal>

        <Modal open={bulkPayModal} onClose={() => setBulkPayModal(false)} title="Process Bulk Seller Payouts" subtitle={`${selectedQueueIds.size} approved purchases selected`}>
          <div className="space-y-3">
            <Select
              label="Settlement Rail"
              value={bulkPayMode}
              onChange={(e) => setBulkPayMode(e.target.value as typeof bulkPayMode)}
              options={[
                { value: 'IMPS', label: 'IMPS Batch' },
                { value: 'NEFT', label: 'NEFT Batch' },
                { value: 'RTGS', label: 'RTGS Batch' },
                { value: 'UPI', label: 'UPI Batch' },
              ]}
            />
            <Input label="UTR Batch Reference Prefix" value={bulkPrefix} onChange={(e) => setBulkPrefix(e.target.value)} />
            <div className="flex justify-end gap-2">
              <Button variant="secondary" onClick={() => setBulkPayModal(false)}>Cancel</Button>
              <Button onClick={handleBulkPayments} loading={saving}>Execute Bulk Payouts</Button>
            </div>
          </div>
        </Modal>

        <Modal open={Boolean(payStatusModal)} onClose={() => setPayStatusModal(null)} title="Update Payment Status" subtitle={payStatusModal?.paymentReference}>
          <div className="space-y-3">
            <Select
              label="Status"
              value={payStatusForm.status}
              onChange={(e) => setPayStatusForm((f) => ({ ...f, status: e.target.value as 'COMPLETED' | 'FAILED' }))}
              options={[
                { value: 'COMPLETED', label: 'COMPLETED' },
                { value: 'FAILED', label: 'FAILED' },
              ]}
            />
            <Input label="UTR Number" value={payStatusForm.utrNumber} onChange={(e) => setPayStatusForm((f) => ({ ...f, utrNumber: e.target.value }))} />
            {payStatusForm.status === 'FAILED' && (
              <Input label="Failure Reason" value={payStatusForm.failureReason} onChange={(e) => setPayStatusForm((f) => ({ ...f, failureReason: e.target.value }))} />
            )}
            <div className="flex justify-end gap-2">
              <Button variant="secondary" onClick={() => setPayStatusModal(null)}>Cancel</Button>
              <Button onClick={handleUpdatePaymentStatus} loading={saving}>Update Status</Button>
            </div>
          </div>
        </Modal>
      </div>
    );
  }

  // DOCUMENTS SECTION
  const docCols: ColumnDef<DocumentRow>[] = [
    { key: 'num', header: 'Document #', render: (r) => <span className="font-mono text-xs font-semibold">{r.documentNumber}</span> },
    { key: 'type', header: 'Type', render: (r) => <span className="text-xs font-medium">{r.documentType}</span> },
    { key: 'seller', header: 'Seller', render: (r) => <span>{r.sellerName}</span> },
    { key: 'refs', header: 'Order / Purchase', render: (r) => <span className="font-mono text-xs">{r.purchaseNumber || r.orderNumber || '—'}</span> },
    { key: 'sigs', header: 'Signatures', align: 'right', render: (r) => <span className="font-mono text-xs">{r.signatureCount}</span> },
    { key: 'status', header: 'Status', render: (r) => <StatusBadge status={r.status} /> },
    { key: 'gen', header: 'Generated', render: (r) => <span className="text-xs text-slate-500">{formatDateTime(r.generatedAt)}</span> },
    {
      key: 'actions',
      header: 'Actions',
      render: (r) =>
        r.status !== 'SIGNED' ? (
          <Button variant="secondary" size="sm" onClick={() => setSignDocModal(r)}>
            Admin Sign
          </Button>
        ) : null,
    },
  ];

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold text-slate-900">Legal Document Management</h1>
          <p className="text-xs text-slate-500">Generate SHA-256 hashed purchase receipts, KYC undertakings, and device transfer deeds</p>
        </div>
        <div className="flex gap-2">
          {hasPermission('documents:generate') && (
            <Button size="sm" onClick={() => setGenDocModal(true)}>
              <FileText className="h-3.5 w-3.5" />
              Generate Document
            </Button>
          )}
          <Button variant="secondary" size="sm" onClick={loadDocuments} loading={loading}>
            <RefreshCw className="h-3.5 w-3.5" />
            Refresh
          </Button>
        </div>
      </div>

      {generatedPreview && (
        <Card
          title="Latest Generated Legal Document Preview"
          actions={
            <Button variant="ghost" size="sm" onClick={() => setGeneratedPreview(null)}>
              Dismiss
            </Button>
          }
        >
          <pre className="whitespace-pre-wrap rounded bg-slate-50 p-4 font-mono text-xs text-slate-800">{generatedPreview}</pre>
        </Card>
      )}

      <Card className="overflow-hidden p-0!">
        <DataTable columns={docCols} data={docs} loading={loading} rowKey={(r) => r.publicId} />
        <Pagination page={docPage} totalPages={docTotalPages} total={docTotal} limit={20} onPageChange={setDocPage} />
      </Card>

      <Modal open={genDocModal} onClose={() => setGenDocModal(false)} title="Generate Legal Procurement Document">
        <div className="space-y-3">
          <Select
            label="Template *"
            value={genDocForm.templateCode}
            onChange={(e) => setGenDocForm((f) => ({ ...f, templateCode: e.target.value }))}
            options={templates.map((t) => ({ value: t.templateCode, label: `${t.title} (${t.templateCode})` }))}
          />
          <Input label="Seller Public ID *" placeholder="slr_..." value={genDocForm.sellerPublicId} onChange={(e) => setGenDocForm((f) => ({ ...f, sellerPublicId: e.target.value }))} />
          <Input label="Order Public ID (Optional)" placeholder="ord_..." value={genDocForm.orderPublicId} onChange={(e) => setGenDocForm((f) => ({ ...f, orderPublicId: e.target.value }))} />
          <Input label="Purchase Public ID (Optional)" placeholder="pur_..." value={genDocForm.purchasePublicId} onChange={(e) => setGenDocForm((f) => ({ ...f, purchasePublicId: e.target.value }))} />
          <Input label="Declared / Final Amount (INR)" value={genDocForm.amountInr} onChange={(e) => setGenDocForm((f) => ({ ...f, amountInr: e.target.value }))} />
          <div className="flex justify-end gap-2">
            <Button variant="secondary" onClick={() => setGenDocModal(false)}>Cancel</Button>
            <Button onClick={handleGenerateDocument} loading={saving}>Generate & Hash</Button>
          </div>
        </div>
      </Modal>

      <Modal open={Boolean(signDocModal)} onClose={() => setSignDocModal(null)} title="Sign Legal Document" subtitle={signDocModal?.documentNumber}>
        <div className="space-y-3">
          <Input label="Signature Reference *" value={signForm.signatureReference} onChange={(e) => setSignForm((f) => ({ ...f, signatureReference: e.target.value }))} />
          <Textarea label="Execution Consent *" rows={3} value={signForm.consentText} onChange={(e) => setSignForm((f) => ({ ...f, consentText: e.target.value }))} />
          <div className="flex justify-end gap-2">
            <Button variant="secondary" onClick={() => setSignDocModal(null)}>Cancel</Button>
            <Button onClick={handleSignDocument} loading={saving}>Sign Document</Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
