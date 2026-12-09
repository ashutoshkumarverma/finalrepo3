import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import '../../../core/theme/app_typography.dart';
import '../../../core/utils/date_formatter.dart';
import '../../../core/widgets/app_card.dart';
import '../../../core/widgets/empty_state_view.dart';
import '../../../core/widgets/error_retry_view.dart';
import '../../../core/widgets/loading_skeleton.dart';
import '../../../core/widgets/status_badge.dart';
import '../data/shipment_repository.dart';

class ShipmentsScreen extends ConsumerWidget {
  const ShipmentsScreen({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final shipmentsAsync = ref.watch(myShipmentsProvider);

    return Scaffold(
      appBar: AppBar(title: const Text('My Shipments & Dispatches')),
      body: RefreshIndicator(
        onRefresh: () => ref.refresh(myShipmentsProvider.future),
        child: shipmentsAsync.when(
          loading: () => const SingleChildScrollView(
            physics: AlwaysScrollableScrollPhysics(),
            child: ListSkeleton(itemCount: 4),
          ),
          error: (err, _) => ErrorRetryView(
            error: err,
            onRetry: () => ref.invalidate(myShipmentsProvider),
          ),
          data: (res) {
            if (res.items.isEmpty) {
              return ListView(
                physics: const AlwaysScrollableScrollPhysics(),
                children: const [
                  EmptyStateView(
                    icon: Icons.local_shipping_outlined,
                    title: 'No Shipments Yet',
                    description:
                        'Once you accept a price offer and create a dispatch, tracking milestones appear here.',
                  ),
                ],
              );
            }

            return ListView.separated(
              padding: const EdgeInsets.all(16),
              physics: const AlwaysScrollableScrollPhysics(),
              itemCount: res.items.length,
              separatorBuilder: (_, __) => const SizedBox(height: 12),
              itemBuilder: (context, index) {
                final s = res.items[index];
                return AppCard(
                  onTap: s.orderPublicId != null
                      ? () => context.push('/orders/${s.orderPublicId}')
                      : null,
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Row(
                        mainAxisAlignment: MainAxisAlignment.spaceBetween,
                        children: [
                          Text(
                            s.shipmentNumber,
                            style: AppTypography.tabular(
                              Theme.of(context).textTheme.titleMedium!,
                            ),
                          ),
                          StatusBadge(status: s.status),
                        ],
                      ),
                      const SizedBox(height: 6),
                      if (s.orderNumber != null)
                        Text(
                          'Order ${s.orderNumber} • ${s.itemCount ?? 1} device(s)',
                          style: Theme.of(context).textTheme.bodySmall,
                        ),
                      const SizedBox(height: 4),
                      Text(
                        'Mode: ${s.shipmentMode.replaceAll('_', ' ')}'
                        '${s.courierName != null ? ' • ${s.courierName}' : ''}'
                        '${s.awbNumber != null ? ' • AWB ${s.awbNumber}' : ''}',
                        style: Theme.of(context).textTheme.bodySmall,
                      ),
                      if (s.checkpointName != null) ...[
                        const SizedBox(height: 4),
                        Text(
                          'Hub: ${s.checkpointName}, ${s.checkpointCity ?? ''}',
                          style: Theme.of(context).textTheme.bodySmall,
                        ),
                      ],
                      if (s.trackingEvents.isNotEmpty) ...[
                        const SizedBox(height: 10),
                        const Divider(height: 1),
                        const SizedBox(height: 8),
                        ...s.trackingEvents.take(3).map(
                              (ev) => Padding(
                                padding: const EdgeInsets.only(bottom: 4),
                                child: Row(
                                  children: [
                                    const Icon(
                                      Icons.fiber_manual_record,
                                      size: 8,
                                    ),
                                    const SizedBox(width: 8),
                                    Expanded(
                                      child: Text(
                                        '${ev.eventDescription} (${DateFormatter.formatDateTime(ev.occurredAt)})',
                                        style: Theme.of(context)
                                            .textTheme
                                            .bodySmall,
                                      ),
                                    ),
                                  ],
                                ),
                              ),
                            ),
                      ],
                    ],
                  ),
                );
              },
            );
          },
        ),
      ),
    );
  }
}
