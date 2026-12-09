import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:url_launcher/url_launcher.dart';
import '../../../core/widgets/app_button.dart';
import '../../../core/widgets/app_card.dart';
import '../../../core/widgets/app_text_field.dart';
import '../../../core/widgets/empty_state_view.dart';
import '../../../core/widgets/error_retry_view.dart';
import '../../../core/widgets/loading_skeleton.dart';
import '../../../core/widgets/snackbar_helper.dart';
import '../../../l10n/app_localizations.dart';
import '../data/checkpoint_models.dart';
import '../data/checkpoint_repository.dart';

class CheckpointScreen extends ConsumerStatefulWidget {
  const CheckpointScreen({super.key, this.initialPincode});

  final String? initialPincode;

  @override
  ConsumerState<CheckpointScreen> createState() => _CheckpointScreenState();
}

class _CheckpointScreenState extends ConsumerState<CheckpointScreen> {
  late final TextEditingController _pincodeCtrl;
  String? _activePincode;

  @override
  void initState() {
    super.initState();
    _pincodeCtrl = TextEditingController(text: widget.initialPincode ?? '');
    if (widget.initialPincode != null &&
        widget.initialPincode!.trim().length == 6) {
      _activePincode = widget.initialPincode!.trim();
    }
  }

  @override
  void dispose() {
    _pincodeCtrl.dispose();
    super.dispose();
  }

  Future<void> _callNumber(String phone) async {
    final uri = Uri(scheme: 'tel', path: phone);
    if (!await launchUrl(uri)) {
      if (mounted) {
        AppFeedback.showError(context, 'Unable to open phone dialer.');
      }
    }
  }

  Future<void> _openMaps(CheckpointModel hub) async {
    final query = Uri.encodeComponent('${hub.name}, ${hub.fullAddress}');
    final uri = Uri.parse(
      'https://www.google.com/maps/search/?api=1&query=$query',
    );
    if (!await launchUrl(uri, mode: LaunchMode.externalApplication)) {
      if (mounted) {
        AppFeedback.showError(context, 'Unable to open maps application.');
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final hubsAsync = ref.watch(checkpointsProvider(_activePincode));

    return Scaffold(
      appBar: AppBar(title: Text(l10n.checkpointTitle)),
      body: Column(
        children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(16, 12, 16, 8),
            child: Row(
              children: [
                Expanded(
                  child: AppTextField(
                    controller: _pincodeCtrl,
                    label: l10n.searchPincodeHint,
                    hint: 'e.g. 380009',
                    keyboardType: TextInputType.number,
                    maxLength: 6,
                    inputFormatters: [FilteringTextInputFormatter.digitsOnly],
                    suffixIcon: _activePincode != null
                        ? IconButton(
                            onPressed: () {
                              _pincodeCtrl.clear();
                              setState(() => _activePincode = null);
                            },
                            icon: const Icon(Icons.clear_rounded),
                          )
                        : null,
                  ),
                ),
                const SizedBox(width: 10),
                SizedBox(
                  height: 50,
                  child: ElevatedButton(
                    style: ElevatedButton.styleFrom(
                      minimumSize: const Size(84, 50),
                    ),
                    onPressed: () {
                      final text = _pincodeCtrl.text.trim();
                      setState(() {
                        _activePincode = text.length == 6 ? text : null;
                      });
                    },
                    child: const Text('Check'),
                  ),
                ),
              ],
            ),
          ),
          Expanded(
            child: RefreshIndicator(
              onRefresh: () =>
                  ref.refresh(checkpointsProvider(_activePincode).future),
              child: hubsAsync.when(
                loading: () => const ListSkeleton(itemCount: 3),
                error: (err, _) => ErrorRetryView(
                  error: err,
                  onRetry: () =>
                      ref.invalidate(checkpointsProvider(_activePincode)),
                ),
                data: (hubs) {
                  if (hubs.isEmpty) {
                    return ListView(
                      children: [
                        EmptyStateView(
                          icon: Icons.location_off_outlined,
                          title: 'No Serviceable Hub Found',
                          description:
                              'No checkpoint matched pincode ${_activePincode ?? ''}. Clear the filter to see all hubs.',
                          actionLabel: 'Show All Checkpoints',
                          onAction: () {
                            _pincodeCtrl.clear();
                            setState(() => _activePincode = null);
                          },
                        ),
                      ],
                    );
                  }

                  return ListView.separated(
                    padding: const EdgeInsets.all(16),
                    itemCount: hubs.length,
                    separatorBuilder: (_, __) => const SizedBox(height: 12),
                    itemBuilder: (context, index) {
                      final hub = hubs[index];
                      return AppCard(
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            Row(
                              mainAxisAlignment: MainAxisAlignment.spaceBetween,
                              children: [
                                Expanded(
                                  child: Text(
                                    hub.name,
                                    style: Theme.of(context)
                                        .textTheme
                                        .titleMedium,
                                  ),
                                ),
                                Container(
                                  padding: const EdgeInsets.symmetric(
                                    horizontal: 8,
                                    vertical: 3,
                                  ),
                                  decoration: BoxDecoration(
                                    color: Theme.of(context)
                                        .colorScheme
                                        .primary
                                        .withValues(alpha: 0.1),
                                    borderRadius: BorderRadius.circular(6),
                                  ),
                                  child: Text(
                                    hub.code,
                                    style:
                                        Theme.of(context).textTheme.labelSmall,
                                  ),
                                ),
                              ],
                            ),
                            const SizedBox(height: 8),
                            Text(
                              hub.fullAddress,
                              style: Theme.of(context).textTheme.bodyMedium,
                            ),
                            const SizedBox(height: 8),
                            Row(
                              children: [
                                const Icon(Icons.schedule_outlined, size: 16),
                                const SizedBox(width: 6),
                                Expanded(
                                  child: Text(
                                    '${l10n.operatingHoursLabel}: ${hub.operatingHours}',
                                    style:
                                        Theme.of(context).textTheme.bodySmall,
                                  ),
                                ),
                              ],
                            ),
                            const SizedBox(height: 4),
                            Row(
                              children: [
                                const Icon(Icons.phone_outlined, size: 16),
                                const SizedBox(width: 6),
                                Text(
                                  '${l10n.contactPhoneLabel}: ${hub.phone}',
                                  style: Theme.of(context).textTheme.bodySmall,
                                ),
                              ],
                            ),
                            if (hub.slaDays != null) ...[
                              const SizedBox(height: 4),
                              Text(
                                'Serviceability SLA: ${hub.slaDays} day(s) • Pickup: ${hub.pickupSupported == true ? "Yes" : "No"} • Drop: ${hub.dropSupported == true ? "Yes" : "No"}',
                                style: Theme.of(context).textTheme.bodySmall,
                              ),
                            ],
                            const SizedBox(height: 14),
                            Row(
                              children: [
                                Expanded(
                                  child: AppButton(
                                    label: l10n.callHubBtn,
                                    variant: AppButtonVariant.secondary,
                                    icon: Icons.call_outlined,
                                    onPressed: () => _callNumber(hub.phone),
                                  ),
                                ),
                                const SizedBox(width: 10),
                                Expanded(
                                  child: AppButton(
                                    label: l10n.getDirectionsBtn,
                                    icon: Icons.directions_outlined,
                                    onPressed: () => _openMaps(hub),
                                  ),
                                ),
                              ],
                            ),
                          ],
                        ),
                      );
                    },
                  );
                },
              ),
            ),
          ),
        ],
      ),
    );
  }
}
