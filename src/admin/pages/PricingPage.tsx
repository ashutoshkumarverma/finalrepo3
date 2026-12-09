import { useCallback, useEffect, useState } from 'react';
import { Edit3, RefreshCw } from 'lucide-react';
import { apiRequest, formatDateTime, formatInrFromPaise } from '../lib/api.ts';
import { useAuth } from '../context/AuthContext.tsx';
import {
  Button,
  Card,
  ColumnDef,
  DataTable,
  Input,
  Modal,
  StatusBadge,
  Tabs,
  Textarea,
  useToast,
} from '../components/ui.tsx';

interface VariantRow {
  variantPublicId: string;
  brandName: string;
  modelName: string;
  ramGb: number;
  storageGb: number;
  color: string;
  baseProcurementPricePaise: number;
  isActive: number;
  updatedAt: string;
}

interface PricingRuleRow {
  publicId: string;
  ruleType: string;
  ruleKey: string;
  label: string;
  deductionType: string;
  deductionValue: number;
  isActive: number;
  updatedAt: string;
}

interface PriceHistoryRow {
  publicId: string;
  targetType: string;
  targetPublicId: string;
  targetLabel: string;
  previousValue: number;
  newValue: number;
  reason: string;
  createdAt: string;
  changedBy: string;
}

export function PricingPage() {
  const { hasPermission } = useAuth();
  const { toast } = useToast();

  const [tab, setTab] = useState('variants');
  const [variants, setVariants] = useState<VariantRow[]>([]);
  const [rules, setRules] = useState<PricingRuleRow[]>([]);
  const [history, setHistory] = useState<PriceHistoryRow[]>([]);
  const [loading, setLoading] = useState(true);

  const [editVariant, setEditVariant] = useState<VariantRow | null>(null);
  const [variantInr, setVariantInr] = useState('');
  const [variantReason, setVariantReason] = useState('');

  const [editRule, setEditRule] = useState<PricingRuleRow | null>(null);
  const [ruleValue, setRuleValue] = useState('');
  const [ruleActive, setRuleActive] = useState(true);
  const [ruleReason, setRuleReason] = useState('');

  const [overrideItemId, setOverrideItemId] = useState('');
  const [overrideInr, setOverrideInr] = useState('');
  const [overrideReason, setOverrideReason] = useState('');
  const [saving, setSaving] = useState(false);

  const loadPricing = useCallback(async () => {
    setLoading(true);
    try {
      const res = await apiRequest<{
        variants: VariantRow[];
        rules: PricingRuleRow[];
        history: PriceHistoryRow[];
      }>('/api/v1/admin/ops/pricing');
      setVariants(res.data.variants);
      setRules(res.data.rules);
      setHistory(res.data.history);
    } catch (err) {
      toast({
        type: 'error',
        title: 'Failed to load pricing catalog',
        description: err instanceof Error ? err.message : 'Error',
      });
    } finally {
      setLoading(false);
    }
  }, [toast]);

  useEffect(() => {
    loadPricing();
  }, [loadPricing]);

  const handleSaveVariantPrice = async () => {
    if (!editVariant) return;
    if (variantReason.trim().length < 4) {
      toast({ type: 'warning', title: 'Audit reason required (min 4 characters)' });
      return;
    }
    setSaving(true);
    try {
      await apiRequest(`/api/v1/admin/ops/pricing/variants/${editVariant.variantPublicId}`, {
        method: 'PUT',
        body: JSON.stringify({
          newPricePaise: Math.max(0, Math.round(Number(variantInr) * 100)),
          reason: variantReason.trim(),
        }),
      });
      toast({ type: 'success', title: 'Base procurement price updated' });
      setEditVariant(null);
      setVariantReason('');
      loadPricing();
    } catch (err) {
      toast({ type: 'error', title: 'Update failed', description: err instanceof Error ? err.message : 'Error' });
    } finally {
      setSaving(false);
    }
  };

  const handleSaveRule = async () => {
    if (!editRule) return;
    if (ruleReason.trim().length < 4) {
      toast({ type: 'warning', title: 'Audit reason required (min 4 characters)' });
      return;
    }
    setSaving(true);
    try {
      await apiRequest(`/api/v1/admin/ops/pricing/rules/${editRule.publicId}`, {
        method: 'PUT',
        body: JSON.stringify({
          deductionValue: Math.max(0, Math.round(Number(ruleValue))),
          isActive: ruleActive,
          reason: ruleReason.trim(),
        }),
      });
      toast({ type: 'success', title: 'Pricing deduction rule updated' });
      setEditRule(null);
      setRuleReason('');
      loadPricing();
    } catch (err) {
      toast({ type: 'error', title: 'Update failed', description: err instanceof Error ? err.message : 'Error' });
    } finally {
      setSaving(false);
    }
  };

  const handleManualOverride = async () => {
    if (!overrideItemId.trim() || overrideReason.trim().length < 4) {
      toast({
        type: 'warning',
        title: 'Item Public ID and audit reason required',
        description: 'Manual price overrides require a documented reason (min 4 chars).',
      });
      return;
    }
    setSaving(true);
    try {
      await apiRequest(`/api/v1/admin/ops/pricing/items/${overrideItemId.trim()}/override`, {
        method: 'POST',
        body: JSON.stringify({
          newPricePaise: Math.max(0, Math.round(Number(overrideInr) * 100)),
          reason: overrideReason.trim(),
        }),
      });
      toast({ type: 'success', title: 'Item price overridden & logged to price history' });
      setOverrideItemId('');
      setOverrideInr('');
      setOverrideReason('');
      loadPricing();
    } catch (err) {
      toast({
        type: 'error',
        title: 'Override failed',
        description: err instanceof Error ? err.message : 'Verify item Public ID',
      });
    } finally {
      setSaving(false);
    }
  };

  const canManage = hasPermission('pricing:manage');

  const variantCols: ColumnDef<VariantRow>[] = [
    {
      key: 'model',
      header: 'Brand & Model',
      render: (r) => (
        <div>
          <p className="font-medium text-slate-900">
            {r.brandName} {r.modelName}
          </p>
          <p className="font-mono text-[11px] text-slate-400">{r.variantPublicId}</p>
        </div>
      ),
    },
    {
      key: 'spec',
      header: 'Variant',
      render: (r) => (
        <span className="font-mono text-xs">
          {r.ramGb}GB / {r.storageGb}GB · {r.color}
        </span>
      ),
    },
    {
      key: 'price',
      header: 'Base Procurement Price',
      align: 'right',
      render: (r) => (
        <span className="font-mono font-semibold text-slate-900">{formatInrFromPaise(r.baseProcurementPricePaise)}</span>
      ),
    },
    {
      key: 'updated',
      header: 'Last Updated',
      render: (r) => <span className="text-xs text-slate-500">{formatDateTime(r.updatedAt)}</span>,
    },
    {
      key: 'actions',
      header: 'Actions',
      render: (r) =>
        canManage ? (
          <Button
            variant="secondary"
            size="sm"
            onClick={() => {
              setEditVariant(r);
              setVariantInr(String(Math.round(r.baseProcurementPricePaise / 100)));
              setVariantReason('');
            }}
          >
            <Edit3 className="h-3.5 w-3.5" />
            Update Base Price
          </Button>
        ) : null,
    },
  ];

  const ruleCols: ColumnDef<PricingRuleRow>[] = [
    {
      key: 'type',
      header: 'Rule Type',
      render: (r) => <StatusBadge status={r.ruleType} />,
    },
    {
      key: 'label',
      header: 'Deduction Rule',
      render: (r) => (
        <div>
          <p className="font-medium text-slate-900">{r.label}</p>
          <p className="font-mono text-[11px] text-slate-400">{r.ruleKey}</p>
        </div>
      ),
    },
    {
      key: 'value',
      header: 'Deduction',
      align: 'right',
      render: (r) => (
        <span className="font-mono font-semibold text-slate-900">
          {r.deductionType === 'PERCENTAGE' ? `${r.deductionValue}%` : formatInrFromPaise(r.deductionValue)}
        </span>
      ),
    },
    {
      key: 'active',
      header: 'State',
      render: (r) => <StatusBadge status={r.isActive === 1 ? 'ACTIVE' : 'SUSPENDED'} />,
    },
    {
      key: 'actions',
      header: 'Actions',
      render: (r) =>
        canManage ? (
          <Button
            variant="secondary"
            size="sm"
            onClick={() => {
              setEditRule(r);
              setRuleValue(String(r.deductionValue));
              setRuleActive(r.isActive === 1);
              setRuleReason('');
            }}
          >
            Edit Rule
          </Button>
        ) : null,
    },
  ];

  const historyCols: ColumnDef<PriceHistoryRow>[] = [
    {
      key: 'target',
      header: 'Target',
      render: (r) => (
        <div>
          <p className="font-medium text-slate-900">{r.targetLabel}</p>
          <p className="font-mono text-[11px] text-slate-400">
            {r.targetType} · {r.targetPublicId}
          </p>
        </div>
      ),
    },
    {
      key: 'prev',
      header: 'Previous',
      align: 'right',
      render: (r) => (
        <span className="font-mono text-xs text-slate-500">
          {r.targetType === 'PRICING_RULE' ? String(r.previousValue) : formatInrFromPaise(r.previousValue)}
        </span>
      ),
    },
    {
      key: 'next',
      header: 'New Value',
      align: 'right',
      render: (r) => (
        <span className="font-mono text-xs font-semibold text-slate-900">
          {r.targetType === 'PRICING_RULE' ? String(r.newValue) : formatInrFromPaise(r.newValue)}
        </span>
      ),
    },
    {
      key: 'reason',
      header: 'Mandatory Audit Reason',
      render: (r) => <span className="text-xs text-slate-700">{r.reason}</span>,
    },
    {
      key: 'changedBy',
      header: 'Changed By',
      render: (r) => (
        <div className="text-xs">
          <p className="font-mono font-medium text-slate-900">{r.changedBy}</p>
          <p className="text-slate-500">{formatDateTime(r.createdAt)}</p>
        </div>
      ),
    },
  ];

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold text-slate-900">Price Management & Valuation Rules</h1>
          <p className="text-xs text-slate-500">
            Configure variant base prices, condition/battery deduction matrices, and audited manual overrides
          </p>
        </div>
        <Button variant="secondary" size="sm" onClick={loadPricing} loading={loading}>
          <RefreshCw className="h-3.5 w-3.5" />
          Refresh
        </Button>
      </div>

      <Tabs
        active={tab}
        onChange={setTab}
        tabs={[
          { id: 'variants', label: 'Model / Storage Base Prices', count: variants.length },
          { id: 'rules', label: 'Condition & Repair Rules', count: rules.length },
          { id: 'override', label: 'Manual Item Price Override' },
          { id: 'history', label: 'Immutable Price History', count: history.length },
        ]}
      />

      {tab === 'variants' && (
        <Card className="overflow-hidden p-0!">
          <DataTable columns={variantCols} data={variants} loading={loading} rowKey={(r) => r.variantPublicId} />
        </Card>
      )}

      {tab === 'rules' && (
        <Card className="overflow-hidden p-0!">
          <DataTable columns={ruleCols} data={rules} loading={loading} rowKey={(r) => r.publicId} />
        </Card>
      )}

      {tab === 'override' && (
        <Card
          title="Manual Item Price Override"
          subtitle="Directly adjust an order item offer/approved price. Requires mandatory audit justification."
        >
          {!canManage ? (
            <p className="text-xs text-slate-500">You need pricing:manage permission to perform manual overrides.</p>
          ) : (
            <div className="max-w-lg space-y-3">
              <Input
                label="Order Item Public ID *"
                placeholder="e.g. soi_..."
                value={overrideItemId}
                onChange={(e) => setOverrideItemId(e.target.value)}
              />
              <Input
                label="Override Final Price (INR) *"
                type="number"
                placeholder="32000"
                value={overrideInr}
                onChange={(e) => setOverrideInr(e.target.value)}
              />
              <Textarea
                label="Mandatory Override Reason *"
                rows={3}
                placeholder="Explain approval justification or customer retention match..."
                value={overrideReason}
                onChange={(e) => setOverrideReason(e.target.value)}
              />
              <Button onClick={handleManualOverride} loading={saving}>
                Apply Audited Override
              </Button>
            </div>
          )}
        </Card>
      )}

      {tab === 'history' && (
        <Card className="overflow-hidden p-0!">
          <DataTable columns={historyCols} data={history} loading={loading} rowKey={(r) => r.publicId} />
        </Card>
      )}

      {/* Edit Variant Price Modal */}
      <Modal
        open={Boolean(editVariant)}
        onClose={() => setEditVariant(null)}
        title="Update Variant Base Price"
        subtitle={editVariant ? `${editVariant.brandName} ${editVariant.modelName} (${editVariant.ramGb}/${editVariant.storageGb}GB)` : undefined}
      >
        <div className="space-y-3">
          <Input
            label="New Base Price (INR) *"
            type="number"
            value={variantInr}
            onChange={(e) => setVariantInr(e.target.value)}
          />
          <Textarea
            label="Mandatory Change Reason *"
            rows={3}
            placeholder="Market resale revision or seasonal adjustment..."
            value={variantReason}
            onChange={(e) => setVariantReason(e.target.value)}
          />
          <div className="flex justify-end gap-2">
            <Button variant="secondary" onClick={() => setEditVariant(null)}>Cancel</Button>
            <Button onClick={handleSaveVariantPrice} loading={saving}>Update Price</Button>
          </div>
        </div>
      </Modal>

      {/* Edit Rule Modal */}
      <Modal
        open={Boolean(editRule)}
        onClose={() => setEditRule(null)}
        title="Edit Deduction Rule"
        subtitle={editRule?.label}
      >
        <div className="space-y-3">
          <Input
            label={editRule?.deductionType === 'PERCENTAGE' ? 'Deduction Percentage (%)' : 'Deduction Amount (Paise)'}
            type="number"
            value={ruleValue}
            onChange={(e) => setRuleValue(e.target.value)}
          />
          <label className="flex items-center gap-2 text-xs font-medium text-slate-700 cursor-pointer">
            <input
              type="checkbox"
              checked={ruleActive}
              onChange={(e) => setRuleActive(e.target.checked)}
              className="h-4 w-4 rounded border-slate-300 text-blue-700"
            />
            Rule Active in Valuation Engine
          </label>
          <Textarea
            label="Mandatory Reason *"
            rows={3}
            value={ruleReason}
            onChange={(e) => setRuleReason(e.target.value)}
          />
          <div className="flex justify-end gap-2">
            <Button variant="secondary" onClick={() => setEditRule(null)}>Cancel</Button>
            <Button onClick={handleSaveRule} loading={saving}>Save Rule</Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
