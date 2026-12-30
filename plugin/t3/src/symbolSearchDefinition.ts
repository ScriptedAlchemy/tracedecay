import { defineFeatureScreenOperation } from '@t3tools/plugin-api/feature';

export const symbolSearchScreen = {
  localId: 'find-symbol', title: 'Find symbol', operationId: 'find-symbol-screen', placements: ['composer-actions'],
  description: 'Find declarations by name in the project checkout.',
} as const;

export const readSymbolSearchScreen = defineFeatureScreenOperation({
  localId: symbolSearchScreen.operationId, version: '1', scope: 'project',
});
