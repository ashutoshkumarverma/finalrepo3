import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import '../../../core/widgets/app_button.dart';
import '../../../core/widgets/app_text_field.dart';
import '../../../core/widgets/snackbar_helper.dart';
import '../../../l10n/app_localizations.dart';
import '../../checkpoints/data/checkpoint_repository.dart';
import '../../sell_orders/data/order_models.dart';
import '../data/shipment_repository.dart';

Future<bool?> showDispatchShipmentSheet({
  required BuildContext context,
  required OrderDetailModel order,
}) {
  return showModalBottomSheet<bool>(
    context: context,
    isScrollControlled: true,
    useSafeArea: true,
    shape: const RoundedRectangleBorder(
      borderRadius: BorderRadius.vertical(top: Radius.circular(18)),
    ),
    builder: (_) => _DispatchShipmentSheet(order: order),
  );
}

class _DispatchShipmentSheet extends ConsumerStatefulWidget {
  const _DispatchShipmentSheet({required this.order});

  final OrderDetailModel order;

  @override
  ConsumerState<_DispatchShipmentSheet> createState() =>
      _DispatchShipmentSheetState();
}

class _DispatchShipmentSheetState
    extends ConsumerState<_DispatchShipmentSheet> {
  String _shipmentMode = 'CHECKPOINT_DROP';
  String? _selectedCheckpointId;
  String? _selectedCourierId;
  final _awbCtrl = TextEditingController();
  bool _submitting = false;

  @override
  void initState() {
    super.initState();
    _shipmentMode = switch (widget.order.fulfillmentMode) {
      'COURIER_PICKUP' => 'COURIER_PICKUP',
      'SELF_SHIP' => 'SELLER_SELF_SHIP',
      _ => 'CHECKPOINT_DROP',
    };
    _selectedCheckpointId = widget.order.assignedCheckpoint?.publicId;
  }

  @override
  void dispose() {
    _awbCtrl.dispose();
    super.dispose();
  }

  Future<void> _submit() async {
    final acceptedIds = widget.order.items
        .where((i) => i.itemStatus == 'SELLER_ACCEPTED')
        .map((i) => i.itemPublicId)
        .toList();

    if (acceptedIds.isEmpty) {
      AppFeedback.showError(
        context,
        'No accepted devices ready for dispatch in this order.',
      );
      return;
    }

    if (_shipmentMode == 'CHECKPOINT_DROP' &&
        (_selectedCheckpointId == null || _selectedCheckpointId!.isEmpty)) {
      AppFeedback.showError(context, 'Please select a QC checkpoint hub.');
      return;
    }

    setState(() => _submitting = true);
    try {
      await ref.read(shipmentRepositoryProvider).createShipment(
            orderPublicId: widget.order.publicId,
            itemPublicIds: acceptedIds,
            shipmentMode: _shipmentMode,
            checkpointPublicId: _selectedCheckpointId,
            courierPartnerPublicId:
                _shipmentMode == 'CHECKPOINT_DROP' ? null : _selectedCourierId,
            awbNumber:
                _shipmentMode == 'SELLER_SELF_SHIP' ? _awbCtrl.text : null,
          );
      ref.invalidate(myShipmentsProvider);
      if (mounted) {
        AppFeedback.showSuccess(
          context,
          'Dispatch created successfully.',
        );
        Navigator.of(context).pop(true);
      }
    } catch (e) {
      if (mounted) AppFeedback.showError(context, e);
    } finally {
      if (mounted) setState(() => _submitting = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final checkpointsAsync = ref.watch(checkpointsProvider(null));
    final couriersAsync = ref.watch(couriersProvider);

    return Padding(
      padding: EdgeInsets.only(
        left: 20,
        right: 20,
        top: 20,
        bottom: MediaQuery.of(context).viewInsets.bottom + 20,
      ),
      child: SingleChildScrollView(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(
              l10n.dispatchDevicesBtn,
              style: Theme.of(context).textTheme.titleLarge,
            ),
            const SizedBox(height: 6),
            Text(
              'Order ${widget.order.orderNumber}',
              style: Theme.of(context).textTheme.bodySmall,
            ),
            const SizedBox(height: 16),
            DropdownButtonFormField<String>(
              initialValue: _shipmentMode,
              decoration: InputDecoration(labelText: l10n.fulfillmentModeLabel),
              items: [
                DropdownMenuItem(
                  value: 'CHECKPOINT_DROP',
                  child: Text(l10n.modeCheckpointDrop),
                ),
                DropdownMenuItem(
                  value: 'COURIER_PICKUP',
                  child: Text(l10n.modeCourierPickup),
                ),
                DropdownMenuItem(
                  value: 'SELLER_SELF_SHIP',
                  child: Text(l10n.modeSelfShip),
                ),
              ],
              onChanged: (v) {
                if (v != null) setState(() => _shipmentMode = v);
              },
            ),
            const SizedBox(height: 14),
            checkpointsAsync.when(
              loading: () => const LinearProgressIndicator(),
              error: (err, _) => Text(err.toString()),
              data: (hubs) => DropdownButtonFormField<String>(
                initialValue:
                    hubs.any((h) => h.publicId == _selectedCheckpointId)
                        ? _selectedCheckpointId
                        : null,
                decoration: InputDecoration(
                  labelText: l10n.selectCheckpointLabel,
                ),
                items: hubs
                    .map(
                      (h) => DropdownMenuItem(
                        value: h.publicId,
                        child: Text(
                          '${h.name} (${h.city})',
                          overflow: TextOverflow.ellipsis,
                        ),
                      ),
                    )
                    .toList(),
                onChanged: (v) => setState(() => _selectedCheckpointId = v),
              ),
            ),
            if (_shipmentMode != 'CHECKPOINT_DROP') ...[
              const SizedBox(height: 14),
              couriersAsync.when(
                loading: () => const LinearProgressIndicator(),
                error: (err, _) => Text(err.toString()),
                data: (couriers) => DropdownButtonFormField<String>(
                  initialValue:
                      couriers.any((c) => c.publicId == _selectedCourierId)
                          ? _selectedCourierId
                          : null,
                  decoration: const InputDecoration(
                    labelText: 'Courier Partner (Optional)',
                  ),
                  items: couriers
                      .map(
                        (c) => DropdownMenuItem(
                          value: c.publicId,
                          child: Text(c.name),
                        ),
                      )
                      .toList(),
                  onChanged: (v) => setState(() => _selectedCourierId = v),
                ),
              ),
            ],
            if (_shipmentMode == 'SELLER_SELF_SHIP') ...[
              const SizedBox(height: 14),
              AppTextField(
                controller: _awbCtrl,
                label: 'AWB / Waybill Number',
                hint: 'Enter courier tracking number',
              ),
            ],
            const SizedBox(height: 20),
            AppButton(
              label: l10n.confirmBtn,
              isLoading: _submitting,
              onPressed: _submit,
            ),
          ],
        ),
      ),
    );
  }
}
