import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { resolveFixture } from '../../../stories/fixtures/data.ts';
import { DashboardEnvelopeV1Schema, GraphSubgraphPayloadV1Schema } from '../../contracts/generated.ts';
import { CodeInstrument } from './CodeInstrument.tsx';

it('keeps the reconciled link and endpoint counts when paging through a capped neighbourhood', () => {
  const envelope = DashboardEnvelopeV1Schema(GraphSubgraphPayloadV1Schema)
    .parse(resolveFixture('/api/plugins/graph/subgraph'));
  const { nodes, edges } = envelope.payload;
  const pin = nodes[0]!;
  const incident = nodes.slice(1).map(node => ({
    ...edges[0]!, source: pin.id, target: node.id, kind: 'calls',
  }));
  pin.degree = incident.length;
  envelope.payload = {
    ...envelope.payload, mode: 'seeded', seed_id: pin.id,
    nodes: nodes.slice(0, -1), capped: { nodes: true, edges: false },
    edges: [...incident.slice(0, -1), incident[0]!, incident[0]!],
  };
  render(<CodeInstrument focus={pin.id} pending={false} incident={incident}
    result={{ outcome: 'envelope', envelope }} onPin={vi.fn()} onBack={vi.fn()}
    onDismiss={vi.fn()} inspector={null} matches={null} />);
  expect(screen.getByText(`${incident.length} direct · 0 peer`)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Pages' }));
  expect(screen.getByRole('button', { name: `${incident.length} links` })).toBeTruthy();
  expect(screen.getByRole('button', { name: `${nodes.length} symbols` })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Overview' }));
  expect(screen.getByText(`${incident.length} direct · 0 peer`)).toBeTruthy();
});
